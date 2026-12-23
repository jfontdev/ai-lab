import { logEvent } from '../observability/events.js';
import type { BackendConfig } from '../config/backend.js';
import type { ModelEntry } from '../domain/modelCatalog.js';
import type { InferenceInput, InferenceProvider, ProviderModel } from '../domain/inferenceProvider.js';
import { HttpError } from '../errors/httpError.js';
import { createOllamaProvider } from '../providers/ollamaProvider.js';
import { createLlamaCppProvider } from '../providers/llamaCppProvider.js';
import { availableMemory, availableVram, modelName } from '../providers/ollama.js';
import { checkCapabilities, findEntry, routeModel } from './modelRouter.js';
import type { AppOptions } from './chat.js';

/** Compare the catalog policy and the manager's actual artifact, device, context and runtime before admission. */
const eligibleLlama = (
  config: BackendConfig,
  entry: ModelEntry,
  models: ProviderModel[],
): boolean => {
  // Gate the catalogue entry before checking the manager's actual configuration.
  if (entry.provider !== 'llama.cpp' || !entry.enabled || !entry.compatible
      || !entry.capabilities.includes('text') || config.context > entry.validatedContext
      || (config.allowedModels && !config.allowedModels.has(modelName(entry.tag)))
      || entry.weightBytes > config.maxModelBytes) {
    return false;
  }

  // The manager advertises pinned artifact identity, runtime revision and device.
  return models.some(model =>
    model.name === entry.tag &&
    model.digest === entry.digest &&
    model.size === entry.weightBytes &&
    model.quantization === entry.quantization &&
    model.runtimeVersion === entry.runtimeVersion &&
    model.context === config.context &&
    model.device === entry.device,
  );
};

/** Coordinate provider admission while the shared inference slot is held. */
const createInferenceCoordinator = (config: BackendConfig, options: AppOptions = {}) => {
  const ollama = createOllamaProvider(config);
  const llama = config.llamaManager ? createLlamaCppProvider(config.llamaManager) : null;

  /**
   * Resolve the requested model and check provider eligibility while holding the inference slot.
   *
   * @param chat Validated request containing a model identifier or routing profile.
   * @param signal Cancels inventory and resource checks.
   * @returns The provider and concrete model name to use for generation.
   * @throws If policy, artifact identity, residency or memory limits prevent admission.
   */
  const select = async (
    chat: InferenceInput,
    signal: AbortSignal,
  ): Promise<{ provider: InferenceProvider; model: string }> => {
    const entry = findEntry(config, chat.model);

    // Keep cross-runtime automatic alias routing disabled until OpenWebUI uses the gateway.
    if (entry?.provider !== 'llama.cpp') {
      if (llama && (await llama.getUsage(signal)).residents.length) {
        throw new HttpError(409, 'llama.cpp still owns the inference resources');
      }

      const model = await routeModel(config, chat, signal, options);

      return { provider: ollama, model };
    }

    if (!llama) {
      throw new HttpError(503, 'llama.cpp management is disabled');
    }

    checkCapabilities(config, entry, chat, 'llama.cpp');

    // Refuse to evict a resident Ollama model or a separately managed llama.cpp session.
    if ((await ollama.getUsage(signal)).residents.length || (await llama.getUsage(signal)).residents.length) {
      throw new HttpError(409, 'Another model is resident; retry after release');
    }

    if (!eligibleLlama(config, entry, await llama.listModels(signal))) {
      throw new HttpError(422, 'Managed model does not match the validated catalogue');
    }

    // Use the same conservative memory budget as Ollama for a cold load.
    const ram = await (options.getAvailableMemory ?? availableMemory)();
    const vram = await (options.getAvailableVram ?? availableVram)();

    if (ram < config.minAvailableRamBytes + entry.estimatedRamBytes
        || vram === null
        || vram < Math.max(entry.weightBytes, entry.peakVramBytes) + config.vramReserveBytes) {
      throw new HttpError(503, 'Insufficient memory for llama.cpp model load');
    }

    signal.throwIfAborted();

    logEvent('model_routing', {
      requested: chat.model,
      model: entry.tag,
      provider: llama.id,
      policy: 'explicit',
    });

    return { provider: llama, model: entry.tag };
  };

  return { select };
};

export { createInferenceCoordinator, eligibleLlama };
