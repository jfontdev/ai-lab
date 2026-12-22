import express from 'express';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import { HttpError, readNdjson, metrics, modelName, admitModel, checkedFetch } from './lib/ollama.js';
import { ChatQueue } from './lib/chat-queue.js';
import { frameSse, writeSse } from './lib/sse.js';

const GiB = 1024 ** 3;

/**
 * Runtime settings validated at application startup.
 * @typedef {Object} BackendConfig
 * @property {string} host HTTP listening address.
 * @property {number} port HTTP listening port.
 * @property {URL} ollamaUrl Ollama API origin.
 * @property {string} defaultModel Default local model tag.
 * @property {Set<string>|null} allowedModels Optional set of canonical permitted tags.
 * @property {number} maxModelBytes Maximum installed model size in bytes.
 * @property {number} minAvailableRamBytes Minimum available general memory in bytes.
 * @property {number} vramReserveBytes GPU memory reserved for buffers and context, in bytes.
 * @property {number} context Requested context capacity in tokens.
 * @property {string} keepAlive Ollama model residency duration.
 * @property {number} promptBytes Maximum prompt size in UTF-8 bytes.
 * @property {number} timeoutMs Request deadline in milliseconds, including queue time.
 * @property {number} queueLimit Maximum number of waiting chat requests.
 */

/**
 * Validates an integer environment setting within an inclusive range.
 * @param {NodeJS.ProcessEnv} env Environment variables.
 * @param {string} name Setting name.
 * @param {number} fallback Default when the variable is absent.
 * @param {number} min Minimum accepted value.
 * @param {number} [max=Number.MAX_SAFE_INTEGER] Maximum accepted value.
 * @returns {number} Validated setting.
 * @throws {Error} If the setting is invalid.
 */
