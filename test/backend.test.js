const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { once, EventEmitter } = require('node:events');
const { setTimeout: delay } = require('node:timers/promises');
const { createApp, loadConfig } = require('../server');
const { readNdjson, metrics } = require('../lib/ollama');
const { frameSse, writeSse } = require('../lib/sse');
const { ChatQueue } = require('../lib/chat-queue');

const terminal = {
  done: true, done_reason: 'stop', prompt_eval_count: 21, prompt_eval_cached_count: 5,
  eval_count: 16, load_duration: 500_000_000, prompt_eval_duration: 80_000_000,
  eval_duration: 2_000_000_000, total_duration: 2_700_000_000,
};

/**
 * Encodes a simulated Ollama record using the native NDJSON delimiter.
 * @param {Record<string, unknown>} value Upstream record.
 * @returns {string} JSON followed by a newline.
 */
const record = value => JSON.stringify(value) + '\n';

const installed = [
  { name: 'gemma4:e4b', size: 9000 },
  { name: 'gemma4:e2b', size: 6000 },
  { name: 'llama3:latest', size: 4000 },
  { name: 'oversized:latest', size: 30_000 },
  { name: 'cloud:latest', size: 100, remote_host: 'https://example.invalid' },
];

/**
 * Starts a test server on an ephemeral loopback port.
 * @param {http.Server} server HTTP server.
 * @returns {Promise<string>} Local base URL.
 */
async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return `http://127.0.0.1:${server.address().port}`;
}

/**
 * Builds a simulated Ollama and an isolated backend, with automatic test cleanup.
 * @param {import('node:test').TestContext} t Test context.
 * @param {Object} [options] Overrides for upstream behavior and configuration.
 * @param {NodeJS.ProcessEnv} [options.env] Environment setting overrides.
 * @param {(req: http.IncomingMessage, res: http.ServerResponse, payload: Object) => void|Promise<void>} [options.generate] Simulated generation handler.
 * @param {() => Promise<number>} [options.getAvailableMemory] Simulated general memory reader.
 * @param {() => Promise<number|null>} [options.getAvailableVram] Simulated GPU memory reader.
 * @returns {Promise<Object>} Test client, mutable inventory and recorded upstream calls.
 */
async function fixture(t, options = {}) {
  const calls = [];
  const routes = [];
  const state = { residents: [], models: installed };

  const upstream = http.createServer(async (req, res) => {
    routes.push(req.url);

    if (req.url === '/api/tags' || req.url === '/api/ps') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ models: req.url === '/api/tags' ? state.models : state.residents }));
      return;
    }

    if (req.url !== '/api/generate') {
      res.writeHead(404).end();
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(payload);

    if (options.generate) return options.generate(req, res, payload);
    res.setHeader('content-type', 'application/x-ndjson');
    res.end(record({ response: 'hello', done: false }) + record(terminal));
  });

  const upstreamUrl = await listen(upstream);
  const config = loadConfig({ OLLAMA_URL: upstreamUrl, OLLAMA_MAX_MODEL_BYTES: '20000', ...options.env });
  const app = createApp(config, {
    getAvailableMemory: options.getAvailableMemory || (async () => 10 * 1024 ** 3),
    getAvailableVram: options.getAvailableVram || (async () => 24 * 1024 ** 3),
  });
  const backend = http.createServer(app);
  const base = await listen(backend);

  // Close keep-alive connections as well to keep the test runner independent of socket timers.
  t.after(async () => {
    const closing = [backend, upstream].map(server => new Promise(resolve => {
      server.close(resolve);
      server.closeAllConnections();
    }));
    await Promise.all(closing);
  });

  const chat = (body, signal) => fetch(`${base}/chat`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal,
  });

  return { chat, base, calls, state, routes };
}

/**
 * Parses the SSE format emitted by the backend for response assertions.
 * @param {string} text Complete response text.
 * @returns {{event: string, data: string}[]} Parsed events in stream order.
 */
