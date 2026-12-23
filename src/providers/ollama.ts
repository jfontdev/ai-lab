import { canonicalTag, type ModelEntry } from '../domain/modelCatalog.js';
import type { BackendConfig } from '../config/backend.js';
import { readFile, readdir } from 'node:fs/promises';
import { freemem } from 'node:os';
import { isRecord } from '../domain/record.js';
import { HttpError } from '../errors/httpError.js';

// Bound the decoded NDJSON record buffer even if the upstream never sends a newline.
const MAX_RECORD_LENGTH = 2 * 1024 * 1024;

/**
 * Parses one complete NDJSON line; empty lines are skipped.
 * @param line Decoded line without its newline delimiter.
 * @returns Parsed record, if present.
 * @throws For oversized or malformed upstream records.
 */
const parseRecord = (line: string): Record<string, unknown> | null => {
  if (line.length > MAX_RECORD_LENGTH) {
    throw new HttpError(502, 'Ollama NDJSON record is too large');
  }

  // Empty NDJSON lines are valid separators.
  if (!line.trim()) {
    return null;
  }

  let record: unknown;

  try {
    record = JSON.parse(line);
  } catch {
    throw new HttpError(502, 'Invalid NDJSON from Ollama');
  }

  // Only JSON objects can be interpreted as Ollama records.
  if (!isRecord(record)) {
    throw new HttpError(502, 'Invalid Ollama stream record');
  }

  return record;
};

/**
 * Yields complete NDJSON records across arbitrary HTTP and UTF-8 boundaries.
 * Cancels and releases the reader when iteration stops, including early exit.
 * @param body Ollama response body.
 * @yields Parsed JSON object.
 * @returns Record iterator.
 * @throws If decoding or record validation fails.
 */
async function* readNdjson(body: ReadableStream<Uint8Array>): AsyncGenerator<Record<string, unknown>, void, unknown> {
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

        if (record) {
          yield record;
        }
      }

      if (buffer.length > MAX_RECORD_LENGTH) {
        throw new HttpError(502, 'Ollama NDJSON record is too large');
      }

      // The final valid JSON record may lack a newline delimiter.
      if (done) {
        const record = parseRecord(buffer);

        if (record) {
          yield record;
        }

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
 * Expands an unversioned model name to its canonical latest tag.
 * @param name Installed or requested model name.
 * @returns Versioned model tag.
 */
const modelName = canonicalTag;

/** Reads a system error code when the thrown value supplies one. */
const errorCode = (error: unknown): string | undefined =>
  isRecord(error) && typeof error.code === 'string' ? error.code : undefined;

/**
 * Reads the host's available general memory, with an OS fallback.
 * @returns Available memory in bytes.
 */
const availableMemory = async (): Promise<number> => {
  try {
    const meminfo = await readFile('/proc/meminfo', 'utf8');

    // MemAvailable includes memory that Linux estimates can be reclaimed.
    const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB$/m);

    if (match) {
      return Number(match[1]) * 1024;
    }
  } catch (error) {
    // Only fall back when procfs is unavailable; other read failures should propagate.
    if (errorCode(error) !== 'ENOENT') {
      throw error;
    }
  }

  return freemem();
};

/**
 * Reads the free VRAM of the largest available individual DRM device.
 * @returns Estimated GPU memory in bytes, or null if counters are unavailable.
 */
const availableVram = async (): Promise<number | null> => {
  let cards: string[];

  try {
    cards = await readdir('/sys/class/drm');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') {
      return null;
    }

    throw error;
  }

  // Inspect each physical DRM device separately.
  const available: number[] = [];

  for (const card of cards.filter(name => /^card\d+$/.test(name))) {
    const device = `/sys/class/drm/${card}/device`;

    try {
      // Read both counters together to minimize skew in the free-memory estimate.
      const [total, used] = await Promise.all([
        readFile(`${device}/mem_info_vram_total`, 'utf8').then(Number),
        readFile(`${device}/mem_info_vram_used`, 'utf8').then(Number),
      ]);

      if (Number.isSafeInteger(total) && Number.isSafeInteger(used) && total >= used && used >= 0) {
        available.push(total - used);
      }
    } catch (error) {
      // Some DRM devices do not expose these counters to the gateway user.
      if (!['ENOENT', 'ENOTDIR', 'EACCES'].includes(errorCode(error) ?? '')) {
        throw error;
      }
    }
  }

  // The GEEKOM has one AMD GPU. With multiple counters the available memory
  // of the largest individual device is the estimate, without assuming pooling.
  return available.length ? Math.max(...available) : null;
};