const integerSetting = (env, name, fallback, min, max = Number.MAX_SAFE_INTEGER) => {
  const value = env[name] === undefined ? fallback : Number(env[name]);

  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}`);
  }

  return value;
};

/**
 * Loads runtime settings, including the memory budget measured on the GEEKOM.
 * @param {NodeJS.ProcessEnv} [env=process.env] Environment variables.
 * @returns {BackendConfig} Validated application configuration.
 * @throws {Error} If an origin or numeric setting is invalid.
 */
const loadConfig = (env = process.env) => {
  const ollamaUrl = new URL(env.OLLAMA_URL || 'http://127.0.0.1:11434');

  if (!['http:', 'https:'].includes(ollamaUrl.protocol) || ollamaUrl.username || ollamaUrl.password) {
    throw new Error('Invalid OLLAMA_URL');
  }

  const allowed = env.OLLAMA_ALLOWED_MODELS?.split(',').map(name => name.trim()).filter(Boolean);

  return {
    host: env.HOST || '0.0.0.0',
    port: integerSetting(env, 'PORT', 3000, 1, 65535),
    ollamaUrl,
    defaultModel: env.OLLAMA_MODEL || 'gemma4:e4b',
    allowedModels: allowed?.length ? new Set(allowed.map(modelName)) : null,
    maxModelBytes: integerSetting(env, 'OLLAMA_MAX_MODEL_BYTES', 20 * GiB, 1),
    minAvailableRamBytes: integerSetting(env, 'OLLAMA_MIN_AVAILABLE_RAM_BYTES', 2 * GiB, 0),
    vramReserveBytes: integerSetting(env, 'OLLAMA_VRAM_RESERVE_BYTES', 2 * GiB, 0),
    context: integerSetting(env, 'OLLAMA_NUM_CTX', 4096, 1),
    keepAlive: env.OLLAMA_KEEP_ALIVE ?? '30s',
    promptBytes: integerSetting(env, 'CHAT_MAX_PROMPT_BYTES', 64 * 1024, 1),
    timeoutMs: integerSetting(env, 'CHAT_TIMEOUT_MS', 240_000, 1, 2 ** 31 - 1),
    queueLimit: integerSetting(env, 'CHAT_QUEUE_LIMIT', 1, 0),
  };
};

/**
 * Validates the request before it can enter the inference queue.
 * @param {Record<string, unknown>|undefined} body Parsed JSON request body.
 * @param {BackendConfig} config Application configuration.
 * @returns {{prompt: string, model: string, format: string, think: boolean|undefined}} Validated chat input.
 * @throws {HttpError} If an input field violates the chat contract.
 */
const parseChat = (body, config) => {
  if (typeof body?.prompt !== 'string' || !body.prompt.trim()) {
    throw new HttpError(400, 'Prompt is required');
  }

  // Measure UTF-8 bytes because JavaScript string length counts UTF-16 code units.
  if (Buffer.byteLength(body.prompt, 'utf8') > config.promptBytes) {
    throw new HttpError(413, 'Prompt is too large');
  }

  const model = body.model === undefined ? config.defaultModel : body.model;
  if (typeof model !== 'string' || !model.trim() || /\s/.test(model) || model.length > 256) {
    throw new HttpError(400, 'Invalid model name');
  }

  const format = body.stream_format === undefined ? 'text' : body.stream_format;
  if (format !== 'text' && format !== 'json') {
    throw new HttpError(400, 'Invalid stream_format');
  }

  if (body.think !== undefined && typeof body.think !== 'boolean') {
    throw new HttpError(400, 'think must be a boolean');
  }

  return { prompt: body.prompt, model, format, think: body.think };
};

/**
 * Creates the Express application without opening a listening socket.
 * @param {BackendConfig} [config=loadConfig()] Application configuration.
 * @param {Object} [options] Optional system memory readers for isolated tests.
 * @param {() => Promise<number>} [options.getAvailableMemory] Available general memory in bytes.
 * @param {() => Promise<number|null>} [options.getAvailableVram] Available GPU memory in bytes.
 * @returns {import('express').Express} Configured application.
 */
const createApp = (config = loadConfig(), { getAvailableMemory, getAvailableVram } = {}) => {
  const app = express();
  const queue = new ChatQueue(config.queueLimit);

  // JSON escape sequences may occupy up to six bytes per decoded input byte.
  app.use(express.json({ limit: Math.max(128 * 1024, config.promptBytes * 6 + 4096) }));

  app.get('/health', (req, res) => res.json({ status: 'ok' }));

  app.post('/chat', async (req, res) => {
    // The same signal cancels queue waits, upstream HTTP and stalled SSE writes.
    const controller = new AbortController();
    const { signal } = controller;
    const enqueuedAt = performance.now();
    const deadline = setTimeout(() => controller.abort(new HttpError(504, 'Chat request timed out')), config.timeoutMs);

    // The response can close after the request body has already been consumed.
    const onClose = () => {
      if (!res.writableFinished) controller.abort(new Error('Client disconnected'));
    };
    res.once('close', onClose);

    let release;

    try {
      const chat = parseChat(req.body, config);

      // Hold the queue slot throughout model admission and inference.
      release = await queue.acquire(signal);
      signal.throwIfAborted();
      const queueSeconds = (performance.now() - enqueuedAt) / 1000;

      const model = await admitModel(config, chat.model, signal, getAvailableMemory, getAvailableVram);
      const started = performance.now();
      const admissionSeconds = (started - enqueuedAt) / 1000 - queueSeconds;

      const upstream = await checkedFetch(config, '/api/generate', signal, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model, prompt: chat.prompt, stream: true, keep_alive: config.keepAlive,
          options: { num_ctx: config.context },
          ...(chat.think === undefined ? {} : { think: chat.think }),
        }),
      });

      // Delay SSE headers until Ollama has accepted the generation request.
      if (!upstream.body) throw new HttpError(502, 'Ollama response has no body');
      signal.throwIfAborted();

      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();

      let first = null;
      let visible = null;
      let terminal = null;

      for await (const record of readNdjson(upstream.body)) {
        signal.throwIfAborted();
        if (record.error) throw new HttpError(502, 'Ollama reported a stream error');

        const text = record.response ?? '';
        const thinking = record.thinking ?? '';
        if (typeof text !== 'string' || typeof thinking !== 'string' || typeof record.done !== 'boolean') {
          throw new HttpError(502, 'Invalid Ollama stream fields');
        }

        // The first generated fragment can belong to a hidden thinking channel.
        if ((text || thinking) && first === null) first = (performance.now() - started) / 1000;
        if (text) {
          if (visible === null) visible = (performance.now() - started) / 1000;
          if (chat.format === 'json') await writeSse(res, JSON.stringify({ text }), 'delta', signal);
          else await writeSse(res, text, undefined, signal);
        }

        if (record.done) {
          terminal = record;
          break;
        }
      }

      // Only a terminal record contains final token counts and native timings.
      if (!terminal) throw new HttpError(502, 'Ollama stream ended before completion');

      const finished = performance.now();
      const result = metrics(terminal, {
        model, first, visible, elapsed: (finished - started) / 1000,
        queue: queueSeconds, admission: admissionSeconds, requestElapsed: (finished - enqueuedAt) / 1000,
      });

      // A successful stream ends with metrics followed by one completion marker.
      await writeSse(res, JSON.stringify(result), 'metrics', signal);
      await writeSse(res, '[DONE]', undefined, signal);
      res.end();
    } catch (error) {
      if (res.destroyed || res.writableEnded) return;

      const failure = signal.aborted ? signal.reason : error;
      const status = failure instanceof HttpError ? failure.status : 502;
      const message = failure instanceof HttpError ? failure.message : 'Ollama request failed';

      // Before SSE starts, send an HTTP error. Afterward, use an SSE error event.
      if (!res.headersSent) {
        res.status(status).json({ error: message });
      } else if (signal.aborted) {
        // Close a blocked socket immediately; an available socket can receive the timeout event.
        if (status === 504 && !res.writableNeedDrain) {
          res.end(frameSse(JSON.stringify({ error: message }), 'error'));
        } else {
          res.destroy();
        }
      } else {
        try {
          await writeSse(res, JSON.stringify({ error: message }), 'error', signal);
          res.end();
        } catch {
          res.destroy();
        }
      }
    } finally {
      // Dispose of request resources before making the queue slot available.
      clearTimeout(deadline);
      res.removeListener('close', onClose);
      if (!signal.aborted) controller.abort();
      release?.();
    }
  });

  // Normalize input parser errors and avoid exposing internal exception details.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);

    const status = error.status === 413 ? 413 : error.status === 400 ? 400 : 500;
    res.status(status).json({ error: status === 413 ? 'Request body is too large' : status === 400 ? 'Invalid JSON body' : 'Internal server error' });
  });

  return app;
};

// Start the server only when invoked directly; importing the factory is safe for tests.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const config = loadConfig();
  createApp(config).listen(config.port, config.host, () => {
    console.log(`AI streaming backend listening on ${config.host}:${config.port}`);
  });
}

export { createApp, loadConfig };
