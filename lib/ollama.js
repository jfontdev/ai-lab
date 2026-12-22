const { readFile, readdir } = require('node:fs/promises');
const { freemem } = require('node:os');

/** Error with a client-facing HTTP status and message. */
class HttpError extends Error {
  /**
   * @param {number} status HTTP status code.
   * @param {string} message Message safe to return to the client.
   */
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Bound the decoded NDJSON record buffer even if the upstream never sends a newline.
const MAX_RECORD_LENGTH = 2 * 1024 * 1024;

/**
 * Parses one complete NDJSON line; empty lines are skipped.
 * @param {string} line Decoded line without its newline delimiter.
 * @returns {Record<string, unknown>|null} Parsed record, if present.
 * @throws {HttpError} For oversized or malformed upstream records.
 */
const parseRecord = (line) => {
  if (line.length > MAX_RECORD_LENGTH) {
    throw new HttpError(502, 'Ollama NDJSON record is too large');
  }

  if (!line.trim()) return null;

  let record;
  try {
    record = JSON.parse(line);
  } catch {
    throw new HttpError(502, 'Invalid NDJSON from Ollama');
  }

  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    throw new HttpError(502, 'Invalid Ollama stream record');
  }

  return record;
};

/**
 * Yields complete NDJSON records across arbitrary HTTP and UTF-8 boundaries.
 * Cancels and releases the reader when iteration stops, including early exit.
 * @param {ReadableStream<Uint8Array>} body Ollama response body.
 * @yields {Record<string, unknown>} Parsed JSON object.
 * @returns {AsyncGenerator<Record<string, unknown>, void, unknown>} Record iterator.
 * @throws {HttpError} If decoding or record validation fails.
 */
async function* readNdjson(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';

  try {
    while (true) {
      const { value, done } = await reader.read();

      // Keep decoder state across chunks; flush any pending UTF-8 bytes at EOF.
      try {
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      } catch {
        throw new HttpError(502, 'Invalid UTF-8 from Ollama');
      }

      // Emit complete lines and carry the unfinished suffix into the next read.
      let newline;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const record = parseRecord(line);
        if (record) yield record;
      }

      if (buffer.length > MAX_RECORD_LENGTH) {
        throw new HttpError(502, 'Ollama NDJSON record is too large');
      }

      // The final valid JSON record may lack a newline delimiter.
      if (done) {
        const record = parseRecord(buffer);
        if (record) yield record;
        return;
      }
    }
  } finally {
    // Breaking after the terminal record must also release the upstream body.
    try {
      await reader.cancel();
    } catch {
      // An aborted or failed upstream may already have closed the reader.
    } finally {
      reader.releaseLock();
    }
  }
}

/**
 * Normalizes a non-negative integer counter while preserving genuine zero values.
 * @param {unknown} value Reported counter.
 * @returns {number|null} Valid counter, or null when unavailable.
 */
const count = (value) => {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
};

/**
 * Converts a native nanosecond duration into seconds.
 * @param {unknown} value Native duration in nanoseconds.
 * @returns {number|null} Duration in seconds, or null when unavailable.
 */
const seconds = (value) => {
  return count(value) === null ? null : value / 1e9;
};

/**
 * Computes the token rate only when both inputs are meaningful.
 * @param {number|null} tokens Token count.
 * @param {number|null} duration Elapsed seconds.
 * @returns {number|null} Tokens per second, or null for an undefined rate.
 */
const rate = (tokens, duration) => {
  return tokens !== null && duration !== null && duration > 0 ? tokens / duration : null;
};

/**
 * Monotonic timings recorded separately from Ollama's native durations.
 * @typedef {Object} RequestTiming
 * @property {string} model Resolved model tag.
 * @property {number|null} first Time to the first generated fragment in seconds.
 * @property {number|null} visible Time to the first visible fragment in seconds.
 * @property {number} elapsed Generation HTTP elapsed seconds.
 * @property {number} queue Queue elapsed seconds.
 * @property {number} [admission] Model admission elapsed seconds.
 * @property {number} [requestElapsed] Total handler elapsed seconds.
 */