/**
 * Sends an abortable request to the configured Ollama origin and checks its status.
 * @param config Application configuration.
 * @param path Ollama API endpoint.
 * @param signal Shared request cancellation signal.
 * @param options Request method, headers and body.
 * @returns Successful upstream response.
 * @throws For a non-successful HTTP status.
 */
const checkedFetch = async (
  config: BackendConfig,
  path: string,
  signal: AbortSignal,
  options: RequestInit = {},
): Promise<Response> => {
  // Reject redirects to keep all provider requests on the configured origin.
  const response = await fetch(new URL(path, config.ollamaUrl), {
    ...options,
    signal,
    redirect: 'error',
  });

  if (!response.ok) {
    // Release the upstream body before reporting an error to the caller.
    await response.body?.cancel().catch(() => {});

    throw new HttpError(502, `Ollama returned HTTP ${response.status}`);
  }

  return response;
};

type AdmissionIdentity = Pick<ModelEntry, 'provider' | 'enabled' | 'compatible' | 'digest' | 'weightBytes' | 'quantization' | 'estimatedRamBytes' | 'peakVramBytes'>;

export interface OllamaModel {
  /** Model tag. */
  name: string;
  modified_at?: unknown;
  details?: unknown;
  /** Content digest. */
  digest?: unknown;
  /** Size reported by Ollama in bytes. */
  size?: unknown;
  /** Remote model name, when applicable. */
  remote_model?: unknown;
  /** Remote provider, when applicable. */
  remote_host?: unknown;
}

/** Validates the required model tag. Admission checks the remaining raw fields. */
const isModel = (value: unknown): value is OllamaModel =>
  isRecord(value) && typeof value.name === 'string';

/**
 * Retrieves and validates the installed or resident model inventory.
 * @param config Application configuration.
 * @param path Inventory endpoint (`/api/tags` or `/api/ps`).
 * @param signal Shared request cancellation signal.
 * @returns Model entries returned by Ollama.
 * @throws If the inventory response is malformed or fails.
 */
const listModels = async (config: BackendConfig, path: string, signal: AbortSignal): Promise<OllamaModel[]> => {
  const response = await checkedFetch(config, path, signal);

  // Parse as unknown until the provider response passes the expected shape.
  let data: unknown;

  try {
    data = await response.json();
  } catch {
    // Preserve a cancellation or timeout instead of reporting malformed JSON.
    signal.throwIfAborted();

    throw new HttpError(502, 'Invalid model inventory from Ollama');
  }

  if (!isRecord(data) || !Array.isArray(data.models) || !data.models.every(isModel)) {
    throw new HttpError(502, 'Invalid model inventory from Ollama');
  }

  return data.models;
};

/** Read the running Ollama version for compatibility checks against pinned evidence. */
const runtimeVersion = async (config: BackendConfig, signal: AbortSignal): Promise<string> => {
  const response = await checkedFetch(config, '/api/version', signal);

  // Parse as unknown until the provider response passes the expected shape.
  let data: unknown;

  try {
    data = await response.json();
  } catch {
    // Preserve a cancellation or timeout instead of reporting malformed JSON.
    signal.throwIfAborted();

    throw new HttpError(502, 'Invalid Ollama runtime version');
  }

  if (!isRecord(data) || typeof data.version !== 'string' || !data.version) {
    throw new HttpError(502, 'Invalid Ollama runtime version');
  }

  return data.version;
};

