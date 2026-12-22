import OpenAI from 'openai';
import { promisify } from 'node:util';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync, execFile } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once, EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { parseResponseFormat, validateStructuredOutput } from '../dist/domain/structuredOutput.js';
import { defaultCatalog } from '../dist/config/modelCatalog.js';
import { createApp, createListener, loadConfig } from '../dist/server.js';
import { readNdjson } from '../dist/providers/ollama.js';
import { metrics } from '../dist/observability/metrics.js';
import { frameSse, writeSse } from '../dist/http/sse.js';
import { ChatQueue } from '../dist/services/chatQueue.js';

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
const listen = async (server) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return `http://127.0.0.1:${server.address().port}`;
};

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
const fixture = async (t, options = {}) => {
  const calls = [];
  const routes = [];
  const state = { residents: [], models: options.models ?? installed };

  const upstream = http.createServer(async (req, res) => {
    routes.push(req.url);

    if (req.url === '/api/version') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ version: options.runtimeVersion ?? '0.20.5' }));
      return;
    }

    if (req.url === '/api/tags' || req.url === '/api/ps') {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ models: req.url === '/api/tags' ? state.models : state.residents }));
      return;
    }

    if (req.url !== '/api/generate' && req.url !== '/api/chat') {
      res.writeHead(404).end();
      return;
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString());
    calls.push(payload);

    if (options.generate) return options.generate(req, res, payload);
    res.setHeader('content-type', 'application/x-ndjson');
    if (req.url === '/api/chat') {
      res.end(record({ message: { role: 'assistant', content: 'hello' }, done: false })
        + record({ ...terminal, message: { role: 'assistant', content: '' } }));
    } else res.end(record({ response: 'hello', done: false }) + record(terminal));
  });

  const upstreamUrl = await listen(upstream);
  const config = loadConfig({ OLLAMA_URL: upstreamUrl, OLLAMA_MAX_MODEL_BYTES: '20000', MODEL_CATALOG_JSON: JSON.stringify({ models: [], profiles: { fast: [], balanced: [], quality: [], auto: [] } }), ...options.env });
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
};

/**
 * Parses the SSE format emitted by the backend for response assertions.
 * @param {string} text Complete response text.
 * @returns {{event: string, data: string}[]} Parsed events in stream order.
 */
const events = (text) => {
  assert.ok(text.endsWith('\n\n'), 'each stream must end at an SSE event boundary');

  return text.trimEnd().split('\n\n').map(frame => {
    const lines = frame.split('\n');
    return {
      event: lines.find(line => line.startsWith('event: '))?.slice(7) || 'message',
      data: lines.filter(line => line.startsWith('data: ')).map(line => line.slice(6)).join('\n'),
    };
  });
};

/**
 * Creates a test-controlled synchronization point for concurrent requests.
 * @returns {{promise: Promise<void>, resolve: () => void}} Promise and its resolver.
 */
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });

  return { promise, resolve };
};

// NDJSON is parsed independently of HTTP packet/chunk boundaries.
describe('parsing NDJSON and framing SSE', () => {
  it('Given split UTF-8 and CRLF, when NDJSON is read, then every record is preserved including the final unterminated record', async () => {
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

  it('Given malformed or oversized input, when NDJSON is read, then parsing rejects it', async () => {
    for (const [bytes, error] of [[Uint8Array.of(0xff), /UTF-8/], [Buffer.alloc(2 * 1024 * 1024 + 1, 65), /too large/]]) {
      const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
      await assert.rejects(async () => { for await (const _ of readNdjson(body)) {} }, error);
    }
  });

  it('Given a terminal record, when iteration stops, then the reader is cancelled and unlocked', async () => {
    let cancelled = false;
    const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(record(terminal))); },
      cancel() { cancelled = true; } });
    for await (const item of readNdjson(body)) if (item.done) break;
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });

  it('Given multiline text, when SSE is framed, then each line is data and field injection is prevented', () => {
    assert.equal(frameSse('one\n\ndata: fake\r\n event: text'), 'data: one\ndata: \ndata: data: fake\ndata:  event: text\n\n');
    assert.equal(frameSse('[DONE]'), 'data: [DONE]\n\n');
  });

  it('Given a blocked socket, when an SSE write waits, then drain resumes it and cancellation removes listeners', async () => {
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

});

