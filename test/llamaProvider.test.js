import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { createApp, loadConfig } from '../dist/server.js';
import { createLlamaManagerApp } from '../dist/management/llamaManager.js';
import { verifyArtifact } from '../dist/management/llamaRuntime.js';
import { llamaReference } from '../dist/config/llamaCatalog.js';
import { readSse } from '../dist/http/readSse.js';

const listen = async (server, t) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  return `http://127.0.0.1:${server.address().port}`;
};

const frame = value => `data: ${JSON.stringify(value)}\n\n`;

describe('llama.cpp provider and coordination', () => {
  it('Given fragmented SSE, when decoded, then complete data events preserve UTF-8', async () => {
    const bytes = Buffer.from('data: ñ🌱\r\n\r\ndata: [DONE]\n\n');
    const stream = new ReadableStream({
      start(controller) {
        for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });

    assert.deepEqual(await Array.fromAsync(readSse(stream)), ['ñ🌱', '[DONE]']);
  });

  it('Given a configured artifact, when its digest changes, then verification prevents loading', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'llama-artifact-'));
    t.after(() => rm(directory, { recursive: true, force: true }));

    const path = join(directory, 'text.gguf');
    const content = Buffer.from('fixture');
    await writeFile(path, content);

    const model = {
      path,
      size: content.length,
      digest: createHash('sha256').update(content).digest('hex'),
    };

    await verifyArtifact(model, AbortSignal.timeout(1000));
    await writeFile(path, 'changed');
    await assert.rejects(verifyArtifact(model, AbortSignal.timeout(1000)), /digest mismatch/);
  });

  const fixture = async t => {
    const directory = await mkdtemp(join(tmpdir(), 'llama-manager-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const path = join(directory, 'text.gguf');
    await writeFile(path, 'fixture');

    const entry = {
      ...llamaReference,
      weightBytes: 7,
      peakVramBytes: 7,
      estimatedRamBytes: 1,
      digest: createHash('sha256').update('fixture').digest('hex'),
    };
    const state = { residents: [], starts: 0, stops: 0, ollamaCalls: 0, stall: false };
    const token = 'a'.repeat(32);
    let runnerResponse;

    const runner = createServer((_req, res) => {
      runnerResponse = res;
      res.setHeader('content-type', 'text/event-stream');
      res.write(frame({ choices: [{ delta: { content: 'hello' }, finish_reason: null }] }));

      if (!state.stall) {
        res.end(frame({
          choices: [{ delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 4, completion_tokens: 2 },
          timings: { prompt_ms: 20, predicted_ms: 50, cache_n: 0 },
        }) + 'data: [DONE]\n\n');
      }
    });
    const runnerUrl = await listen(runner, t);

    const manager = createServer(createLlamaManagerApp({
      binary: '/not-used',
      runtimeVersion: entry.runtimeVersion,
      device: 'Vulkan0',
      context: 4096,
      port: 18082,
      runnerPort: 18081,
      startupTimeoutMs: 2000,
      token,
      models: [{
        name: entry.tag,
        path,
        digest: entry.digest,
        size: entry.weightBytes,
        quantization: entry.quantization,
        peakVramBytes: entry.peakVramBytes,
        estimatedRamBytes: entry.estimatedRamBytes,
      }],
    }, async () => {
      state.starts++;
      let stopped = false;

      return {
        url: runnerUrl,
        token,
        loadMs: 5,
        stop: async () => {
          if (!stopped) {
            stopped = true;
            state.stops++;
            runnerResponse?.destroy();
          }
        },
      };
    }));
    const managerUrl = await listen(manager, t);

    const ollama = createServer(async (req, res) => {
      if (req.url === '/api/ps') {
        res.end(JSON.stringify({ models: state.residents }));
      } else if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'other:latest', size: 10 }] }));
      } else if (req.url === '/api/chat') {
        state.ollamaCalls++;
        let body = '';
        for await (const chunk of req) body += chunk;
        assert.equal(JSON.parse(body).keep_alive, '0');
        res.end(JSON.stringify({ message: { content: 'hello' }, done: false }) + '\n'
          + JSON.stringify({ message: { content: '' }, done: true, done_reason: 'stop', eval_count: 2, prompt_eval_count: 4 }) + '\n');
      } else {
        res.writeHead(404).end();
      }
    });
    const ollamaUrl = await listen(ollama, t);
    const config = loadConfig({
      OLLAMA_URL: ollamaUrl,
      MODEL_CATALOG_JSON: JSON.stringify({
        models: [entry],
        profiles: { fast: [entry.id], balanced: [], quality: [], auto: [] },
      }),
    });
    config.llamaManager = { url: new URL(managerUrl), token };
    const gateway = createServer(createApp(config, {
      getAvailableMemory: async () => 10 * 1024 ** 3,
      getAvailableVram: async () => 24 * 1024 ** 3,
    }));
    const base = await listen(gateway, t);

    const complete = (model, options = {}, signal) => fetch(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], ...options }),
      signal,
    });

    const usage = async () => (await (await fetch(managerUrl + '/usage', {
      headers: { authorization: `Bearer ${token}` },
    })).json()).residents;

    return { base, entry, state, complete, usage, managerUrl, token };
  };

  it('Given two configured runtimes, when sequential requests select each, then native usage is normalized and the managed runner is released', async t => {
    const { entry, state, complete, usage, base } = await fixture(t);
    const list = await (await fetch(base + '/v1/models')).json();
    assert.ok(list.data.some(model => model.id === entry.id));
    assert.ok(!list.data.some(model => model.id === 'fast'));

    const response = await complete(entry.id);
    assert.equal(response.status, 200);
    const body = await response.json();

    assert.equal(body.choices[0].message.content, 'hello');
    assert.deepEqual(body.usage, { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 });
    assert.equal(state.starts, 1);
    assert.equal(state.stops, 1);
    assert.deepEqual(await usage(), []);

    const other = await complete('other:latest');
    assert.equal(other.status, 200);
    assert.equal((await other.json()).choices[0].message.content, 'hello');
    assert.equal(state.ollamaCalls, 1);
  });

  it('Given native llama.cpp timings, when legacy chat completes, then normalized rates and load duration are returned', async t => {
    const { entry, base } = await fixture(t);
    const response = await fetch(base + '/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: entry.id, prompt: 'hello', stream_format: 'json' }),
    });

    assert.equal(response.status, 200);
    const text = await response.text();
    const metric = text.split('\n\n').find(event => event.startsWith('event: metrics'));
    const result = JSON.parse(metric.split('\n').find(line => line.startsWith('data: ')).slice(6));
    assert.equal(result.prompt_eval_count, 4);
    assert.equal(result.eval_count, 2);
    assert.equal(result.prefill_tps, 200);
    assert.equal(result.generation_tps, 40);
    assert.equal(result.load_duration_s, 0.005);
  });

  it('Given a text-only derived model, when an advanced capability is requested, then no managed process starts', async t => {
    const { entry, state, complete } = await fixture(t);

    for (const options of [
      { think: true },
      { response_format: { type: 'json_object' } },
      { tools: [{ type: 'function', function: { name: 'get_color', parameters: { type: 'object' } } }] },
    ]) {
      assert.equal((await complete(entry.id, options)).status, 422);
    }

    assert.equal(state.starts, 0);
  });

  it('Given an Ollama resident model, when llama.cpp is selected, then dispatch is refused without starting a runner', async t => {
    const { entry, state, complete } = await fixture(t);
    state.residents = [{ name: 'other:latest' }];

    assert.equal((await complete(entry.id)).status, 409);
    assert.equal(state.starts, 0);
  });

  it('Given a stalled llama.cpp stream, when the client disconnects, then the manager releases before the next Ollama generation', async t => {
    const { entry, state, complete, usage, managerUrl, token } = await fixture(t);
    state.stall = true;
    const controller = new AbortController();
    const response = await complete(entry.id, { stream: true }, controller.signal);
    await response.body.getReader().read();

    // A management request for another operation cannot terminate the active runner.
    const rejected = await fetch(managerUrl + '/unload', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'X-Inference-Id': '00000000-0000-0000-0000-000000000000',
      },
      body: JSON.stringify({ model: entry.tag }),
    });
    assert.equal(rejected.status, 409);
    assert.equal(state.stops, 0);

    controller.abort();

    const next = await complete('other:latest');
    assert.equal(next.status, 200);
    await next.json();

    assert.equal(state.stops, 1);
    assert.deepEqual(await usage(), []);
  });

  it('Given a manager with a dedicated token, when accessed without it, then management is denied', async t => {
    const { managerUrl } = await fixture(t);
    assert.equal((await fetch(managerUrl + '/usage')).status, 401);
  });
});