/** Check installed model metadata against the static policy and optional catalogue entry. */
const checkInstalledModel = (
  config: BackendConfig,
  requested: string,
  models: OllamaModel[],
  entry?: AdmissionIdentity,
): OllamaModel & { size: number } => {
  const canonical = modelName(requested);

  // The allowlist applies to the actual provider tag, including alias candidates.
  if (config.allowedModels && !config.allowedModels.has(canonical)) {
    throw new HttpError(403, 'Model is not allowed');
  }

  // Remote models are excluded even when their names are present in the inventory.
  const model = models.find(element => modelName(element.name) === canonical);

  if (!model || model.remote_model || model.remote_host) {
    throw new HttpError(404, 'Local model is not installed');
  }

  // Reject unknown, invalid or oversized installed weights before loading.
  if (
    typeof model.size !== 'number' ||
    !Number.isSafeInteger(model.size) ||
    model.size <= 0 ||
    model.size > config.maxModelBytes
  ) {
    throw new HttpError(422, 'Model exceeds the local model memory budget');
  }

  // A registered artifact must still match the exact identity used in validation.
  if (entry && (
    entry.provider !== 'ollama' ||
    !entry.enabled ||
    !entry.compatible ||
    model.digest !== entry.digest ||
    model.size !== entry.weightBytes ||
    !isRecord(model.details) ||
    model.details.quantization_level !== entry.quantization
  )) {
    throw new HttpError(422, 'Installed model does not match the validated catalogue');
  }

  return { ...model, size: model.size };
};

interface ModelInventory {
  models?: OllamaModel[];
  residents?: OllamaModel[];
}

/** Check residency and current memory headroom before generation. */
const admitModel = async (
  config: BackendConfig,
  requested: string,
  signal: AbortSignal,
  getAvailableMemory = availableMemory,
  getAvailableVram = availableVram,
  inventory: ModelInventory = {},
  entry?: AdmissionIdentity,
  additionalMemory = { ram: 0, vram: 0 },
): Promise<string> => {
  const canonical = modelName(requested);

  // Refuse a forbidden request without querying the provider.
  if (config.allowedModels && !config.allowedModels.has(canonical)) {
    throw new HttpError(403, 'Model is not allowed');
  }

  // Alias routing can supply its inventory snapshot so each candidate sees the same state.
  const models = inventory.models ?? await listModels(config, '/api/tags', signal);
  const model = checkInstalledModel(config, requested, models, entry);

  // Do not evict another resident model or reuse a runner with different weights.
  const residents = inventory.residents ?? await listModels(config, '/api/ps', signal);

  const conflictingResident = residents.some(resident =>
    modelName(resident.name) !== canonical ||
    (resident.digest && model.digest && resident.digest !== model.digest) ||
    (entry && resident.digest !== entry.digest),
  );

  if (conflictingResident) {
    throw new HttpError(409, 'Another model is resident in Ollama; retry after it is released');
  }

  // Cold loads need the observed RAM working-set allowance in addition to the system reserve.
  const requiredRam = config.minAvailableRamBytes
    + (residents.length === 0 ? entry?.estimatedRamBytes ?? 0 : 0)
    + additionalMemory.ram;

  if (await getAvailableMemory() < requiredRam) {
    throw new HttpError(503, 'Insufficient available system RAM');
  }

  // The same resident model already occupies VRAM; estimate headroom on cold loads.
  if (residents.length === 0 || additionalMemory.vram > 0) {
    const freeVram = await getAvailableVram();
    // A resident model already occupies weight buffers, but vision still needs additional workspace.
    const weights = residents.length === 0 ? Math.max(model.size, entry?.peakVramBytes ?? 0) : 0;
    const requiredVram = weights + config.vramReserveBytes + additionalMemory.vram;

    // A validated model requires readable GPU counters before a cold load.
    if ((freeVram === null && entry) || (freeVram !== null && requiredVram > freeVram)) {
      throw new HttpError(503, 'Insufficient available GPU memory for model load');
    }
  }

  return model.name;
};

export { readNdjson, modelName, admitModel, checkedFetch, listModels, checkInstalledModel, runtimeVersion, availableMemory, availableVram };