describe('when serving chat requests,', () => {
  it('Given a legacy prompt, when chat completes, then the default model, native metrics and one DONE event are returned', async t => {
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

  it('Given an explicit model and JSON format, when thinking arrives first, then visible TTFT is measured separately', async t => {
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

});

describe('when validating metrics, admission and request lifecycle,', () => {
  it('Given absent or zero duration fields, when metrics are normalized, then rates are null and zero counts remain valid', () => {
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

  it('Given invalid, remote, oversized or conflicting models, when chat is requested, then generation is refused', async t => {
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

  it('Given a restricted allowlist and low RAM, when chat is requested, then admission fails before generation', async t => {
    const f = await fixture(t, { env: { OLLAMA_ALLOWED_MODELS: 'gemma4:e2b' }, getAvailableMemory: async () => 0 });
    assert.equal((await f.chat({ prompt: 'a' })).status, 403);
    assert.equal((await f.chat({ prompt: 'a', model: 'gemma4:e2b' })).status, 503);
    assert.equal(f.calls.length, 0);
  });

  it('Given malformed or oversized JSON, when chat is requested, then a JSON error is returned before Ollama', async t => {
    const f = await fixture(t, { env: { CHAT_MAX_PROMPT_BYTES: '10' } });
    for (const [body, status] of [['{bad', 400], [JSON.stringify({ prompt: 'x'.repeat(200_000) }), 413]]) {
      const response = await fetch(`${f.base}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      assert.equal(response.status, status);
      assert.equal(typeof (await response.json()).error, 'string');
    }
    assert.equal(f.routes.length, 0);
  });

  it('Given an upstream HTTP error, when generation starts, then a JSON error is returned before SSE', async t => {
    const f = await fixture(t, { generate: (req, res) => res.writeHead(503).end('private upstream text') });
    const response = await f.chat({ prompt: 'x' });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'Ollama returned HTTP 503' });
  });

  for (const [name, tail] of [
  ['invalid record', '{broken\n'], ['upstream error', record({ error: 'private upstream text' })],
  ['premature EOF', ''], ['invalid fields', record({ response: 123, done: false })],
]) {
    it(`Given ${name}, when streaming fails, then an SSE error is emitted without success metrics`, async t => {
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

  it('Given an upstream deadline, when it expires before headers, then the request returns 504 and releases the slot', async t => {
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

  it('Given an upstream deadline, when it expires during SSE, then an error is emitted and upstream closes', async t => {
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

  it('Given an active chat, when the client disconnects, then upstream closes and the next request can run', async t => {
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

  it('Given a full FIFO, when a waiter cancels or capacity is exceeded, then the queue cleans up and rejects excess work', async () => {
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

  it('Given simultaneous HTTP chats, when the active slot and queue are full, then excess work receives 429', async t => {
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

  it('Given a queued chat, when its client disconnects, then its slot is freed without starting generation', async t => {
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


  it('Given low cold-load VRAM or a changed resident digest, when a model is admitted, then loading is refused', async t => {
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
});

/**
 * Creates disposable credentials for authentication and TLS tests.
 * @param {import('node:test').TestContext} t Test context.
 * @returns {Promise<Object>} Temporary token and certificate paths.
 */
const securityFixture = async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-lab-security-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const token = 'test-token-abcdefghijklmnopqrstuvwxyz-0123456789';
  const tokenFile = join(directory, 'token');
  const certFile = join(directory, 'cert.pem');
  const keyFile = join(directory, 'test.key');

  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });

  return { token, tokenFile, certFile, keyFile };
};

/**
 * Issues a local HTTPS request with the supplied trust anchor.
 * @param {number} port Test server port.
 * @param {Buffer} [ca] Trusted test certificate.
 * @param {Object} [options] Request method, path and headers.
 * @returns {Promise<{status: number, body: string}>} HTTP response.
 */
const httpsRequest = (port, ca, options = {}) => new Promise((resolve, reject) => {
  const request = https.request({ host: '127.0.0.1', port, path: '/health', ca, ...options }, response => {
    const chunks = [];

    response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
  });

  request.on('error', reject);
  request.end();
});

describe('Given a security policy', () => {
  it('when started without credentials, then only loopback listeners are permitted', () => {
    assert.equal(loadConfig({}).host, '127.0.0.1');
    assert.throws(() => loadConfig({ HOST: '0.0.0.0' }), /require an API key and TLS/);
    assert.throws(() => loadConfig({ HOST: '::' }), /require an API key and TLS/);
  });

  it('when credential files are invalid or incomplete, then startup fails', async t => {
    const security = await securityFixture(t);
    await writeFile(security.tokenFile, 'short');

    assert.throws(() => loadConfig({ BACKEND_API_KEY_FILE: security.tokenFile }), /Invalid backend API key/);
    assert.throws(() => loadConfig({ BACKEND_API_KEY_FILE: security.certFile }), /Unable to read/);
    assert.throws(() => loadConfig({ BACKEND_TLS_CERT_FILE: security.certFile }), /Both backend TLS/);
  });

  it('when a request has a missing, invalid or malformed bearer token, then admission is rejected before parsing or contacting Ollama', async t => {
    const security = await securityFixture(t);
    const f = await fixture(t, { env: { BACKEND_API_KEY_FILE: security.tokenFile } });

    for (const authorization of [undefined, 'Basic abc', 'Bearer invalid', `Bearer ${'x'.repeat(48)}`]) {
      const headers = { 'content-type': 'application/json' };
      if (authorization) headers.authorization = authorization;

      const response = await fetch(`${f.base}/chat`, { method: 'POST', headers, body: '{invalid' });

      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(await response.json(), { error: 'Unauthorized' });
    }

    assert.equal(f.routes.length, 0);
  });

  it('when a valid token is supplied, then the original SSE contract works and health remains public', async t => {
    const security = await securityFixture(t);
    const f = await fixture(t, { env: { BACKEND_API_KEY_FILE: security.tokenFile } });
    const health = await fetch(`${f.base}/health`);

    assert.deepEqual(await health.json(), { status: 'ok' });
    assert.equal(health.headers.get('x-powered-by'), null);

    const response = await fetch(`${f.base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${security.token}` },
      body: JSON.stringify({ prompt: 'hello' }),
    });

    assert.equal(response.status, 200);
    assert.equal(events(await response.text()).at(-1).data, '[DONE]');
    assert.equal(f.calls.length, 1);
  });

  it('when a token is configured without TLS on a LAN interface, then startup still fails', async t => {
    const security = await securityFixture(t);

    assert.throws(() => loadConfig({ HOST: '0.0.0.0', BACKEND_API_KEY_FILE: security.tokenFile }), /require an API key and TLS/);
  });

  it('when trusted TLS credentials are provided, then HTTPS works and an untrusted client fails verification', async t => {
    const security = await securityFixture(t);

    // Use a disposable self-signed certificate only as a test trust anchor.
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', security.keyFile, '-out', security.certFile], { stdio: 'ignore' });

    const config = loadConfig({ HOST: '0.0.0.0', BACKEND_API_KEY_FILE: security.tokenFile,
      BACKEND_TLS_CERT_FILE: security.certFile, BACKEND_TLS_KEY_FILE: security.keyFile });
    const listener = createListener(config);
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    t.after(() => new Promise(resolve => listener.close(resolve)));

    const port = listener.address().port;
    await assert.rejects(httpsRequest(port), /self.signed certificate/i);

    const ca = await readFile(security.certFile);
    const response = await httpsRequest(port, ca);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { status: 'ok' });

    const unauthorized = await httpsRequest(port, ca, { method: 'POST', path: '/chat' });
    const authorized = await httpsRequest(port, ca, { method: 'POST', path: '/chat',
      headers: { authorization: `Bearer ${security.token}` } });

    assert.equal(unauthorized.status, 401);
    assert.equal(authorized.status, 400);
  });
});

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

describe('Declarative model routing', () => {
  const inventory = () => defaultCatalog.models.map(entry => ({
    name: entry.tag, digest: entry.digest, size: entry.weightBytes,
    details: { quantization_level: entry.quantization },
  }));
  const routingFixture = (t, options = {}) => fixture(t, {
    ...options,
    models: options.models ?? inventory(),
    env: { MODEL_CATALOG_JSON: undefined, OLLAMA_MAX_MODEL_BYTES: String(20 * 1024 ** 3), ...options.env },
  });
  const completion = (base, model, options = {}) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], ...options }),
  });

  it('Given the reference catalogue, when profiles are requested, then their configured candidates are selected deterministically', async t => {
    const { base, calls } = await routingFixture(t);
    const list = await (await fetch(`${base}/v1/models`)).json();
    assert.deepEqual(list.data.map(model => model.id), ['gemma4:e2b', 'gemma4:e4b', 'gemma4:26b', 'fast', 'balanced', 'quality', 'auto']);
    assert.equal((await (await fetch(`${base}/v1/models/fast`)).json()).owned_by, 'ai-lab');
    for (const [profile, expected] of [['fast', 'gemma4:e2b'], ['balanced', 'gemma4:e4b'], ['quality', 'gemma4:26b'], ['auto', 'gemma4:e2b']]) {
      const response = await completion(base, profile);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).model, expected);
      assert.equal(calls.at(-1).model, expected);
    }
  });

  it('Given a changed digest, when an alias is requested, then only its authorized fallback may run', async t => {
    const models = inventory();
    models[0].digest = '0'.repeat(64);
    const { base, calls } = await routingFixture(t, { models });
    assert.equal((await completion(base, 'gemma4:e2b')).status, 422);
    assert.equal(calls.length, 0);
    const result = await completion(base, 'fast');
    assert.equal(result.status, 200);
    assert.equal((await result.json()).model, 'gemma4:e4b');
    assert.equal(calls.length, 1);
    const list = await (await fetch(`${base}/v1/models`)).json();
    assert.ok(!list.data.some(model => model.id === 'gemma4:e2b'));
  });

  it('Given a resident model, when auto or another alias is requested, then the resident candidate is reused without eviction', async t => {
    const { base, calls, state } = await routingFixture(t);
    state.residents = [inventory()[1]];
    assert.equal((await (await completion(base, 'auto')).json()).model, 'gemma4:e4b');
    assert.equal((await (await completion(base, 'quality')).json()).model, 'gemma4:e4b');
    assert.equal((await completion(base, 'gemma4:26b')).status, 409);
    assert.deepEqual(calls.map(call => call.model), ['gemma4:e4b', 'gemma4:e4b']);
  });

  it('Given insufficient GPU headroom for quality, when routing runs, then memory checks allow a smaller authorized candidate', async t => {
    const { base, calls } = await routingFixture(t, { getAvailableVram: async () => 13 * 1024 ** 3 });
    assert.equal((await (await completion(base, 'quality')).json()).model, 'gemma4:e4b');
    assert.equal(calls.length, 1);
    assert.equal((await completion(base, 'auto', { max_completion_tokens: 5000 })).status, 422);
    assert.equal(calls.length, 1);
  });

  it('Given an allowlist, when routing runs, then forbidden candidates are excluded from generation', async t => {
    const { base, calls } = await routingFixture(t, { env: { OLLAMA_ALLOWED_MODELS: 'gemma4:e2b' } });
    assert.equal((await (await completion(base, 'quality')).json()).model, 'gemma4:e2b');
    assert.equal((await completion(base, 'gemma4:26b')).status, 403);
    assert.equal(calls.length, 1);
  });

  it('Given a new declared model, when the profile is changed, then the router needs no family-specific code', async t => {
    const catalog = structuredClone(defaultCatalog);
    const entry = { ...catalog.models[0], id: 'my-model', tag: 'new-family:small', digest: 'c'.repeat(64) };
    catalog.models.push(entry);
    catalog.profiles.fast = [entry.id];
    const models = [...inventory(), { name: entry.tag, size: entry.weightBytes, digest: entry.digest, details: { quantization_level: entry.quantization } }];
    const { base, calls } = await routingFixture(t, { models, env: { MODEL_CATALOG_JSON: JSON.stringify(catalog) } });
    assert.equal((await (await completion(base, 'fast')).json()).model, entry.tag);
    assert.equal((await (await completion(base, entry.id)).json()).model, entry.tag);
    assert.deepEqual(calls.map(call => call.model), [entry.tag, entry.tag]);
  });

  it('Given a model without reasoning capability, when legacy chat requests thinking, then routing rejects or selects another candidate', async t => {
    const catalog = structuredClone(defaultCatalog);
    catalog.models[0].capabilities = ['text'];
    catalog.models[0].structuredRequiresThinking = false;
    const { chat, calls } = await routingFixture(t, { env: { MODEL_CATALOG_JSON: JSON.stringify(catalog) } });
    assert.equal((await chat({ model: 'gemma4:e2b', prompt: 'hello', think: true })).status, 422);
    const result = await chat({ model: 'fast', prompt: 'hello', think: true });
    assert.equal(result.status, 200);
    await result.text();
    assert.equal(calls[0].model, 'gemma4:e4b');
  });

  it('Given an upstream generation failure, when an alias is selected, then no alternative is attempted after dispatch', async t => {
    const { base, calls } = await routingFixture(t, { generate: (_req, res) => res.writeHead(500).end() });
    assert.equal((await completion(base, 'fast')).status, 502);
    assert.equal(calls.length, 1);
  });

  it('Given a new unvalidated runtime version, when a pinned model or alias is requested, then dispatch is refused', async t => {
    const { base, calls } = await routingFixture(t, { runtimeVersion: '0.99.0' });
    assert.equal((await completion(base, 'gemma4:e2b')).status, 422);
    assert.equal((await completion(base, 'fast')).status, 422);
    assert.equal(calls.length, 0);
    const list = await (await fetch(`${base}/v1/models`)).json();
    assert.deepEqual(list.data, []);
  });

  it('Given invalid catalogue configuration, when loading settings, then startup fails', () => {
    const catalog = structuredClone(defaultCatalog);
    catalog.profiles.fast = ['missing'];
    assert.throws(() => loadConfig({ MODEL_CATALOG_JSON: JSON.stringify(catalog) }), /Invalid model profile/);
    catalog.profiles.fast = ['gemma4:e2b'];
    catalog.models[0].digest = 'invalid';
    assert.throws(() => loadConfig({ MODEL_CATALOG_JSON: JSON.stringify(catalog) }), /Invalid model catalogue/);
  });
});

describe('Gateway advanced capabilities', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uAAAAAASUVORK5CYII=';
  const image = (url = `data:image/png;base64,${png}`) => ({ type: 'image_url', image_url: { url } });
  const imageMessage = { role: 'user', content: [{ type: 'text', text: 'Describe the image' }, image()] };
  const schema = {
    type: 'object',
    properties: { color: { type: 'string' } },
    required: ['color'],
    additionalProperties: false,
  };
  const responseFormat = { type: 'json_schema', json_schema: { name: 'color', strict: true, schema } };
  const tools = [{
    type: 'function',
    function: {
      name: 'get_color',
      parameters: schema,
    },
  }];
  const nativeCall = { function: { index: 0, name: 'get_color', arguments: { color: 'red' } } };
  const finish = { ...terminal, message: { role: 'assistant', content: '' } };

  const capabilityFixture = (t, options = {}) => fixture(t, {
    ...options,
    models: defaultCatalog.models.map(entry => ({
      name: entry.tag,
      digest: entry.digest,
      size: entry.weightBytes,
      details: { quantization_level: entry.quantization },
    })),
    env: { MODEL_CATALOG_JSON: undefined, OLLAMA_MAX_MODEL_BYTES: String(20 * 1024 ** 3), ...options.env },
  });

  const complete = (base, options = {}) => fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemma4:e2b',
      messages: [{ role: 'user', content: 'hello' }],
      ...options,
    }),
  });

  it('Given a local base64 image, when a vision model is selected, then Ollama receives text and native image data', async t => {
    const { base, calls } = await capabilityFixture(t);
    const response = await complete(base, { messages: [imageMessage] });

    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].messages, [{ role: 'user', content: 'Describe the image', images: [png] }]);
  });

  it('Given JPEG and WebP data URLs, when vision is requested, then both validated formats reach the provider', async t => {
    const jpeg = '/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==';
    const webp = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=';
    const { base, calls } = await capabilityFixture(t);

    const response = await complete(base, {
      messages: [{ role: 'user', content: [
        image('data:image/jpeg;base64,' + jpeg),
        image('data:image/webp;base64,' + webp),
      ] }],
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].messages[0].images, [jpeg, webp]);
  });

  it('Given unsupported or malformed images, when requests are validated, then no provider is contacted', async t => {
    const { base, routes } = await capabilityFixture(t);

    for (const part of [
      image('https://example.invalid/photo.png'),
      image('data:image/jpeg;base64,' + png),
      image('data:image/png;base64,AAAA'),
      image('data:image/png;base64,' + 'A'.repeat(1_400_000)),
    ]) {
      const response = await complete(base, { messages: [{ role: 'user', content: [part] }] });
      assert.ok([400, 413].includes(response.status));
    }

    const tooMany = await complete(base, { messages: [{ role: 'user', content: [image(), image(), image()] }] });
    assert.equal(tooMany.status, 413);
    assert.deepEqual(routes, []);
  });

  it('Given an alias whose first model lacks vision, when an image is requested, then a capable alternative is selected', async t => {
    const catalog = structuredClone(defaultCatalog);
    catalog.models[0].capabilities = ['text'];
    catalog.models[0].structuredRequiresThinking = false;
    const { base, calls } = await capabilityFixture(t, { env: { MODEL_CATALOG_JSON: JSON.stringify(catalog) } });

    // Explicit model identity must be preserved even when the requested capability is missing.
    assert.equal((await complete(base, { messages: [imageMessage] })).status, 422);
    const response = await complete(base, { model: 'fast', messages: [imageMessage] });

    assert.equal(response.status, 200);
    assert.equal((await response.json()).model, 'gemma4:e4b');
    assert.equal(calls.length, 1);
  });

  it('Given insufficient vision workspace, when an image is requested, then memory admission rejects before generation', async t => {
    const entry = defaultCatalog.models[0];
    const { base, calls, state } = await capabilityFixture(t, {
      getAvailableVram: async () => 2 * 1024 ** 3,
    });
    state.residents = [{ name: entry.tag, digest: entry.digest }];

    assert.equal((await complete(base, { messages: [imageMessage] })).status, 503);
    assert.equal(calls.length, 0);
  });

  it('Given function definitions, when the model emits a call, then its ID and arguments are accessible to the client and usable in history', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res, payload) => {
        if (payload.messages.at(-1).role === 'tool') {
          res.end(record({ message: { content: 'red' }, done: false }) + record(finish));
        } else {
          res.end(record({ message: { content: '', thinking: 'thought', tool_calls: [nativeCall] }, done: false }) + record(finish));
        }
      },
    });

    const first = await complete(base, { tools, think: true });
    assert.equal(first.status, 200);
    const data = await first.json();
    const message = data.choices[0].message;
    const call = message.tool_calls[0];

    assert.equal(data.choices[0].finish_reason, 'tool_calls');
    assert.equal(message.content, null);
    assert.equal(message.reasoning_content, 'thought');
    assert.match(call.id, /^call_/);
    assert.deepEqual(JSON.parse(call.function.arguments), { color: 'red' });
    assert.equal(calls[0].tools[0].function.name, 'get_color');

    const followup = await complete(base, {
      tools,
      messages: [
        { role: 'user', content: 'hello' },
        message,
        { role: 'tool', tool_call_id: call.id, content: 'red' },
      ],
    });

    assert.equal(followup.status, 200);
    assert.equal((await followup.json()).choices[0].message.content, 'red');
    assert.deepEqual(calls[1].messages.at(-1), { role: 'tool', content: 'red', tool_name: 'get_color' });
    assert.deepEqual(calls[1].messages[1].tool_calls[0].function.arguments, { color: 'red' });
    assert.equal(calls[1].messages[1].thinking, 'thought');
  });

  it('Given an official SDK streaming tool request, when a function call arrives, then it receives indexed deltas and tool_calls finish reason', async t => {
    const { base } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { tool_calls: [nativeCall] }, done: false }) + record(finish)),
    });

    const client = new OpenAI({ baseURL: base + '/v1', apiKey: 'local-test', maxRetries: 0 });
    const stream = await client.chat.completions.create({
      model: 'gemma4:e2b', messages: [{ role: 'user', content: 'hello' }], tools, stream: true,
    });
    const chunks = await Array.fromAsync(stream);
    const emitted = chunks.flatMap(chunk => chunk.choices.flatMap(choice => choice.delta.tool_calls ?? []));

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].index, 0);
    assert.equal(emitted[0].function.name, 'get_color');
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
  });

  it('Given an invalid tool call or history, when the API receives it, then invalid arguments and unknown IDs are rejected', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({
        message: { tool_calls: [{ function: { name: 'get_color', arguments: { color: 123 } } }] },
        done: false,
      }) + record(finish)),
    });

    assert.equal((await complete(base, { tools })).status, 502);
    assert.equal((await complete(base, { messages: [{ role: 'tool', tool_call_id: 'missing', content: 'result' }] })).status, 400);
    assert.equal((await complete(base, { tools, tool_choice: 'required' })).status, 400);
    assert.equal(calls.length, 1);
  });

  it('Given a requested JSON schema, when fragmented valid JSON completes, then only the validated result is emitted', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { content: '{"color":' }, done: false })
        + record({ message: { content: '"red"}' }, done: false }) + record(finish)),
    });

    const response = await complete(base, { response_format: responseFormat, stream: true });
    const chunks = events(await response.text()).slice(0, -1).map(event => JSON.parse(event.data));
    const visible = chunks.flatMap(chunk => chunk.choices).map(choice => choice.delta.content).filter(Boolean);

    assert.deepEqual(visible, ['{"color":"red"}']);
    assert.deepEqual(calls[0].format, schema);
  });

  it('Given a pinned runtime requiring thinking for constraints, when JSON is requested, then default thinking is enabled silently and explicit disabling is rejected', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { thinking: 'hidden', content: '{"color":"red"}' }, done: false }) + record(finish)),
    });

    const response = await complete(base, { response_format: responseFormat });
    assert.equal(response.status, 200);
    const message = (await response.json()).choices[0].message;
    assert.equal(message.content, '{"color":"red"}');
    assert.equal(message.reasoning_content, undefined);
    assert.equal(calls[0].think, true);

    const incompatible = await complete(base, { response_format: responseFormat, think: false });
    assert.equal(incompatible.status, 422);
    assert.equal(calls.length, 1);
  });

  it('Given an image with a JSON object format, when both capabilities are requested, then native inputs and output validation are combined', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { content: '{"color":"red"}' }, done: false }) + record(finish)),
    });

    const response = await complete(base, {
      messages: [imageMessage],
      response_format: { type: 'json_object' },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse((await response.json()).choices[0].message.content), { color: 'red' });
    assert.deepEqual(calls[0].messages[0].images, [png]);
    assert.equal(calls[0].format, 'json');
    assert.equal(calls[0].think, true);
  });

  it('Given invalid generated JSON, when the response schema is checked, then invalid content is not delivered as a successful response', async t => {
    const { base } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { content: '{"color":1}' }, done: false }) + record(finish)),
    });

    assert.equal((await complete(base, { response_format: responseFormat })).status, 502);
    const stream = await complete(base, { response_format: responseFormat, stream: true });
    const frames = events(await stream.text());

    assert.ok(!frames.some(frame => frame.data === '[DONE]' || frame.data.includes('{"color":1}')));
    assert.equal(JSON.parse(frames.at(-1).data).error.type, 'server_error');
  });

  it('Given invalid or asynchronous schemas, when the request is validated, then they fail before contacting the provider', async t => {
    const { base, routes } = await capabilityFixture(t);

    for (const invalid of [{ type: 'invalid' }, { $ref: 'https://example.invalid/schema' }, { $async: true, type: 'object' }]) {
      const response = await complete(base, { response_format: { type: 'json_schema', json_schema: { name: 'bad', schema: invalid } } });
      assert.equal(response.status, 400);
    }

    assert.deepEqual(routes, []);
  });

  it('Given a schema pattern, when a long nonmatching string is validated, then validation rejects it without unbounded regex backtracking', () => {
    const format = parseResponseFormat({
      type: 'json_schema',
      json_schema: {
        name: 'pattern',
        schema: { type: 'object', properties: { text: { type: 'string', pattern: '^(a+)+$' } } },
      },
    });

    assert.throws(() => validateStructuredOutput(format, JSON.stringify({ text: 'a'.repeat(20_000) + '!' })), /does not match/);
  });

  it('Given explicit thinking, when generation emits reasoning and final text, then the channels are distinct in streaming and complete responses', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { thinking: 'thought' }, done: false })
        + record({ message: { content: 'answer' }, done: false }) + record(finish)),
    });

    const data = await (await complete(base, { think: true })).json();
    assert.equal(data.choices[0].message.reasoning_content, 'thought');
    assert.equal(data.choices[0].message.content, 'answer');
    assert.equal(calls[0].think, true);

    const stream = await complete(base, { think: true, stream: true });
    const chunks = events(await stream.text()).slice(0, -1).map(event => JSON.parse(event.data));
    assert.ok(chunks.some(chunk => chunk.choices[0].delta.reasoning_content === 'thought'));
    assert.ok(chunks.some(chunk => chunk.choices[0].delta.content === 'answer'));

    const hidden = await (await complete(base)).json();
    assert.equal(hidden.choices[0].message.reasoning_content, undefined);
    assert.equal(hidden.choices[0].message.content, 'answer');
  });
});