function events(text) {
  assert.ok(text.endsWith('\n\n'), 'each stream must end at an SSE event boundary');

  return text.trimEnd().split('\n\n').map(frame => {
    const lines = frame.split('\n');
    return {
      event: lines.find(line => line.startsWith('event: '))?.slice(7) || 'message',
      data: lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n'),
    };
  });
}

/**
 * Creates a test-controlled synchronization point for concurrent requests.
 * @returns {{promise: Promise<void>, resolve: () => void}} Promise and its resolver.
 */
function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });

  return { promise, resolve };
}

// NDJSON is parsed independently of HTTP packet/chunk boundaries.
test('NDJSON handles every UTF-8 byte separately, CRLF, multiple lines and final record without newline', async () => {
  const values = [{ response: 'ñ🌱\nline', done: false }, { response: 'end', done: false }, terminal];
  const bytes = Buffer.from(values.map(JSON.stringify).join('\r\n'));
  const body = new ReadableStream({ start(controller) {
    for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
    controller.close();
  } });
  const parsed = [];

  for await (const item of readNdjson(body)) parsed.push(item);

  assert.deepEqual(parsed, values);
});

test('NDJSON rejects invalid UTF-8 and oversized partial records', async () => {
  for (const [bytes, error] of [[Uint8Array.of(0xff), /UTF-8/], [Buffer.alloc(2 * 1024 * 1024 + 1, 65), /too large/]]) {
    const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
    await assert.rejects(async () => { for await (const _ of readNdjson(body)) {} }, error);
  }
});

test('breaking at the terminal record cancels and unlocks the reader', async () => {
  let cancelled = false;
  const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(record(terminal))); },
    cancel() { cancelled = true; } });
  for await (const item of readNdjson(body)) if (item.done) break;
  assert.equal(cancelled, true);
  assert.equal(body.locked, false);
});

test('SSE text framing preserves multiline text and prevents event injection', () => {
  assert.equal(frameSse('one\n\ndata: fake\r\n event: text'), 'data: one\ndata: \ndata: data: fake\ndata:  event: text\n\n');
  assert.equal(frameSse('[DONE]'), 'data: [DONE]\n\n');
});

test('SSE writes wait for drain and cancel a blocked write', async () => {
  const sink = new EventEmitter();
  sink.write = () => false;
  const controller = new AbortController();
  let finished = false;
  const writing = writeSse(sink, 'test', undefined, controller.signal).then(() => { finished = true; });
  await delay(5);
  assert.equal(finished, false);
  sink.emit('drain');
  await writing;
  assert.equal(finished, true);
  const blocked = writeSse(sink, 'again', undefined, controller.signal);
  controller.abort();
  await assert.rejects(blocked, { name: 'AbortError' });
  assert.equal(sink.listenerCount('drain'), 0);
});

test('health and legacy prompt-only chat use configured default and actual terminal metrics', async t => {
  const f = await fixture(t, { generate: async (req, res) => {
    res.setHeader('content-type', 'application/x-ndjson');
    const first = Buffer.from(record({ response: 'Hello ñ🌱\nsecond line', done: false }));
    // Split inside the emoji to simulate an incomplete multibyte HTTP chunk.
    const split = first.indexOf(Buffer.from('🌱')) + 1;
    res.write(first.subarray(0, split));
    await delay(5);
    res.write(first.subarray(split));
    res.end(record({ response: '!', done: false }) + JSON.stringify(terminal));
  } });
  assert.deepEqual(await (await fetch(`${f.base}/health`)).json(), { status: 'ok' });
  const response = await f.chat({ prompt: 'hello' });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const stream = events(await response.text());

  assert.deepEqual(stream.slice(0, 2).map(e => e.data), ['Hello ñ🌱\nsecond line', '!']);
  assert.equal(stream[2].event, 'metrics');
  const result = JSON.parse(stream[2].data);

  assert.equal(result.eval_count, 16);
  assert.equal(result.generation_tps, 8);
  assert.equal(result.prefill_tps, 200);
  assert.equal(result.prompt_uncached_count, 16);
  assert.equal(result.load_duration_s, 0.5);
  assert.equal(result.total_duration_s, 2.7);
  assert.ok(result.ttft_first_s >= 0 && result.ttft_visible_s >= result.ttft_first_s);
  assert.ok(result.admission_s >= 0 && result.queue_s >= 0);
  assert.ok(Math.abs(result.request_elapsed_s - result.queue_s - result.admission_s - result.elapsed_s) < 1e-6);
  assert.equal(stream.at(-1).data, '[DONE]');
  assert.equal(stream.filter(e => e.data === '[DONE]').length, 1);
  assert.equal(f.calls[0].model, 'gemma4:e4b');
  assert.equal(f.calls[0].options.num_ctx, 4096);
});