/**
 * Normalizes native terminal metrics and gateway-observed timings.
 * @param {Record<string, unknown>} terminal Ollama's final NDJSON record.
 * @param {RequestTiming} timing Gateway-observed request timings.
 * @returns {Object} Serializable metrics, using null for unavailable counters and rates.
 */
const metrics = (terminal, timing) => {
  const prompt = count(terminal.prompt_eval_count);
  const generated = count(terminal.eval_count);

  // Count uncached prompt tokens only when the runtime reports a valid cache count.
  const reportedCache = count(terminal.prompt_eval_cached_count);
  const cached = prompt !== null && reportedCache !== null && reportedCache <= prompt
    ? reportedCache : null;
  const uncached = cached === null ? null : prompt - cached;

  const prefillDuration = seconds(terminal.prompt_eval_duration);
  const generationDuration = seconds(terminal.eval_duration);

  return {
    model: timing.model,
    done_reason: typeof terminal.done_reason === 'string' ? terminal.done_reason : null,
    prompt_eval_count: prompt,
    prompt_eval_cached_count: cached,
    prompt_uncached_count: uncached,
    eval_count: generated,
    total_duration_s: seconds(terminal.total_duration),
    load_duration_s: seconds(terminal.load_duration),
    prompt_eval_duration_s: prefillDuration,
    eval_duration_s: generationDuration,
    prefill_basis: uncached === null ? 'reported-count-cache-unknown' : 'uncached',
    prefill_tps: rate(uncached ?? prompt, prefillDuration),
    generation_tps: rate(generated, generationDuration),
    ttft_first_s: timing.first,
    ttft_visible_s: timing.visible,
    elapsed_s: timing.elapsed,
    queue_s: timing.queue,
    admission_s: timing.admission,
    request_elapsed_s: timing.requestElapsed,
  };
};

/**
 * Expands an unversioned model name to its canonical latest tag.
 * @param {string} name Installed or requested model name.
 * @returns {string} Versioned model tag.
 */
const modelName = (name) => {
  // Inspect the last component because a registry host may contain its own port.
  const last = name.slice(name.lastIndexOf('/') + 1);
  return last.includes(':') ? name : `${name}:latest`;
};

/**
 * Reads the host's available general memory, with an OS fallback.
 * @returns {Promise<number>} Available memory in bytes.
 */
