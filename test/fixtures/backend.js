import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { createApp, loadConfig } from '../../dist/server.js';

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
export { terminal, record, installed, listen, fixture, events, deferred };
