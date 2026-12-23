import { validAlias } from '../domain/vectorSpace.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { llamaReference } from './llamaCatalog.js';
import { defaultEmbeddingCatalog } from './embeddingCatalog.js';
import { parseEmbeddingCatalog, type EmbeddingModel } from '../domain/embeddingModel.js';
import { defaultCatalog, gemmaContext } from './modelCatalog.js';
import { parseCatalog, type ModelCatalog } from '../domain/modelCatalog.js';
import { modelName } from '../providers/ollama.js';

const GiB = 1024 ** 3;

export interface BackendConfig {
  /** Optional authenticated loopback management service. */
  llamaManager: { url: URL; token: string } | null;
  /** Validated model catalogue and routing policies. */
  catalog: ModelCatalog;
  embeddingModels: EmbeddingModel[];
  rag: { alias: string; url: string; tokenFile?: string; model: string; threshold: number } | null;
  /** HTTP listening address. */
  host: string;
  /** HTTP listening port. */
  port: number;
  /** SHA-256 digest of the configured bearer token. */
  apiKeyDigest: Buffer | null;
  /** TLS credentials for direct HTTPS. */
  tls: { cert: Buffer; key: Buffer } | null;
  /** Ollama API origin. */
  ollamaUrl: URL;
  /** Default local model tag. */
  defaultModel: string;
  /** Optional set of canonical permitted tags. */
  allowedModels: Set<string> | null;
  /** Maximum installed model size in bytes. */
  maxModelBytes: number;
  /** Minimum available general memory in bytes. */
  minAvailableRamBytes: number;
  /** GPU memory reserved for buffers and context, in bytes. */
  vramReserveBytes: number;
  /** Requested context capacity in tokens. */
  context: number;
  /** Ollama model residency duration. */
  keepAlive: string;
  /** Maximum prompt size in UTF-8 bytes. */
  promptBytes: number;
  /** Request deadline in milliseconds, including queue time. */
  timeoutMs: number;
  /** Maximum number of waiting chat requests. */
  queueLimit: number;
}

/**
 * Validates an integer environment setting within an inclusive range.
 * @param env Environment variables.
 * @param name Setting name.
 * @param fallback Default when the variable is absent.
 * @param min Minimum accepted value.
 * @param max Maximum accepted value.
 * @returns Validated setting.
 * @throws If the setting is invalid.
 */
