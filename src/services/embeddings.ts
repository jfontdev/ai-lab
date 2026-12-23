import { logEvent } from '../observability/events.js';
import { observeResources } from '../observability/resources.js';
import { verifyRelease } from './modelRelease.js';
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

/** Resolve a public embedding ID or canonical Ollama tag without checking runtime availability. */
const findEmbedding = (config: BackendConfig, requested: string): EmbeddingModel | undefined =>
  config.embeddingModels.find(entry => entry.id === requested || modelName(entry.tag) === modelName(requested));

/** Check that the enabled catalog entry matches both the installed artifact and the validated runtime. */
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

/** Share the inference slot with all generation requests. */
const createEmbeddingService = (
  config: BackendConfig,
  queue: ChatQueue,
  { getAvailableMemory, getAvailableVram }: AppOptions = {},
) => {
  const provider = createEmbeddingProvider(config);
  const llama = config.llamaManager ? createLlamaCppProvider(config.llamaManager) : null;

  /** Resolve the model and reject incompatible dimensions or oversized inputs before dispatch. */
  const validate = (request: EmbeddingInput) => {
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

    return entry;
  };

  /**
   * Run one validated batch under an existing slot and verify runner release even after cancellation.
   *
   * @param request Inputs in client order, already checked against the context limit.
   * @param entry Catalog identity selected during validation.
   * @param signal Cancels admission and inference. Cleanup has its own deadline.
   * @param queuedAt Monotonic start in milliseconds for the queue metric.
   * @returns Validated vectors, usage and the identity needed to check the indexing batch.
   */
  const execute = async (request: EmbeddingInput, entry: EmbeddingModel, signal: AbortSignal, queuedAt: number) => {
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
        if (stopResources) {
          logEvent('embedding_resources', { model: entry.tag, provider: 'ollama', ...await stopResources() });
        }
      }
    }
  };

  /** Validate a standalone embeddings request before joining the inference queue. */
  const embed = async (request: EmbeddingInput, signal: AbortSignal) => {
    const entry = validate(request);
    const queuedAt = performance.now();

    return queue.withInferenceSlot(signal, () => execute(request, entry, signal, queuedAt));
  };

  /** Run the embedding stage of RAG without queuing behind the caller's own inference slot. */
  const embedWithinSlot = async (request: EmbeddingInput, signal: AbortSignal) =>
    execute(request, validate(request), signal, performance.now());

  return { embed, embedWithinSlot };
};

export { createEmbeddingService, findEmbedding, availableEmbedding };
export type EmbeddingService = ReturnType<typeof createEmbeddingService>;