const availableMemory = async () => {
  try {
    const meminfo = await readFile('/proc/meminfo', 'utf8');

    // MemAvailable includes memory that Linux estimates can be reclaimed.
    const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (match) return Number(match[1]) * 1024;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  return freemem();
};

/**
 * Reads the free VRAM of the largest available individual DRM device.
 * @returns {Promise<number|null>} Estimated GPU memory in bytes, or null if counters are unavailable.
 */
const availableVram = async () => {
  let cards;

  try {
    cards = await readdir('/sys/class/drm');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }

  const available = [];
  for (const card of cards.filter(name => /^card\d+$/.test(name))) {
    const device = `/sys/class/drm/${card}/device`;

    try {
      const [total, used] = await Promise.all(['mem_info_vram_total', 'mem_info_vram_used'].map(
        name => readFile(`${device}/${name}`, 'utf8').then(Number),
      ));

      if (Number.isSafeInteger(total) && Number.isSafeInteger(used) && total >= used && used >= 0) {
        available.push(total - used);
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(error.code)) throw error;
    }
  }

  // The GEEKOM has one AMD GPU. With multiple counters the available memory
  // of the largest individual device is the estimate, without assuming pooling.
  return available.length ? Math.max(...available) : null;
};

/**
 * Sends an abortable request to the configured Ollama origin and checks its status.
 * @param {import('../server').BackendConfig} config Application configuration.
 * @param {string} path Ollama API endpoint.
 * @param {AbortSignal} signal Shared request cancellation signal.
 * @param {RequestInit} [options] Request method, headers and body.
 * @returns {Promise<Response>} Successful upstream response.
 * @throws {HttpError} For a non-successful HTTP status.
 */
const checkedFetch = async (config, path, signal, options = {}) => {
  const response = await fetch(new URL(path, config.ollamaUrl), {
    ...options, signal, redirect: 'error',
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(502, `Ollama returned HTTP ${response.status}`);
  }

  return response;
};

/**
 * Model metadata used for local admission checks.
 * @typedef {Object} OllamaModel
 * @property {string} name Model tag.
 * @property {string} [digest] Content digest.
 * @property {number} [size] Size reported by Ollama in bytes.
 * @property {string} [remote_model] Remote model name, when applicable.
 * @property {string} [remote_host] Remote provider, when applicable.
 */

/**
 * Retrieves and validates the installed or resident model inventory.
 * @param {import('../server').BackendConfig} config Application configuration.
 * @param {string} path Inventory endpoint (`/api/tags` or `/api/ps`).
 * @param {AbortSignal} signal Shared request cancellation signal.
 * @returns {Promise<OllamaModel[]>} Model entries returned by Ollama.
 * @throws {HttpError} If the inventory response is malformed or fails.
 */
const listModels = async (config, path, signal) => {
  const response = await checkedFetch(config, path, signal);

  let data;
  try {
    data = await response.json();
  } catch {
    signal.throwIfAborted();
    throw new HttpError(502, 'Invalid model inventory from Ollama');
  }

  if (!Array.isArray(data?.models) || data.models.some(model => !model || typeof model.name !== 'string')) {
    throw new HttpError(502, 'Invalid model inventory from Ollama');
  }

  return data.models;
};

/**
 * Checks local model eligibility, residency and estimated memory headroom before generation.
 * @param {import('../server').BackendConfig} config Application configuration.
 * @param {string} requested Requested model name or tag.
 * @param {AbortSignal} signal Shared request cancellation signal.
 * @param {() => Promise<number>} [getAvailableMemory=availableMemory] General memory reader.
 * @param {() => Promise<number|null>} [getAvailableVram=availableVram] GPU memory reader.
 * @returns {Promise<string>} Resolved local model tag.
 * @throws {HttpError} If the model or current host conditions prohibit admission.
 */
const admitModel = async (config, requested, signal, getAvailableMemory = availableMemory, getAvailableVram = availableVram) => {
  const canonical = modelName(requested);

  if (config.allowedModels && !config.allowedModels.has(canonical)) {
    throw new HttpError(403, 'Model is not allowed');
  }

  // Inventory validation excludes remote models and weights outside the local budget.
  const models = await listModels(config, '/api/tags', signal);
  const model = models.find(entry => modelName(entry.name) === canonical);
  if (!model || model.remote_model || model.remote_host) {
    throw new HttpError(404, 'Local model is not installed');
  }

  if (!Number.isSafeInteger(model.size) || model.size <= 0 || model.size > config.maxModelBytes) {
    throw new HttpError(422, 'Model exceeds the local model memory budget');
  }

  // A changed digest means the requested tag may now resolve to different weights.
  const residents = await listModels(config, '/api/ps', signal);
  if (residents.some(entry => modelName(entry.name) !== canonical
    || (entry.digest && model.digest && entry.digest !== model.digest))) {
    throw new HttpError(409, 'Another model is resident in Ollama; retry after it is released');
  }

  if (await getAvailableMemory() < config.minAvailableRamBytes) {
    throw new HttpError(503, 'Insufficient available system RAM');
  }

  // The same resident model already occupies VRAM; estimate headroom on cold loads.
  if (residents.length === 0) {
    const freeVram = await getAvailableVram();
    if (freeVram !== null && model.size + config.vramReserveBytes > freeVram) {
      throw new HttpError(503, 'Insufficient available GPU memory for model load');
    }
  }

  return model.name;
}

module.exports = { HttpError, readNdjson, metrics, modelName, admitModel, checkedFetch };