const integerSetting = (
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number => {
  // Parse explicit environment values, falling back only when the setting is absent.
  const value = env[name] === undefined ? fallback : Number(env[name]);

  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}`);
  }

  return value;
};

/**
 * Reads a credential file without including its contents in startup errors.
 * @param path Credential file path.
 * @param setting Name of the configuration setting.
 * @returns Credential contents.
 */
const readCredential = (path: string, setting: string): Buffer => {
  try {
    return readFileSync(path);
  } catch {
    throw new Error(`Unable to read ${setting}`);
  }
};

/**
 * Hashes a bearer token before comparison so both buffers have a fixed length.
 * @param token Bearer token.
 * @returns SHA-256 digest.
 */
const tokenDigest = (token: string): Buffer => createHash('sha256').update(token, 'utf8').digest();

/**
 * Loads the optional token and TLS credentials and enforces safe listener settings.
 * @param env Environment variables.
 * @param host Configured listener address.
 * @returns Security settings.
 */
const securitySettings = (env: NodeJS.ProcessEnv, host: string): Pick<BackendConfig, 'apiKeyDigest' | 'tls'> => {
  let apiKeyDigest: BackendConfig['apiKeyDigest'] = null;
  let tls: BackendConfig['tls'] = null;

  // Keep the token itself out of configuration after hashing it.
  if (env.BACKEND_API_KEY_FILE !== undefined) {
    const token = readCredential(env.BACKEND_API_KEY_FILE, 'BACKEND_API_KEY_FILE').toString('utf8').trim();

    if (!/^[A-Za-z0-9._~-]{32,256}$/.test(token)) {
      throw new Error('Invalid backend API key');
    }

    apiKeyDigest = tokenDigest(token);
  }

  // Both TLS credential files must be present to construct a secure listener.
  if (env.BACKEND_TLS_CERT_FILE !== undefined || env.BACKEND_TLS_KEY_FILE !== undefined) {
    if (!env.BACKEND_TLS_CERT_FILE || !env.BACKEND_TLS_KEY_FILE) {
      throw new Error('Both backend TLS credential files are required');
    }

    tls = {
      cert: readCredential(env.BACKEND_TLS_CERT_FILE, 'BACKEND_TLS_CERT_FILE'),
      key: readCredential(env.BACKEND_TLS_KEY_FILE, 'BACKEND_TLS_KEY_FILE'),
    };
  }

  // External interfaces require both authentication and encrypted transport.
  if (!['127.0.0.1', '::1'].includes(host) && (!apiKeyDigest || !tls)) {
    throw new Error('External backend listeners require an API key and TLS');
  }

  return { apiKeyDigest, tls };
};

/** Require both a loopback manager address and its dedicated credential. */
const llamaSettings = (env: NodeJS.ProcessEnv): BackendConfig['llamaManager'] => {
  if (!env.LLAMA_MANAGER_URL && !env.LLAMA_MANAGER_TOKEN_FILE) {
    return null;
  }

  if (!env.LLAMA_MANAGER_URL || !env.LLAMA_MANAGER_TOKEN_FILE) {
    throw new Error('Both llama manager settings are required');
  }

  const url = new URL(env.LLAMA_MANAGER_URL);
  const token = readCredential(env.LLAMA_MANAGER_TOKEN_FILE, 'LLAMA_MANAGER_TOKEN_FILE').toString('utf8').trim();

  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.username || url.password
      || !/^[A-Za-z0-9._~-]{32,256}$/.test(token)) {
    throw new Error('Invalid llama manager configuration');
  }

  return { url, token };
};

/**
 * Loads runtime settings, including the memory budget measured on the GEEKOM.
 * @param env Environment variables.
 * @returns Validated application configuration.
 * @throws If an origin or numeric setting is invalid.
 */
const loadConfig = (env: NodeJS.ProcessEnv = process.env): BackendConfig => {
  // Accept only HTTP(S) origins without inline credentials.
  const ollamaUrl = new URL(env.OLLAMA_URL || 'http://127.0.0.1:11434');

  if (!['http:', 'https:'].includes(ollamaUrl.protocol) || ollamaUrl.username || ollamaUrl.password) {
    throw new Error('Invalid OLLAMA_URL');
  }

  // Normalize allowlisted tags once at startup.
  const allowed = env.OLLAMA_ALLOWED_MODELS
    ?.split(',')
    .map(name => name.trim())
    .filter(Boolean);

  const host = env.HOST || '127.0.0.1';

  // The optional manager enables explicit selection of its benchmarked text artifact.
  const llamaManager = llamaSettings(env);
  const reference = llamaManager
    ? { ...defaultCatalog, models: [...defaultCatalog.models, llamaReference] }
    : defaultCatalog;

  // Validate a replacement catalogue before exposing any gateway endpoints.
  const catalog = parseCatalog(env.MODEL_CATALOG_JSON === undefined
    ? reference
    : JSON.parse(env.MODEL_CATALOG_JSON));

  const embeddingModels = parseEmbeddingCatalog(env.EMBEDDING_CATALOG_JSON === undefined
    ? defaultEmbeddingCatalog
    : JSON.parse(env.EMBEDDING_CATALOG_JSON));

  // Keep the public model names unambiguous between inference tasks.
  if (embeddingModels.some(embedding => catalog.models.some(model =>
    [modelName(model.id), modelName(model.tag)].some(name =>
      name === modelName(embedding.id) || name === modelName(embedding.tag))))) {
    throw new Error('Embedding catalogue conflicts with generation catalogue');
  }

  const alias = env.RAG_COLLECTION_ALIAS;
  const ragUrl = new URL(alias ? env.QDRANT_URL ?? 'http://127.0.0.1:6333' : 'http://127.0.0.1:6333');
  const threshold = Number(env.RAG_SCORE_THRESHOLD ?? '0.35');
  const ragModel = env.RAG_EMBEDDING_MODEL ?? 'embeddinggemma:300m';

  if (alias && (!validAlias(alias)
      || ragUrl.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(ragUrl.hostname)
      || ragUrl.username || ragUrl.password || ragUrl.search || ragUrl.hash
      || !Number.isFinite(threshold) || threshold < 0 || threshold > 1
      || !embeddingModels.some(model => model.id === ragModel && model.enabled && model.compatible))) {
    throw new Error('Invalid RAG configuration');
  }

  return {
    rag: alias ? { alias, url: ragUrl.href, tokenFile: env.QDRANT_API_KEY_FILE, model: ragModel, threshold } : null,
    host,
    catalog,
    embeddingModels,
    llamaManager,
    ...securitySettings(env, host),
    port: integerSetting(env, 'PORT', 3000, 1, 65535),

    // Provider identity and model access policy.
    ollamaUrl,
    defaultModel: env.OLLAMA_MODEL || 'gemma4:e4b',
    allowedModels: allowed?.length ? new Set(allowed.map(modelName)) : null,

    // Memory reserves and context limits are based on the GEEKOM's shared RAM/VRAM.
    maxModelBytes: integerSetting(env, 'OLLAMA_MAX_MODEL_BYTES', 20 * GiB, 1),
    minAvailableRamBytes: integerSetting(env, 'OLLAMA_MIN_AVAILABLE_RAM_BYTES', 2 * GiB, 0),
    vramReserveBytes: integerSetting(env, 'OLLAMA_VRAM_RESERVE_BYTES', 2 * GiB, 0),
    context: integerSetting(env, 'OLLAMA_NUM_CTX', gemmaContext, 1),
    keepAlive: env.OLLAMA_KEEP_ALIVE ?? '30s',

    // Bound input, request duration and waiting work at the gateway boundary.
    promptBytes: integerSetting(env, 'CHAT_MAX_PROMPT_BYTES', 64 * 1024, 1),
    timeoutMs: integerSetting(env, 'CHAT_TIMEOUT_MS', 240_000, 1, 2 ** 31 - 1),
    queueLimit: integerSetting(env, 'CHAT_QUEUE_LIMIT', 1, 0),
  };
};

export { loadConfig, tokenDigest };
