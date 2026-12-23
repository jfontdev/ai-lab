import { setTimeout as delay } from 'node:timers/promises';
import type { BackendConfig } from '../config/backend.js';
import { HttpError } from '../errors/httpError.js';
import { listModels, modelName } from '../providers/ollama.js';

/** Verify model release even if the request has been cancelled. */
export const verifyRelease = async (config: BackendConfig, model: string): Promise<void> => {
  const signal = AbortSignal.timeout(20_000);

  try {
    while (!signal.aborted) {
      const residents = await listModels(config, '/api/ps', signal);

      if (!residents.length) {
        return;
      }

      if (residents.some(entry => modelName(entry.name) !== modelName(model))) {
        throw new HttpError(409, 'Another model became resident during model cleanup');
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
