import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createApp, loadConfig } from '../dist/server.js';

const listen = async (server, t) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
};

describe('Structured observability', () => {
  it('Given concurrent request paths and a provider failure after SSE headers, when requests complete, then events correlate without leaking private input', async t => {
    const events = [];
    t.mock.method(console, 'info', line => events.push(JSON.parse(line)));
    const upstream = await listen(createServer(async (req, res) => {
      if (req.url === '/api/version') return res.end('{"version":"0.20.5"}');
      if (req.url === '/api/tags') return res.end('{"models":[{"name":"test:latest","size":1}]}');
      if (req.url === '/api/ps') return res.end('{"models":[]}');
      let body = '';
      for await (const chunk of req) body += chunk;
      if (JSON.parse(body).messages[0].content === 'private-failure') {
        return res.end('{"message":{"content":"partial"},"done":false}\n{"error":"private-upstream-error"}\n');
      }
      res.end('{"message":{"content":"private-output"},"done":false}\n{"message":{"content":""},"done":true,"done_reason":"stop","prompt_eval_count":3,"eval_count":2,"eval_duration":1000000000}\n');
    }), t);
    const config = loadConfig({ OLLAMA_URL: upstream, OLLAMA_MIN_AVAILABLE_RAM_BYTES: '0' });
    const base = await listen(createServer(createApp(config, { getAvailableMemory: async () => 10 * 1024 ** 3, getAvailableVram: async () => 24 * 1024 ** 3 })), t);
    const complete = content => fetch(base + '/v1/chat/completions?private-query', {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer private-token' },
      body: JSON.stringify({ model: 'test:latest', messages: [{ role: 'user', content }], stream: true }),
    });

    const success = await complete('private-prompt');
    await success.text();
    const failure = await complete('private-failure');
    await failure.text();
    const requestId = success.headers.get('x-request-id');
    const failureId = failure.headers.get('x-request-id');
    const successful = events.filter(event => event.request_id === requestId);
    const failed = events.filter(event => event.request_id === failureId);

    assert.notEqual(requestId, failureId);
    assert.ok(successful.some(event => event.event === 'model_routing' && event.provider === 'ollama'));
    assert.ok(successful.some(event => event.event === 'inference' && event.generation_tps === 2));
    assert.ok(successful.some(event => event.event === 'inference_resources' && event.resource_samples >= 1));
    assert.ok(successful.some(event => event.event === 'request' && event.status === 200));
    assert.ok(failed.some(event => event.event === 'request_failure' && event.status === 502));
    assert.ok(failed.some(event => event.event === 'request' && event.status === 502));
    assert.doesNotMatch(JSON.stringify(events), /private-(prompt|output|failure|query|token|upstream-error)/);
  });
});
