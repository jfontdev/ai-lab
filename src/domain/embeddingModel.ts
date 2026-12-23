import { isRecord } from './record.js';
import { canonicalTag, isReservedModel } from './modelCatalog.js';

export interface EmbeddingModel {
  id: string;
  provider: 'ollama';
  runtimeVersion: string;
  tag: string;
  digest: string;
  quantization: string;
  license: string;
  dimension: number;
  validatedContext: number;
  weightBytes: number;
  peakVramBytes: number;
  estimatedRamBytes: number;
  documentPrefix: string;
  queryPrefix: string;
  benchmark: { source: string; recallAt1: number; recallAt5: number; medianLatencyMs: number };
  enabled: boolean;
  compatible: boolean;
}

/** Reject fractional, zero or unsafe counts in the embedding model configuration. */
const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Require a nonblank string without changing the original catalog value. */
const text = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** Validate a catalog record, including vector dimensions, benchmark data and reserved names. */
const isEmbeddingModel = (value: unknown): value is EmbeddingModel => {
  if (!isRecord(value) || !text(value.id) || !text(value.tag)
      || /\s/.test(value.id) || /\s/.test(value.tag) || isReservedModel(value.id) || isReservedModel(value.tag)
      || canonicalTag(value.tag) !== value.tag) {
    return false;
  }

  // Pin the vector space to its exact runtime and artifact.
  if (value.provider !== 'ollama' || !text(value.runtimeVersion)
      || typeof value.digest !== 'string' || !/^[a-f0-9]{64}$/.test(value.digest)
      || !text(value.quantization) || !text(value.license)) {
    return false;
  }

  if (!positive(value.dimension) || value.dimension > 4096
      || !positive(value.validatedContext) || !positive(value.weightBytes)
      || !positive(value.peakVramBytes) || !positive(value.estimatedRamBytes)
      || typeof value.documentPrefix !== 'string' || typeof value.queryPrefix !== 'string') {
    return false;
  }

  const benchmark = value.benchmark;

  return isRecord(benchmark) && text(benchmark.source)
    && typeof benchmark.recallAt1 === 'number' && benchmark.recallAt1 >= 0 && benchmark.recallAt1 <= 1
    && typeof benchmark.recallAt5 === 'number' && benchmark.recallAt5 >= benchmark.recallAt1 && benchmark.recallAt5 <= 1
    && typeof benchmark.medianLatencyMs === 'number' && Number.isFinite(benchmark.medianLatencyMs) && benchmark.medianLatencyMs > 0
    && typeof value.enabled === 'boolean' && typeof value.compatible === 'boolean';
};

/** Keep retrieval evidence distinct from generation benchmarks. */
const parseEmbeddingCatalog = (value: unknown): EmbeddingModel[] => {
  if (!Array.isArray(value) || !value.every(isEmbeddingModel)) {
    throw new Error('Invalid embedding catalogue');
  }

  const ids = new Set(value.map(entry => entry.id));
  const tags = new Set(value.map(entry => canonicalTag(entry.tag)));

  if (ids.size !== value.length || tags.size !== value.length
      || value.some(entry => value.some(other => other !== entry && canonicalTag(other.tag) === canonicalTag(entry.id)))) {
    throw new Error('Duplicate embedding catalogue entry');
  }

  return value;
};

export { parseEmbeddingCatalog };
