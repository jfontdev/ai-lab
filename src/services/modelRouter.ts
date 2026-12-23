import { logEvent } from '../observability/events.js';
import type { BackendConfig } from '../config/backend.js';
import type { ChatInput } from '../domain/chat.js';
import type { ChatCompletionInput } from '../domain/openaiChat.js';
import { isProfile, type ModelEntry, type RoutingProfile } from '../domain/modelCatalog.js';
import { requestedCapabilities, estimateInput, capabilityMemory } from '../domain/capabilities.js';
import { HttpError } from '../errors/httpError.js';
import {
  admitModel,
  checkInstalledModel,
  listModels,
  modelName,
  runtimeVersion,
  type OllamaModel,
} from '../providers/ollama.js';
import type { AppOptions } from './chat.js';

type InferenceInput = ChatInput | ChatCompletionInput;

/** Resolve IDs and installed tags to their pinned catalogue entry. */
const findEntryByTag = (config: BackendConfig, tag: string): ModelEntry | undefined =>
  config.catalog.models.find(entry => modelName(entry.tag) === modelName(tag));

/** Prefer an exact public ID, falling back to the provider's canonical tag. */
const findEntry = (config: BackendConfig, requested: string): ModelEntry | undefined =>
  config.catalog.models.find(entry => entry.id === requested) ?? findEntryByTag(config, requested);

/** Resolve only candidates explicitly authorized by the configured profile. */
const profileEntries = (config: BackendConfig, profile: RoutingProfile): ModelEntry[] =>
  config.catalog.profiles[profile].flatMap(id => {
    const entry = config.catalog.models.find(model => model.id === id);

    return entry ? [entry] : [];
  });

/** Check validated capabilities and context capacity before contacting the runtime. */
const checkCapabilities = (config: BackendConfig, entry: ModelEntry, chat?: InferenceInput, provider = 'ollama'): void => {
  // Only validated entries supported by the current text provider can be routed.
  if (!entry.enabled || !entry.compatible || entry.provider !== provider || !entry.capabilities.includes('text')) {
    throw new HttpError(422, 'Model does not support text inference in this gateway');
  }

  // Check both the registered model and the currently supported provider contract.
  if (chat) {
    for (const capability of requestedCapabilities(chat)) {
      if (!entry.capabilities.includes(capability) || (provider === 'llama.cpp' && capability !== 'text')) {
        throw new HttpError(422, `Model does not support ${capability}`);
      }
    }
  }

  // The pinned Ollama/Gemma combination ignores structured format constraints with thinking disabled.
  if (chat && 'messages' in chat && chat.responseFormat && chat.think === false
      && entry.structuredRequiresThinking) {
    throw new HttpError(422, 'Structured JSON requires thinking enabled for this validated runtime');
  }

  // The llama.cpp manager pins its own context independently of OLLAMA_NUM_CTX.
  const context = provider === 'llama.cpp' ? entry.validatedContext : config.context;

  if (context > entry.validatedContext) {
    throw new HttpError(422, 'Configured context exceeds validated model context');
  }

  // Model discovery checks static eligibility without a particular conversation.
  if (!chat) {
    return;
  }

  // UTF-8 bytes conservatively estimate input tokens without a model-specific tokenizer.
  // Reserve extra template tokens and the requested output budget (or an initial 256 tokens).
  const input = estimateInput(chat);
  const output = 'messages' in chat ? chat.options.num_predict ?? 256 : 256;

  if (input + output + 64 > context) {
    throw new HttpError(422, 'Request exceeds validated context budget');
  }
};

/** Reject a runtime change until the model's compatibility and benchmarks have been revalidated. */
const checkRuntime = (entry: ModelEntry, version: string): void => {
  // A runtime upgrade requires revalidation of the benchmark and compatibility evidence.
  if (entry.runtimeVersion !== version) {
    throw new HttpError(422, 'Runtime version does not match the validated catalogue');
  }
};

/** Check whether the installed model satisfies the catalog and runtime requirements for discovery. */
const availableEntry = (config: BackendConfig, entry: ModelEntry, models: OllamaModel[], version: string): boolean => {
  try {
    checkCapabilities(config, entry);
    checkRuntime(entry, version);
    checkInstalledModel(config, entry.tag, models, entry);

    return true;
  } catch (error) {
    // Discovery omits ineligible models but propagates unexpected errors.
    if (error instanceof HttpError) {
      return false;
    }

    throw error;
  }
};

