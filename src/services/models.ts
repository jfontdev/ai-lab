import type { BackendConfig } from '../config/backend.js';
import { HttpError } from '../errors/httpError.js';
import { profiles } from '../domain/modelCatalog.js';
import { listModels, checkInstalledModel, runtimeVersion } from '../providers/ollama.js';
import { availableEmbedding, findEmbedding } from './embeddings.js';
import { createLlamaCppProvider } from '../providers/llamaCppProvider.js';
import { eligibleLlama } from './inferenceCoordinator.js';
import { availableEntry, findEntryByTag, profileEntries } from './modelRouter.js';

/** Describe installed models and aliases eligible under the static admission policy. */
const availableModels = async (config: BackendConfig, signal: AbortSignal) => {
  // Discover actual installed artifacts and check runtime compatibility for registered models.
  const models = await listModels(config, '/api/tags', signal);
  const hasRegisteredOllamaModel = config.catalog.models.some(entry => entry.provider === 'ollama')
    || config.embeddingModels.some(entry => models.some(model => model.name === entry.tag));
  const version = hasRegisteredOllamaModel ? await runtimeVersion(config, signal) : '';

  const eligible = models.filter(model => {
    if (findEmbedding(config, model.name)) {
      return false;
    }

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
  const available: { id: string; object: string; created: number; owned_by: string; embedding?: object }[] = eligible.map(model => ({
    id: findEntryByTag(config, model.name)?.id ?? model.name,
    object: 'model',
    created: typeof model.modified_at === 'string'
      ? Math.max(0, Math.floor(Date.parse(model.modified_at) / 1000) || 0)
      : 0,
    owned_by: 'ollama',
  }));

  // Publish vector-space identity for indexing and retrieval.
  for (const entry of config.embeddingModels) {
    if (availableEmbedding(config, entry, models, version)) {
      available.push({
        id: entry.id,
        object: 'model',
        created: 0,
        owned_by: 'ollama',
        embedding: {
          tag: entry.tag,
          digest: entry.digest,
          dimension: entry.dimension,
          context: entry.validatedContext,
          documentPrefix: entry.documentPrefix,
          queryPrefix: entry.queryPrefix,
          runtimeVersion: entry.runtimeVersion,
        },
      });
    }
  }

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

  if (config.rag && available.some(model => model.id === config.rag?.model && model.embedding)) {
    for (const profile of profiles) {
      if (available.some(model => model.id === profile && model.owned_by === 'ai-lab')) {
        available.push({ id: `rag-${profile}`, object: 'model', created: 0, owned_by: 'ai-lab' });
        if (profile === 'auto') {
          available.push({ id: 'rag', object: 'model', created: 0, owned_by: 'ai-lab' });
        }
      }
    }
  }

  return available;
};

export { availableModels };
