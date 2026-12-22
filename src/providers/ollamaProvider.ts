import type { BackendConfig } from '../config/backend.js';
import type { InferenceProvider, InferenceEvent } from '../domain/inferenceProvider.js';
import { isRecord } from '../domain/record.js';
import { HttpError } from '../errors/httpError.js';
import { checkedFetch, listModels, readNdjson } from './ollama.js';

/** Adapt the native Ollama APIs to the common inference event contract. */
const createOllamaProvider = (config: BackendConfig): InferenceProvider => ({
  id: 'ollama',

  listModels: signal => listModels(config, '/api/tags', signal),

  getUsage: async signal => ({
    residents: (await listModels(config, '/api/ps', signal)).map(model => model.name),
  }),

  async *generate(model, chat, signal): AsyncIterable<InferenceEvent> {
    const conversational = 'messages' in chat;
    const endpoint = conversational ? '/api/chat' : '/api/generate';

    // When cross-runtime management is enabled, release Ollama after every generation.
    // This avoids evicting models that may belong to a direct administration session.
    const payload = {
      model,
      stream: true,
      keep_alive: config.llamaManager ? '0' : config.keepAlive,
      ...(conversational
        ? {
            messages: chat.messages.map(message => ({
              ...message,
              role: message.role === 'developer' ? 'system' : message.role,
            })),
            options: {
              num_ctx: config.context,
              ...chat.options,
            },
          }
        : {
            prompt: chat.prompt,
            options: { num_ctx: config.context },
            ...(chat.think === undefined ? {} : { think: chat.think }),
          }),
    };

    const upstream = await checkedFetch(config, endpoint, signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });

    if (!upstream.body) {
      throw new HttpError(502, 'Ollama response has no body');
    }

    signal.throwIfAborted();

    // The start event lets controllers commit SSE headers only after upstream acceptance.
    yield { type: 'start' };

    for await (const record of readNdjson(upstream.body)) {
      signal.throwIfAborted();

      if (record.error) {
        throw new HttpError(502, 'Ollama reported a stream error');
      }

      // Normalize both Ollama response shapes while checking untrusted stream fields.
      const message = conversational ? record.message : record;

      if (!isRecord(message)) {
        throw new HttpError(502, 'Invalid Ollama stream message');
      }

      const text = (conversational ? message.content : message.response) ?? '';
      const thinking = message.thinking ?? '';

      if (typeof text !== 'string' || typeof thinking !== 'string' || typeof record.done !== 'boolean') {
        throw new HttpError(502, 'Invalid Ollama stream fields');
      }

      if (text || thinking) {
        yield { type: 'delta', text, thinking };
      }

      if (record.done) {
        yield { type: 'done', native: record };

        return;
      }
    }

    throw new HttpError(502, 'Ollama stream ended before completion');
  },

  async unload(model, signal) {
    const response = await checkedFetch(config, '/api/generate', signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, keep_alive: 0 }),
    });

    await response.body?.cancel();
  },
});

export { createOllamaProvider };
