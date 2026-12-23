import { isRecord } from './record.js';

export const profiles = ['fast', 'balanced', 'quality', 'auto'] as const;
export type RoutingProfile = typeof profiles[number];

// Reserve aliases even when retrieval is disabled, so enabling it cannot shadow a model.
export const ragAliases: ReadonlyMap<string, RoutingProfile> = new Map([
  ...profiles.map(profile => [`rag-${profile}`, profile] as const),
  ['rag', 'auto'] as const,
]);

/** Keep real model identifiers distinct from routing aliases even when retrieval is disabled. */
export const isReservedModel = (id: string) => isProfile(id) || ragAliases.has(id);

export type Capability = 'text' | 'vision' | 'tools' | 'reasoning' | 'embeddings' | 'audio' | 'structured';

export interface ModelEntry {
  id: string;
  provider: string;
  runtimeVersion: string;
  device?: 'Vulkan0' | 'ROCm0';
  tag: string;
  digest: string;
  quantization: string;
  capabilities: Capability[];
  structuredRequiresThinking?: boolean;
  validatedContext: number;
  weightBytes: number;
  peakVramBytes: number;
  minRamAvailableBytes: number;
  estimatedRamBytes: number;
  benchmark: {
    source: string;
    generationTps: number;
    warmTtftSeconds: number;
    coldTtftSeconds: number;
    qualityPassed: number;
    qualityTotal: number;
  };
  enabled: boolean;
  compatible: boolean;
}

export interface ModelCatalog {
  models: ModelEntry[];
  profiles: Record<RoutingProfile, string[]>;
}

const capabilities: readonly string[] = ['text', 'vision', 'tools', 'reasoning', 'embeddings', 'audio', 'structured'];

/** Accept only whole, exactly representable counts greater than zero. */
const positiveInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** Allow fractional benchmark measurements while rejecting zero, infinity and NaN. */
const positiveNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0;

/** Narrow an unknown catalog field to a string containing non-whitespace characters. */
const nonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0;

/** Validate the measurements used for latency estimates and quality tie-breaking. */
const isBenchmark = (value: unknown): value is ModelEntry['benchmark'] => {
  if (!isRecord(value) || !nonEmptyString(value.source)) {
    return false;
  }

  // Speeds and timings must be usable in the latency calculation.
  if (
    !positiveNumber(value.generationTps) ||
    !positiveNumber(value.warmTtftSeconds) ||
    !positiveNumber(value.coldTtftSeconds)
  ) {
    return false;
  }

  // Quality is recorded as passed cases out of a non-empty evaluation corpus.
  return positiveInteger(value.qualityTotal)
    && typeof value.qualityPassed === 'number'
    && Number.isSafeInteger(value.qualityPassed)
    && value.qualityPassed >= 0
    && value.qualityPassed <= value.qualityTotal;
};

/** Validate the identity, capabilities and measured limits of a catalogue entry. */
const isEntry = (value: unknown): value is ModelEntry => {
  if (!isRecord(value) || !nonEmptyString(value.id) || !nonEmptyString(value.tag)) {
    return false;
  }

  // Reserve profile names and require identifiers that can be used in model requests.
  if (/\s/.test(value.id) || /\s/.test(value.tag) || isReservedModel(value.id)) {
    return false;
  }

  // Pin the artifact and runtime to the evidence used to validate the model.
  if (
    !nonEmptyString(value.provider) ||
    !nonEmptyString(value.runtimeVersion) ||
    typeof value.digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(value.digest) ||
    !nonEmptyString(value.quantization)
  ) {
    return false;
  }

  // llama.cpp benchmark evidence identifies a specific GPU backend.
  if ((value.provider === 'llama.cpp' || value.device !== undefined)
      && value.device !== 'Vulkan0' && value.device !== 'ROCm0') {
    return false;
  }

  if (
    !Array.isArray(value.capabilities) ||
    !value.capabilities.length ||
    !value.capabilities.every(capability => typeof capability === 'string' && capabilities.includes(capability))
  ) {
    return false;
  }

  if (value.structuredRequiresThinking !== undefined && typeof value.structuredRequiresThinking !== 'boolean') {
    return false;
  }

  // A compatibility rule that enables thinking requires both declared capabilities.
  if (value.structuredRequiresThinking === true
      && (!value.capabilities.includes('structured') || !value.capabilities.includes('reasoning'))) {
    return false;
  }

  // Admission uses these measured memory and context values as conservative limits.
  if (
    !positiveInteger(value.validatedContext) ||
    !positiveInteger(value.weightBytes) ||
    !positiveInteger(value.peakVramBytes) ||
    !positiveInteger(value.minRamAvailableBytes) ||
    !positiveInteger(value.estimatedRamBytes)
  ) {
    return false;
  }

  return isBenchmark(value.benchmark)
    && typeof value.enabled === 'boolean'
    && typeof value.compatible === 'boolean';
};

/** Expand a missing tag without mistaking a registry port for a model version. */
const canonicalTag = (tag: string): string => {
  const name = tag.slice(tag.lastIndexOf('/') + 1);

  return name.includes(':') ? tag : `${tag}:latest`;
};

/** Recognize a routing profile directly, without expanding RAG aliases or provider tags. */
const isProfile = (value: string): value is RoutingProfile => profiles.some(profile => profile === value);

/**
 * Check catalog integrity at startup before serving discovery or routing requests.
 *
 * @param value Parsed configuration or the built-in catalog.
 * @returns Validated model records and ordered profile candidates.
 * @throws If an identifier is ambiguous or reserved, a record is invalid, or a profile references an unknown model.
 */
const parseCatalog = (value: unknown): ModelCatalog => {
  if (!isRecord(value) || !Array.isArray(value.models) || !value.models.every(isEntry)
      || !isRecord(value.profiles)) {
    throw new Error('Invalid model catalogue');
  }

  const models = value.models;
  const ids = new Set(models.map(model => model.id));
  const tags = new Set(models.map(model => canonicalTag(model.tag)));

  // IDs and canonical tags must resolve unambiguously, including against profile names.
  const conflictingNames = models.some(model =>
    isReservedModel(model.tag) ||
    models.some(other => other !== model && canonicalTag(other.tag) === canonicalTag(model.id)),
  );

  if (ids.size !== models.length || tags.size !== models.length || conflictingNames) {
    throw new Error('Duplicate model catalogue entry');
  }

  const routes: ModelCatalog['profiles'] = { fast: [], balanced: [], quality: [], auto: [] };

  // Each profile is an ordered list of unique declared model IDs.
  for (const profile of profiles) {
    const candidates: unknown = value.profiles[profile];

    if (
      !Array.isArray(candidates) ||
      !candidates.every(candidate => typeof candidate === 'string' && ids.has(candidate)) ||
      new Set(candidates).size !== candidates.length
    ) {
      throw new Error(`Invalid model profile: ${profile}`);
    }

    routes[profile] = candidates;
  }

  return { models, profiles: routes };
};

export { parseCatalog, isProfile, canonicalTag };