/** Auto estimates generation latency from the recorded benchmark and current residency. */
const autoOrder = (entries: ModelEntry[], residents: OllamaModel[], chat: InferenceInput): ModelEntry[] => {
  const tokens = 'messages' in chat ? chat.options.num_predict ?? 256 : 256;

  /** Treat a model as warm only when both the normalized tag and artifact digest match. */
  const isResident = (entry: ModelEntry) => residents.some(model =>
    modelName(model.name) === modelName(entry.tag) && model.digest === entry.digest,
  );

  /** Estimate time to first token plus generation time for the requested token budget. */
  const estimatedSeconds = (entry: ModelEntry) => {
    const ttft = isResident(entry)
      ? entry.benchmark.warmTtftSeconds
      : entry.benchmark.coldTtftSeconds;

    return ttft + tokens / entry.benchmark.generationTps;
  };

  /** Convert benchmark passes into a fraction for breaking ties between similarly fast candidates. */
  const quality = (entry: ModelEntry) =>
    entry.benchmark.qualityPassed / entry.benchmark.qualityTotal;

  // Prefer residency, then estimated latency, then quality. Stable ties retain profile order.
  return [...entries].sort((a, b) =>
    Number(isResident(b)) - Number(isResident(a)) ||
    estimatedSeconds(a) - estimatedSeconds(b) ||
    quality(b) - quality(a),
  );
};

/**
 * Resolve and admit an Ollama model while holding the shared inference slot.
 *
 * @param config Catalog, resource limits and allowed model policy.
 * @param chat Request whose model field selects a concrete tag or a routing profile.
 * @param signal Cancels inventory and admission requests.
 * @returns The admitted provider tag to pass to generation.
 * @throws If the requested model is ineligible or no profile candidate passes admission.
 */
const routeModel = async (
  config: BackendConfig,
  chat: InferenceInput,
  signal: AbortSignal,
  { getAvailableMemory, getAvailableVram }: AppOptions = {},
): Promise<string> => {
  const requested = chat.model;

  // Embedding-only models cannot be used for chat generation.
  if (config.embeddingModels.some(entry => entry.id === requested || modelName(entry.tag) === modelName(requested))) {
    throw new HttpError(422, 'Model supports embeddings, not chat generation');
  }

  // An explicit model must retain its identity, even when admission fails.
  if (!isProfile(requested)) {
    const entry = findEntry(config, requested);

    if (entry) {
      checkCapabilities(config, entry, chat);
      checkRuntime(entry, await runtimeVersion(config, signal));
    } else if ('messages' in chat && requestedCapabilities(chat).length > 1) {
      // Unregistered models retain the text-only compatibility policy.
      throw new HttpError(422, 'Advanced capabilities require a validated catalogue model');
    }

    // Unregistered explicit tags retain the original local admission policy.
    const model = await admitModel(
      config,
      entry?.tag ?? requested,
      signal,
      getAvailableMemory,
      getAvailableVram,
      {},
      entry,
      capabilityMemory(chat),
    );

    logEvent('model_routing', {
      requested,
      model,
      provider: 'ollama',
      policy: 'explicit',
    });

    return model;
  }

  // Automatic cross-runtime selection remains disabled until gateway integration is validated.
  const entries = profileEntries(config, requested).filter(entry => entry.provider === 'ollama');

  if (!entries.length) {
    throw new HttpError(404, 'No configured model candidates');
  }

  // Capture one inventory snapshot while the inference slot is held.
  const version = await runtimeVersion(config, signal);
  const models = await listModels(config, '/api/tags', signal);
  const residents = await listModels(config, '/api/ps', signal);

  // Only the auto profile uses dynamic ranking; other profiles preserve configured order.
  const candidates = requested === 'auto'
    ? autoOrder(entries, residents, chat)
    : entries;

  // Retain admission failures for the routing decision log.
  const rejected: { model: string; status: number; reason: string }[] = [];
  let lastError: HttpError | undefined;

  for (const entry of candidates) {
    signal.throwIfAborted();

    try {
      checkCapabilities(config, entry, chat);
      checkRuntime(entry, version);

      const model = await admitModel(
        config,
        entry.tag,
        signal,
        getAvailableMemory,
        getAvailableVram,
        { models, residents },
        entry,
        capabilityMemory(chat),
      );

      logEvent('model_routing', {
        requested,
        model,
        provider: entry.provider,
        policy: requested,
        rejected,
      });

      return model;
    } catch (error) {
      // Only pre-inference admission failures may trigger a configured fallback.
      if (!(error instanceof HttpError) || ![403, 404, 409, 422, 503].includes(error.status)) {
        throw error;
      }

      rejected.push({
        model: entry.id,
        status: error.status,
        reason: error.message,
      });
      lastError = error;
    }
  }

  // No candidate passed admission. Report the attempted choices without dispatching inference.
  logEvent('model_routing', {
    requested,
    policy: requested,
    rejected,
  });

  throw lastError ?? new HttpError(404, 'No configured model candidates');
};

export { routeModel, findEntry, findEntryByTag, profileEntries, availableEntry, checkCapabilities };
