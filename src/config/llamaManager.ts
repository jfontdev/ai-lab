import { readFileSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { isRecord } from '../domain/record.js';

export interface ManagedModel {
  name: string;
  path: string;
  digest: string;
  size: number;
  quantization: string;
  peakVramBytes: number;
  estimatedRamBytes: number;
}

export interface LlamaManagerConfig {
  binary: string;
  runtimeVersion: string;
  device: 'Vulkan0' | 'ROCm0';
  context: number;
  port: number;
  runnerPort: number;
  startupTimeoutMs: number;
  models: ManagedModel[];
  token: string;
}

/** Require positive safe integers for byte counts and other discrete resource limits. */
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Reject relative artifact paths whose meaning would depend on the service working directory. */
const absolutePath = (value: unknown): value is string =>
  typeof value === 'string' && isAbsolute(value);

/** Check the configured weight path, digest format and memory estimates before opening any artifact. */
const isManagedModel = (value: unknown): value is ManagedModel => {
  if (!isRecord(value)) {
    return false;
  }

  return typeof value.name === 'string' && !!value.name && !/\s/.test(value.name)
    && absolutePath(value.path)
    && typeof value.digest === 'string' && /^[a-f0-9]{64}$/.test(value.digest)
    && typeof value.quantization === 'string' && !!value.quantization
    && positive(value.size) && positive(value.peakVramBytes) && positive(value.estimatedRamBytes);
};

/** The manager accepts binaries and weight paths exclusively from administrator configuration. */
const loadLlamaManagerConfig = (env: NodeJS.ProcessEnv = process.env): LlamaManagerConfig => {
  if (!env.LLAMA_MANAGER_CONFIG_FILE || !env.LLAMA_MANAGER_TOKEN_FILE) {
    throw new Error('Both llama manager credential files are required');
  }

  const value: unknown = JSON.parse(readFileSync(env.LLAMA_MANAGER_CONFIG_FILE, 'utf8'));
  const token = readFileSync(env.LLAMA_MANAGER_TOKEN_FILE, 'utf8').trim();

  // Resolve only administrator-selected binaries and benchmarked GPU devices.
  if (!isRecord(value) || !absolutePath(value.binary)
      || typeof value.runtimeVersion !== 'string' || !/^[a-f0-9]{9,40}$/.test(value.runtimeVersion)
      || (value.device !== 'Vulkan0' && value.device !== 'ROCm0')) {
    throw new Error('Invalid llama manager configuration');
  }

  // Keep the management listener distinct from the private runner listener.
  if (!positive(value.context) || !positive(value.port) || !positive(value.runnerPort)
      || value.port < 1024 || value.port > 65535 || value.runnerPort < 1024 || value.runnerPort > 65535
      || value.port === value.runnerPort || !positive(value.startupTimeoutMs)
      || value.startupTimeoutMs > 2 ** 31 - 1 - 240_000) {
    throw new Error('Invalid llama manager configuration');
  }

  // Validate artifact metadata and reject ambiguous model names.
  if (!Array.isArray(value.models) || !value.models.length || !value.models.every(isManagedModel)
      || new Set(value.models.map(model => model.name)).size !== value.models.length
      || !/^[A-Za-z0-9._~-]{32,256}$/.test(token)) {
    throw new Error('Invalid llama manager configuration');
  }

  return {
    binary: value.binary,
    runtimeVersion: value.runtimeVersion,
    device: value.device,
    context: value.context,
    port: value.port,
    runnerPort: value.runnerPort,
    startupTimeoutMs: value.startupTimeoutMs,
    models: value.models,
    token,
  };
};

export { loadLlamaManagerConfig };