test('structured chat with explicit model returns JSON deltas and separates thinking TTFT', async t => {
  const f = await fixture(t, { generate: async (req, res) => {
    res.write(record({ thinking: 'hidden', done: false }));
    await delay(30);
    res.end(record({ response: 'visible\ntext', done: false }) + record(terminal));
  } });
  const response = await f.chat({ prompt: 'x', model: 'llama3', stream_format: 'json', think: false });
  const stream = events(await response.text());
  assert.deepEqual(JSON.parse(stream[0].data), { text: 'visible\ntext' });
  assert.equal(stream[0].event, 'delta');
  const result = JSON.parse(stream[1].data);
  assert.ok(result.ttft_visible_s > result.ttft_first_s);
  assert.equal(f.calls[0].model, 'llama3:latest');
  assert.equal(f.calls[0].think, false);
});

test('missing or zero metrics have null rates and preserve genuine zero counts', () => {
  const timing = { model: 'fixture', first: null, visible: null, elapsed: 0.1, queue: 0 };
  const result = metrics({ eval_count: 0, eval_duration: 0, prompt_eval_count: 10, prompt_eval_cached_count: 11 }, timing);
  assert.equal(result.eval_count, 0);
  assert.equal(result.eval_duration_s, 0);
  assert.equal(result.generation_tps, null);
  assert.equal(result.prompt_eval_cached_count, null);
  assert.equal(result.prefill_basis, 'reported-count-cache-unknown');
  assert.equal(result.prefill_tps, null);
  assert.equal(result.load_duration_s, null);
});

test('rejects invalid requests, unavailable, remote, oversized and conflicting resident models before generation', async t => {
  const f = await fixture(t, { env: { CHAT_MAX_PROMPT_BYTES: '10' } });
  const invalid = [
    [{}, 400], [{ prompt: [] }, 400], [{ prompt: ' ' }, 400],
    [{ prompt: '🌱🌱🌱' }, 413], [{ prompt: 'a', model: 'bad name' }, 400],
    [{ prompt: 'a', stream_format: 'bad' }, 400], [{ prompt: 'a', think: 'true' }, 400],
    [{ prompt: 'a', model: 'unknown' }, 404], [{ prompt: 'a', model: 'oversized' }, 422],
    [{ prompt: 'a', model: 'cloud' }, 404],
  ];
  for (const [body, status] of invalid) {
    const response = await f.chat(body);
    assert.equal(response.status, status, JSON.stringify(body));
    assert.equal(typeof (await response.json()).error, 'string');
  }
  f.state.residents = [{ name: 'gemma4:e2b' }];
  assert.equal((await f.chat({ prompt: 'a' })).status, 409);
  assert.equal(f.calls.length, 0);
  f.state.residents = [{ name: 'gemma4:e4b' }];
  assert.equal((await f.chat({ prompt: 'a' })).status, 200);
  assert.equal(f.calls.length, 1);
});

