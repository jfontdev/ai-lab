import { logEvent } from '../observability/events.js';
import { observeResources } from '../observability/resources.js';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import type { BackendConfig } from '../config/backend.js';
import type { EmbeddingInput } from '../domain/embedding.js';
import type { EmbeddingModel } from '../domain/embeddingModel.js';
import { HttpError } from '../errors/httpError.js';
import { admitModel, checkInstalledModel, listModels, modelName, runtimeVersion, type OllamaModel } from '../providers/ollama.js';
import { createEmbeddingProvider } from '../providers/embeddingProvider.js';
import { createLlamaCppProvider } from '../providers/llamaCppProvider.js';
import type { ChatQueue } from './chatQueue.js';
import type { AppOptions } from './chat.js';

const findEmbedding = (config: BackendConfig, requested: string): EmbeddingModel | undefined =>
  config.embeddingModels.find(entry => entry.id === requested || modelName(entry.tag) === modelName(requested));

const availableEmbedding = (config: BackendConfig, entry: EmbeddingModel, models: OllamaModel[], version: string): boolean => {
  if (!entry.enabled || !entry.compatible || entry.runtimeVersion !== version) {
    return false;
  }

  try {
    checkInstalledModel(config, entry.tag, models, entry);
    return true;
  } catch (error) {
    if (error instanceof HttpError) {
      return false;
    }

    throw error;
  }
};

/** Verify model release even if the request has been cancelled. */
const verifyRelease = async (config: BackendConfig, model: string): Promise<void> => {
  const signal = AbortSignal.timeout(20_000);

  try {
    while (!signal.aborted) {
      const residents = await listModels(config, '/api/ps', signal);

      if (!residents.length) {
        return;
      }

      if (residents.some(entry => modelName(entry.name) !== modelName(model))) {
        throw new HttpError(409, 'Another model became resident during embedding cleanup');
      }

      await delay(200, undefined, { signal });
    }
  } catch (error) {
    if (!signal.aborted) {
      throw error;
    }
  }

  throw new HttpError(503, 'Ollama model did not release its resources');
};

/** Share the inference slot with all generation requests. */
const createEmbeddingService = (
  config: BackendConfig,
  queue: ChatQueue,
  { getAvailableMemory, getAvailableVram }: AppOptions = {},
) => {
  const provider = createEmbeddingProvider(config);
  const llama = config.llamaManager ? createLlamaCppProvider(config.llamaManager) : null;

  const embed = async (request: EmbeddingInput, signal: AbortSignal, slotHeld = false) => {
    const entry = findEmbedding(config, request.model);

    if (!entry || !entry.enabled || !entry.compatible) {
      throw new HttpError(404, 'Embedding model is not validated or enabled');
    }

    // Changing dimensions changes the vector space and requires a separate catalogue entry.
    if (request.dimensions !== undefined && request.dimensions !== entry.dimension) {
      throw new HttpError(400, 'Requested dimensions do not match the embedding model');
    }

    if (request.inputs.some(input => Buffer.byteLength(input) > entry.validatedContext)) {
      throw new HttpError(422, 'Embedding input exceeds the validated context budget');
    }

    const queuedAt = performance.now();
    const release = slotHeld ? undefined : await queue.acquire(signal);
    const acquiredAt = performance.now();
    let dispatched = false;
    let stopResources: ReturnType<typeof observeResources> | undefined;

    try {
      signal.throwIfAborted();

      // Do not displace resident models from direct administration sessions.
      if (llama && (await llama.getUsage(signal)).residents.length) {
        throw new HttpError(409, 'llama.cpp still owns the inference resources');
      }

      const residents = await listModels(config, '/api/ps', signal);

      if (residents.length) {
        throw new HttpError(409, 'Another model is resident; retry after release');
      }

      if (await runtimeVersion(config, signal) !== entry.runtimeVersion) {
        throw new HttpError(422, 'Embedding runtime does not match the validated catalogue');
      }

      const model = await admitModel(config, entry.tag, signal, getAvailableMemory, getAvailableVram, { residents }, entry);
      signal.throwIfAborted();

      const started = performance.now();
      dispatched = true;
      stopResources = observeResources();
      const result = await provider.embed(entry, request.inputs, signal);

      // Log only aggregate metrics and identity.
      logEvent('embedding', {
        model,
        provider: 'ollama',
        count: request.inputs.length,
        queueMs: acquiredAt - queuedAt,
        admissionMs: started - acquiredAt,
        elapsedMs: performance.now() - started,
        promptTokens: result.promptTokens,
        loadDurationNs: result.loadDurationNs,
        totalDurationNs: result.totalDurationNs,
      });

      return { model, digest: entry.digest, runtimeVersion: entry.runtimeVersion, ...result };
    } finally {
      try {
        if (dispatched) {
          const releaseStarted = performance.now();
          await verifyRelease(config, entry.tag);
          logEvent('embedding_release', { model: entry.tag, elapsedMs: performance.now() - releaseStarted });
        }
      } finally {
        try {
          if (stopResources) {
            logEvent('embedding_resources', { model: entry.tag, provider: 'ollama', ...await stopResources() });
          }
        } finally {
          release?.();
        }
      }
    }
  };

  return {
    embed: (request: EmbeddingInput, signal: AbortSignal) => embed(request, signal),
    // RAG owns the shared slot for the full retrieval and generation sequence.
    embedWithinSlot: (request: EmbeddingInput, signal: AbortSignal) => embed(request, signal, true),
  };
};

export { createEmbeddingService, findEmbedding, availableEmbedding, verifyRelease };
export type EmbeddingService = ReturnType<typeof createEmbeddingService>;
