const { readFile, readdir } = require('node:fs/promises');
const { freemem } = require('node:os');

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const MAX_RECORD_LENGTH = 2 * 1024 * 1024;

function parseRecord(line) {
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
}

async function* readNdjson(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      try {
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      } catch {
        throw new HttpError(502, 'Invalid UTF-8 from Ollama');
      }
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
      if (done) {
        const record = parseRecord(buffer);
        if (record) yield record;
        return;
      }
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // An aborted or failed upstream may already have closed the reader.
    } finally {
      reader.releaseLock();
    }
  }
}

function count(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function seconds(value) {
  return count(value) === null ? null : value / 1e9;
}

function rate(tokens, duration) {
  return tokens !== null && duration !== null && duration > 0 ? tokens / duration : null;
}

function metrics(terminal, timing) {
  const prompt = count(terminal.prompt_eval_count);
  const generated = count(terminal.eval_count);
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
}

function modelName(name) {
  const last = name.slice(name.lastIndexOf('/') + 1);
  return last.includes(':') ? name : `${name}:latest`;
}

async function availableMemory() {
  try {
    const meminfo = await readFile('/proc/meminfo', 'utf8');
    const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);
    if (match) return Number(match[1]) * 1024;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  return freemem();
}

async function availableVram() {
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
}

async function checkedFetch(config, path, signal, options = {}) {
  const response = await fetch(new URL(path, config.ollamaUrl), {
    ...options, signal, redirect: 'error',
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(502, `Ollama returned HTTP ${response.status}`);
  }
  return response;
}

async function listModels(config, path, signal) {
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
}

async function admitModel(config, requested, signal, getAvailableMemory = availableMemory, getAvailableVram = availableVram) {
  const canonical = modelName(requested);
  if (config.allowedModels && !config.allowedModels.has(canonical)) {
    throw new HttpError(403, 'Model is not allowed');
  }
  const models = await listModels(config, '/api/tags', signal);
  const model = models.find(entry => modelName(entry.name) === canonical);
  if (!model || model.remote_model || model.remote_host) {
    throw new HttpError(404, 'Local model is not installed');
  }
  if (!Number.isSafeInteger(model.size) || model.size <= 0 || model.size > config.maxModelBytes) {
    throw new HttpError(422, 'Model exceeds the local model memory budget');
  }
  const residents = await listModels(config, '/api/ps', signal);
  if (residents.some(entry => modelName(entry.name) !== canonical
    || (entry.digest && model.digest && entry.digest !== model.digest))) {
    throw new HttpError(409, 'Another model is resident in Ollama; retry after it is released');
  }
  if (await getAvailableMemory() < config.minAvailableRamBytes) {
    throw new HttpError(503, 'Insufficient available system RAM');
  }
  if (residents.length === 0) {
    const freeVram = await getAvailableVram();
    if (freeVram !== null && model.size + config.vramReserveBytes > freeVram) {
      throw new HttpError(503, 'Insufficient available GPU memory for model load');
    }
  }
  return model.name;
}

module.exports = { HttpError, readNdjson, metrics, modelName, admitModel, checkedFetch };
