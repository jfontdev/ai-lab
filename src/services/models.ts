import type { BackendConfig } from '../config/backend.js';
import { listModels, modelName } from '../providers/ollama.js';

/** Describe installed models eligible under the configured static admission policy. */
const availableModels = async (config: BackendConfig, signal: AbortSignal) => {
  const models = await listModels(config, '/api/tags', signal);
  return models.filter(model => !model.remote_model && !model.remote_host
    && (!config.allowedModels || config.allowedModels.has(modelName(model.name)))
    && typeof model.size === 'number' && Number.isSafeInteger(model.size)
    && model.size > 0 && model.size <= config.maxModelBytes)
    .map(model => ({
      id: model.name,
      object: 'model',
      created: typeof model.modified_at === 'string' ? Math.max(0, Math.floor(Date.parse(model.modified_at) / 1000) || 0) : 0,
      owned_by: 'ollama',
    }));
};

export { availableModels };
