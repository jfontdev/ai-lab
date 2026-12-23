import type { BackendConfig } from '../config/backend.js';
import type { EmbeddingModel } from '../domain/embeddingModel.js';
import { isRecord } from '../domain/record.js';
import { HttpError } from '../errors/httpError.js';
import { checkedFetch } from './ollama.js';

export interface EmbeddingResult {
  vectors: number[][];
  promptTokens: number | null;
  totalDurationNs: number | null;
  loadDurationNs: number | null;
}

export interface EmbeddingProvider {
  embed(model: EmbeddingModel, inputs: string[], signal: AbortSignal): Promise<EmbeddingResult>;
}

/** Preserve a measured zero while representing missing or invalid usage counters as null. */
const counter = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Request native vectors without truncating inputs or retaining the runner. */
const createEmbeddingProvider = (config: BackendConfig): EmbeddingProvider => ({
  /** Submit the batch without truncation and validate its vectors before returning native token and timing counters. */
  async embed(model, inputs, signal) {
    const response = await checkedFetch(config, '/api/embed', signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: model.tag,
        input: inputs,
        truncate: false,
        keep_alive: 0,
        options: { num_ctx: model.validatedContext },
      }),
    });

    const data: unknown = await response.json();

    // Validate the entire batch before exposing any vector.
    if (!isRecord(data) || !Array.isArray(data.embeddings) || data.embeddings.length !== inputs.length
        || !data.embeddings.every(vector => Array.isArray(vector) && vector.length === model.dimension
          && vector.every(value => typeof value === 'number' && Number.isFinite(Math.fround(value)))
          && vector.some(value => value !== 0))) {
      throw new HttpError(502, 'Invalid embedding vectors from Ollama');
    }

    return {
      vectors: data.embeddings,
      promptTokens: counter(data.prompt_eval_count),
      totalDurationNs: counter(data.total_duration),
      loadDurationNs: counter(data.load_duration),
    };
  },
});

export { createEmbeddingProvider };