test('allowlist and RAM admission use explicit status and never load denied models', async t => {
  const f = await fixture(t, { env: { OLLAMA_ALLOWED_MODELS: 'gemma4:e2b' }, getAvailableMemory: async () => 0 });
  assert.equal((await f.chat({ prompt: 'a' })).status, 403);
  assert.equal((await f.chat({ prompt: 'a', model: 'gemma4:e2b' })).status, 503);
  assert.equal(f.calls.length, 0);
});

test('invalid JSON and oversized body are JSON errors before Ollama access', async t => {
  const f = await fixture(t, { env: { CHAT_MAX_PROMPT_BYTES: '10' } });
  for (const [body, status] of [['{bad', 400], [JSON.stringify({ prompt: 'x'.repeat(200_000) }), 413]]) {
    const response = await fetch(`${f.base}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    assert.equal(response.status, status);
    assert.equal(typeof (await response.json()).error, 'string');
  }
  assert.equal(f.routes.length, 0);
});

test('non-200 upstream becomes JSON error before SSE headers', async t => {
  const f = await fixture(t, { generate: (req, res) => res.writeHead(503).end('private upstream text') });
  const response = await f.chat({ prompt: 'x' });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'Ollama returned HTTP 503' });
});

for (const [name, tail] of [
  ['invalid record', '{broken\n'], ['upstream error', record({ error: 'private upstream text' })],
  ['premature EOF', ''], ['invalid fields', record({ response: 123, done: false })],
]) {
  test(`${name} after streaming emits error without successful completion`, async t => {
    const f = await fixture(t, { generate: (req, res) => res.end(record({ response: 'partial', done: false }) + tail) });
    const response = await f.chat({ prompt: 'x' });
    assert.equal(response.status, 200);
    const stream = events(await response.text());
    assert.equal(stream[0].data, 'partial');
    assert.equal(stream.at(-1).event, 'error');
    assert.equal(stream.some(e => e.data === '[DONE]' || e.event === 'metrics'), false);
    assert.doesNotMatch(stream.at(-1).data, /private upstream text/);
  });
}

test('deadline aborts an upstream before headers and allows the next request', async t => {
  const closed = deferred();
  const f = await fixture(t, { env: { CHAT_TIMEOUT_MS: '100' }, generate: (req, res, payload) => {
    if (payload.prompt === 'stall') res.once('close', closed.resolve);
    else res.end(record(terminal));
  } });
  const response = await f.chat({ prompt: 'stall' });
  assert.equal(response.status, 504);
  await response.json();
  await closed.promise;
  const next = await f.chat({ prompt: 'ok' });
  assert.equal(next.status, 200);
  assert.equal(events(await next.text()).at(-1).data, '[DONE]');
});

test('deadline after first delta emits an error and cancels upstream', async t => {
  const closed = deferred();
  const f = await fixture(t, { env: { CHAT_TIMEOUT_MS: '150' }, generate: (req, res) => {
    res.once('close', closed.resolve);
    res.write(record({ response: 'partial', done: false }));
  } });
  const response = await f.chat({ prompt: 'stall' });
  const stream = events(await response.text());
  assert.equal(stream[0].data, 'partial');
  assert.equal(stream.at(-1).event, 'error');
  assert.equal(JSON.parse(stream.at(-1).data).error, 'Chat request timed out');
  await closed.promise;
});

test('client cancellation closes upstream and releases the active slot', async t => {
  const closed = deferred();
  const f = await fixture(t, { generate: (req, res, payload) => {
    if (payload.prompt === 'cancel') {
      res.once('close', closed.resolve);
      res.write(record({ response: 'partial', done: false }));
    } else res.end(record(terminal));
  } });
  const controller = new AbortController();
  const response = await f.chat({ prompt: 'cancel' }, controller.signal);
  const reader = response.body.getReader();
  await reader.read();
  controller.abort();
  await assert.rejects(reader.read());
  await closed.promise;
  const next = await f.chat({ prompt: 'next' });
  assert.equal(events(await next.text()).at(-1).data, '[DONE]');
});

test('bounded FIFO queue rejects excess requests and removes cancelled waiters', async () => {
  const queue = new ChatQueue(1);
  const controller = new AbortController();
  const release = await queue.acquire(controller.signal);
  const waiting = new AbortController();
  const pending = queue.acquire(waiting.signal);
  await assert.rejects(queue.acquire(controller.signal), { status: 429 });
  waiting.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  let started = false;
  const replacement = queue.acquire(controller.signal).then(unlock => { started = true; return unlock; });
  assert.equal(started, false);
  release();
  const unlock = await replacement;
  assert.equal(started, true);
  unlock();
});

test('HTTP concurrency serializes generation and returns 429 when the queue is full', async t => {
  const firstStarted = deferred();
  const finishFirst = deferred();
  const f = await fixture(t, { generate: async (req, res, payload) => {
    if (payload.prompt === 'first') {
      firstStarted.resolve();
      await finishFirst.promise;
    }
    res.end(record(terminal));
  } });
  const first = f.chat({ prompt: 'first' });
  await firstStarted.promise;
  const second = f.chat({ prompt: 'second' });

  // The second request should wait while the simulated first inference is blocked.
  await delay(40);
  assert.equal(f.calls.length, 1);
  const excess = await f.chat({ prompt: 'excess' });
  assert.equal(excess.status, 429);
  finishFirst.resolve();
  assert.equal(events(await (await first).text()).at(-1).data, '[DONE]');
  assert.equal(events(await (await second).text()).at(-1).data, '[DONE]');
  assert.deepEqual(f.calls.map(call => call.prompt), ['first', 'second']);
});

test('disconnecting a queued HTTP client frees its place without starting upstream generation', async t => {
  const active = deferred();
  const finish = deferred();
  const f = await fixture(t, { generate: async (req, res, payload) => {
    if (payload.prompt === 'active') {
      active.resolve();
      await finish.promise;
    }
    res.end(record(terminal));
  } });
  const first = f.chat({ prompt: 'active' });
  await active.promise;
  const controller = new AbortController();
  const queued = f.chat({ prompt: 'cancel-queued' }, controller.signal);
  await delay(30);
  // Confirm the cancelled request had occupied the only waiting slot.
  const saturated = await f.chat({ prompt: 'saturated' });
  assert.equal(saturated.status, 429);
  await saturated.json();
  controller.abort();
  await assert.rejects(queued, { name: 'AbortError' });
  await delay(30);
  const replacement = f.chat({ prompt: 'replacement' });
  await delay(30);
  finish.resolve();
  await (await first).text();
  const response = await replacement;
  assert.equal(response.status, 200);
  assert.equal(events(await response.text()).at(-1).data, '[DONE]');
  assert.deepEqual(f.calls.map(call => call.prompt), ['active', 'replacement']);
});


test('cold-load GPU budget and changed resident digest prevent unsafe model admission', async t => {
  const f = await fixture(t, { getAvailableVram: async () => 0 });
  const cold = await f.chat({ prompt: 'a' });
  assert.equal(cold.status, 503);
  assert.match((await cold.json()).error, /GPU memory/);
  f.state.models = [{ name: 'gemma4:e4b', size: 9000, digest: 'current' }];
  f.state.residents = [{ name: 'gemma4:e4b', digest: 'old' }];
  const conflict = await f.chat({ prompt: 'a' });
  assert.equal(conflict.status, 409);
  assert.equal(f.calls.length, 0);
  f.state.residents = [{ name: 'gemma4:e4b', digest: 'current' }];
  const warm = await f.chat({ prompt: 'a' });
  assert.equal(warm.status, 200);
  assert.equal(events(await warm.text()).at(-1).data, '[DONE]');
});
