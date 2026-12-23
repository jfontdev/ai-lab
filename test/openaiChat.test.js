import OpenAI from 'openai';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { terminal, record, fixture, events, deferred } from './fixtures/backend.js';

describe('OpenAI-compatible endpoints', () => {
  const messages = [
    { role: 'system', content: 'Answer directly.' },
    { role: 'user', content: 'Hola' },
    { role: 'assistant', content: 'Hello' },
    { role: 'user', content: 'Continue' },
  ];
  const complete = (base, body, signal) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'gemma4:e4b', messages, ...body }), signal,
  });

  it('Given the official JavaScript SDK, when listing models and generating, then complete and streamed responses are consumable', async t => {
    const { base } = await fixture(t);
    const client = new OpenAI({ baseURL: `${base}/v1`, apiKey: 'local-test', maxRetries: 0 });
    const list = await client.models.list();
    assert.ok(list.data.some(model => model.id === 'gemma4:e4b'));
    const request = { model: 'gemma4:e4b', messages };
    const result = await client.chat.completions.create(request);
    assert.equal(result.choices[0].message.content, 'hello');
    const stream = await client.chat.completions.create({ ...request, stream: true, stream_options: { include_usage: true } });
    let text = '';
    let usage;
    for await (const chunk of stream) {
      text += chunk.choices[0]?.delta.content ?? '';
      if (chunk.usage) usage = chunk.usage;
    }
    assert.equal(text, 'hello');
    assert.equal(usage.total_tokens, 37);
  });

  it('Given the official Python SDK, when listing models and generating, then both response modes work', {
    skip: !process.env.OPENAI_TEST_PYTHON,
  }, async t => {
    const { base } = await fixture(t);
    await promisify(execFile)(process.env.OPENAI_TEST_PYTHON, ['-c', `
import sys
from openai import OpenAI
client = OpenAI(base_url=sys.argv[1] + '/v1', api_key='local-test', max_retries=0)
assert any(model.id == 'gemma4:e4b' for model in client.models.list().data)
request = dict(model='gemma4:e4b', messages=[dict(role='user', content='Hello')])
result = client.chat.completions.create(**request)
assert result.choices[0].message.content == 'hello'
assert result.usage.total_tokens == 37
stream = client.chat.completions.create(**request, stream=True, stream_options={'include_usage': True})
text = ''
usage = None
for chunk in stream:
    if chunk.choices:
        text += chunk.choices[0].delta.content or ''
    if chunk.usage:
        usage = chunk.usage
assert text == 'hello'
assert usage.total_tokens == 37
`, base], { timeout: 15000 });
  });

  it('Given an inventory, when models are listed or retrieved, then only eligible local models are exposed', async t => {
    const { base } = await fixture(t);
    const list = await (await fetch(`${base}/v1/models`)).json();
    assert.equal(list.object, 'list');
    assert.deepEqual(list.data.map(model => model.id), ['gemma4:e4b', 'gemma4:e2b', 'llama3:latest']);
    assert.equal((await (await fetch(`${base}/v1/models/llama3`)).json()).id, 'llama3:latest');
    const missing = await fetch(`${base}/v1/models/cloud:latest`);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error.code, 'model_not_found');
  });

  it('Given a conversation, when a completion is requested, then history, options and native usage are preserved', async t => {
    const { base, calls, routes } = await fixture(t);
    const response = await complete(base, { temperature: 0.3, top_p: 0.9, seed: 42, stop: 'END', max_completion_tokens: 80 });
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.match(data.id, /^chatcmpl-/);
    assert.equal(data.object, 'chat.completion');
    assert.equal(data.choices[0].message.content, 'hello');
    assert.equal(data.choices[0].finish_reason, 'stop');
    assert.deepEqual(data.usage, { prompt_tokens: 21, completion_tokens: 16, total_tokens: 37 });
    assert.ok(routes.includes('/api/chat'));
    assert.deepEqual(calls[0].messages, messages);
    assert.deepEqual(calls[0].options, { num_ctx: 4096, temperature: 0.3, top_p: 0.9, seed: 42, stop: ['END'], num_predict: 80 });
  });

  it('Given streaming with usage, when the model finishes, then SSE chunks share an ID and end with usage and DONE', async t => {
    const { base, calls } = await fixture(t);
    const response = await complete(base, { stream: true, stream_options: { include_usage: true }, max_tokens: 30 });
    assert.equal(response.status, 200);
    const frames = events(await response.text());
    assert.equal(frames.pop().data, '[DONE]');
    const chunks = frames.map(frame => JSON.parse(frame.data));
    assert.equal(new Set(chunks.map(chunk => chunk.id)).size, 1);
    assert.equal(chunks[0].choices[0].delta.role, 'assistant');
    assert.equal(chunks[1].choices[0].delta.content, 'hello');
    assert.equal(chunks[2].choices[0].finish_reason, 'stop');
    assert.deepEqual(chunks[3].choices, []);
    assert.equal(chunks[3].usage.total_tokens, 37);
    assert.equal(calls[0].options.num_predict, 30);
  });

  it('Given incompatible parameters, when a completion is requested, then a public error is returned before admission', async t => {
    const { base, routes } = await fixture(t);
    for (const body of [{ tools: [] }, { n: 2 }, { max_tokens: 2, max_completion_tokens: 3 }, { messages: [{ role: 'tool', content: 'test' }] }, { temperature: 3 }]) {
      const response = await complete(base, body);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.type, 'invalid_request_error');
    }
    assert.deepEqual(routes, []);
  });

  it('Given an active legacy request, when an OpenAI request arrives, then both share the admission queue', async t => {
    const started = deferred();
    const finish = deferred();
    const { base, chat } = await fixture(t, {
      env: { CHAT_QUEUE_LIMIT: '0' },
      generate: async (_req, res) => {
        started.resolve();
        await finish.promise;
        res.end(record(terminal));
      },
    });
    const first = chat({ prompt: 'hold' });
    await started.promise;
    try {
      const second = await complete(base, {});
      assert.equal(second.status, 429);
      assert.equal((await second.json()).error.code, 'rate_limit_exceeded');
    } finally {
      finish.resolve();
      await (await first).text();
    }
  });

  it('Given authentication, when a client omits the token, then all OpenAI endpoints reject before upstream access', async t => {
    const directory = await mkdtemp(join(tmpdir(), 'openai-auth-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const keyFile = join(directory, 'key');
    await writeFile(keyFile, 'a'.repeat(32));
    const { base, routes } = await fixture(t, { env: { BACKEND_API_KEY_FILE: keyFile } });
    for (const response of [
      await fetch(`${base}/v1/models`),
      await fetch(`${base}/v1/models/gemma4:e4b`),
      await complete(base, {}),
    ]) {
      assert.equal(response.status, 401);
      assert.equal((await response.json()).error.type, 'authentication_error');
    }
    assert.deepEqual(routes, []);
    const response = await fetch(`${base}/v1/models`, { headers: { authorization: `Bearer ${'a'.repeat(32)}` } });
    assert.equal(response.status, 200);
  });

  it('Given a stalled OpenAI stream, when the client disconnects, then upstream closes and legacy chat can run', async t => {
    const closed = deferred();
    const { base, chat } = await fixture(t, {
      generate: (req, res) => {
        if (req.url === '/api/chat') {
          res.once('close', closed.resolve);
          res.write(record({ message: { content: 'hello' }, done: false }));
        } else res.end(record(terminal));
      },
    });
    const controller = new AbortController();
    const response = await complete(base, { stream: true }, controller.signal);
    await response.body.getReader().read();
    controller.abort();
    await closed.promise;
    const legacy = await chat({ prompt: 'next' });
    assert.equal(legacy.status, 200);
    assert.ok((await legacy.text()).includes('[DONE]'));
  });

  it('Given an upstream stream error, when the client streams, then an error envelope is emitted without DONE', async t => {
    const { base } = await fixture(t, {
      generate: (_req, res) => res.end(record({ error: 'failure' })),
    });
    const response = await complete(base, { stream: true });
    const frames = events(await response.text());
    assert.equal(frames.length, 2);
    assert.equal(JSON.parse(frames[1].data).error.type, 'server_error');
  });
});
