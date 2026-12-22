import type { BackendConfig } from '../config/backend.js';
import { HttpError } from '../errors/httpError.js';
import { profiles } from '../domain/modelCatalog.js';
import { listModels, checkInstalledModel, runtimeVersion } from '../providers/ollama.js';
import { createLlamaCppProvider } from '../providers/llamaCppProvider.js';
import { eligibleLlama } from './inferenceCoordinator.js';
import { availableEntry, findEntryByTag, profileEntries } from './modelRouter.js';

/** Describe installed models and aliases eligible under the static admission policy. */
const availableModels = async (config: BackendConfig, signal: AbortSignal) => {
  // Discover actual installed artifacts and check runtime compatibility for registered models.
  const models = await listModels(config, '/api/tags', signal);
  const version = config.catalog.models.some(entry => entry.provider === 'ollama')
    ? await runtimeVersion(config, signal)
    : '';

  const eligible = models.filter(model => {
    const entry = findEntryByTag(config, model.name);

    if (entry) {
      return availableEntry(config, entry, models, version);
    }

    // Avoid publishing an unregistered tag with a name already assigned to another entry.
    if (config.catalog.models.some(declared => declared.id === model.name)) {
      return false;
    }

    // Explicit, unregistered models retain the legacy static admission policy.
    try {
      checkInstalledModel(config, model.name, models);

      return true;
    } catch (error) {
      if (error instanceof HttpError) {
        return false;
      }

      throw error;
    }
  });

  // Use the catalogue's public ID when registered, with Unix seconds for creation time.
  const available = eligible.map(model => ({
    id: findEntryByTag(config, model.name)?.id ?? model.name,
    object: 'model',
    created: typeof model.modified_at === 'string'
      ? Math.max(0, Math.floor(Date.parse(model.modified_at) / 1000) || 0)
      : 0,
    owned_by: 'ollama',
  }));

  // Managed llama.cpp models are selectable explicitly during this phase.
  if (config.llamaManager) {
    const llama = createLlamaCppProvider(config.llamaManager);
    const managed = await llama.listModels(signal);

    for (const entry of config.catalog.models) {
      if (eligibleLlama(config, entry, managed)) {
        available.push({
          id: entry.id,
          object: 'model',
          created: 0,
          owned_by: 'llama.cpp',
        });
      }
    }
  }

  // Advertise aliases only when at least one configured candidate is statically eligible.
  for (const profile of profiles) {
    if (profileEntries(config, profile).some(entry => availableEntry(config, entry, models, version))) {
      available.push({
        id: profile,
        object: 'model',
        created: 0,
        owned_by: 'ai-lab',
      });
    }
  }

  return available;
};

export { availableModels };
