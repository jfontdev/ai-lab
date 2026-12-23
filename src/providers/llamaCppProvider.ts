import { randomUUID } from 'node:crypto';
import type { BackendConfig } from '../config/backend.js';
import type { InferenceProvider, InferenceEvent, ResourceUsage, ProviderModel } from '../domain/inferenceProvider.js';
import { isRecord } from '../domain/record.js';
import { HttpError } from '../errors/httpError.js';
import { readSse } from '../http/readSse.js';

/** Authenticate a manager request and map unexpected upstream failures to a client-safe HTTP 502. */
const managerFetch = async (
  config: NonNullable<BackendConfig['llamaManager']>,
  path: string,
  signal: AbortSignal,
  payload?: object,
  operationId?: string,
): Promise<Response> => {
  const response = await fetch(new URL(path, config.url), {
    signal,
    redirect: 'error',
    method: payload === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${config.token}`,
      'Content-Type': 'application/json',
      ...(operationId ? { 'X-Inference-Id': operationId } : {}),
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
  });

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});

    const status = [400, 404, 409, 422, 503, 504].includes(response.status) ? response.status : 502;
    throw new HttpError(status, `llama.cpp manager returned HTTP ${response.status}`);
  }

  return response;
};

/** Convert milliseconds in llama.cpp timings to the gateway's native nanosecond representation. */
const ns = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.round(value * 1e6)
    : undefined;

/** Adapt the managed llama-server chat stream without exposing its private port to clients. */
const createLlamaCppProvider = (config: NonNullable<BackendConfig['llamaManager']>): InferenceProvider => {
  // Associate cleanup with the request that owns the managed runner.
  const operations = new Map<string, string>();

  return {
    id: 'llama.cpp',

    /** Read the manager inventory and reject malformed entries before routing can use them. */
    async listModels(signal): Promise<ProviderModel[]> {
      const data: unknown = await (await managerFetch(config, '/models', signal)).json();

      if (!isRecord(data) || !Array.isArray(data.models)
          || !data.models.every(value => isRecord(value) && typeof value.name === 'string')) {
        throw new HttpError(502, 'Invalid llama.cpp model inventory');
      }

      return data.models;
    },

    /** Read manager residency information for the shared inference admission check. */
    async getUsage(signal): Promise<ResourceUsage> {
      const data: unknown = await (await managerFetch(config, '/usage', signal)).json();

      if (!isRecord(data) || !Array.isArray(data.residents) || !data.residents.every(value => typeof value === 'string')) {
        throw new HttpError(502, 'Invalid llama.cpp resource state');
      }

      return { residents: data.residents };
    },

    /**
     * Translate manager SSE deltas into gateway events for a single tracked operation.
     *
     * @param model Managed model selected by admission.
     * @param chat Legacy prompt or conversation to forward to the manager.
     * @param signal Cancels the upstream request when the caller leaves or times out.
     * @yields Incremental output and a terminal event with the available usage metrics.
     * @throws HTTP 502 for malformed events or a stream that ends before completion.
     */
    async *generate(model, chat, signal): AsyncIterable<InferenceEvent> {
      const operationId = randomUUID();
      operations.set(model, operationId);

      const conversation = 'messages' in chat;
      const messages = conversation
        ? chat.messages.map(message => ({
            ...message,
            role: message.role === 'developer' ? 'system' : message.role,
          }))
        : [{ role: 'user', content: chat.prompt }];

      // The manager owns model paths, context and runtime settings; clients supply only chat options.
      const options = conversation ? chat.options : {};
      const response = await managerFetch(config, '/generate', signal, {
        model,
        messages,
        temperature: options.temperature,
        top_p: options.top_p,
        stop: options.stop,
        seed: options.seed,
        max_tokens: options.num_predict,
      }, operationId);

      if (!response.body) {
        throw new HttpError(502, 'llama.cpp manager response has no body');
      }

      yield { type: 'start' };

      let usage: Record<string, unknown> = {};
      let timings: Record<string, unknown> = {};
      let finishReason: string | null = null;
      let completed = false;

      for await (const data of readSse(response.body)) {
        signal.throwIfAborted();

        if (data === '[DONE]') {
          completed = true;
          continue;
        }

        let chunk: unknown;

        try {
          chunk = JSON.parse(data);
        } catch {
          throw new HttpError(502, 'Invalid llama.cpp SSE JSON');
        }

        if (!isRecord(chunk) || chunk.error || !Array.isArray(chunk.choices)) {
          throw new HttpError(502, 'Invalid llama.cpp stream chunk');
        }

        if (isRecord(chunk.usage)) {
          usage = chunk.usage;
        }

        if (isRecord(chunk.timings)) {
          timings = chunk.timings;
        }

        const choice: unknown = chunk.choices[0];

        if (!choice) {
          continue;
        }

        if (!isRecord(choice) || !isRecord(choice.delta)) {
          throw new HttpError(502, 'Invalid llama.cpp choice');
        }

        const text = choice.delta.content ?? '';
        const thinking = choice.delta.reasoning_content ?? '';

        if (typeof text !== 'string' || typeof thinking !== 'string') {
          throw new HttpError(502, 'Invalid llama.cpp delta');
        }

        if (text || thinking) {
          yield { type: 'delta', text, thinking };
        }

        if (typeof choice.finish_reason === 'string') {
          finishReason = choice.finish_reason;
        }
      }

      // Consume EOF as well as DONE so the manager can finish shutting down the runner.
      if (!completed || !finishReason) {
        throw new HttpError(502, 'llama.cpp stream ended before completion');
      }

      yield {
        type: 'done',
        native: {
          done_reason: finishReason,
          prompt_eval_count: usage.prompt_tokens,
          prompt_eval_cached_count: timings.cache_n,
          eval_count: usage.completion_tokens,
          prompt_eval_duration: ns(timings.prompt_ms),
          eval_duration: ns(timings.predicted_ms),
          load_duration: ns(Number(response.headers.get('x-model-load-ms') ?? NaN)),
        },
      };
    },

    /** Send the tracked operation ID so cleanup targets this generation rather than another session. */
    async unload(model, signal) {
      const operationId = operations.get(model);

      if (!operationId) {
        return;
      }

      // Never cancel a runner that belongs to a different gateway request.
      const response = await managerFetch(config, '/unload', signal, { model }, operationId);
      await response.body?.cancel();
      operations.delete(model);
    },
  };
};

export { createLlamaCppProvider };
