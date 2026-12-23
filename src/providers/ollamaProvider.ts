import type { BackendConfig } from '../config/backend.js';
import type { InferenceProvider, InferenceEvent } from '../domain/inferenceProvider.js';
import { parseNativeCalls } from '../domain/tools.js';
import { isRecord } from '../domain/record.js';
import { HttpError } from '../errors/httpError.js';
import { checkedFetch, listModels, readNdjson, modelName } from './ollama.js';

/** Adapt the native Ollama APIs to the common inference event contract. */
const createOllamaProvider = (config: BackendConfig): InferenceProvider => ({
  id: 'ollama',

  listModels: signal => listModels(config, '/api/tags', signal),

  getUsage: async signal => ({
    residents: (await listModels(config, '/api/ps', signal)).map(model => model.name),
  }),

  /**
   * Dispatch a legacy prompt to /api/generate or a conversation to /api/chat.
   *
   * @param model Admitted Ollama tag, after any profile resolution.
   * @param chat Validated request whose shape determines the native endpoint.
   * @param signal Cancels the upstream request and stream consumption.
   * @yields Normalized text, reasoning and tool deltas followed by native completion metrics.
   */
  async *generate(model, chat, signal): AsyncIterable<InferenceEvent> {
    const conversational = 'messages' in chat;
    const endpoint = conversational ? '/api/chat' : '/api/generate';

    // Some pinned runtimes need thinking enabled for native JSON constraints.
    // The client-facing channel remains hidden unless the caller explicitly requests it.
    const entry = config.catalog.models.find(candidate => candidate.provider === 'ollama'
      && modelName(candidate.tag) === modelName(model));

    // Unregistered tags have no measured 64K memory budget.
    const context = entry ? config.context : Math.min(config.context, 4096);
    const think = conversational && chat.responseFormat && entry?.structuredRequiresThinking && chat.think === undefined
      ? true
      : chat.think;

    // When cross-runtime management is enabled, release Ollama after every generation.
    // This avoids evicting models that may belong to a direct administration session.
    const payload = {
      model,
      stream: true,
      keep_alive: config.llamaManager || (conversational && chat.releaseAfterGeneration) ? '0' : config.keepAlive,
      ...(conversational
        ? {
            // Map the public conversation to Ollama's native vision and function-call shapes.
            messages: chat.messages.map(message => ({
              role: message.role === 'developer' ? 'system' : message.role,
              content: message.content,
              ...(message.images ? { images: message.images } : {}),
              ...(message.reasoning_content === undefined ? {} : { thinking: message.reasoning_content }),
              ...(message.tool_name ? { tool_name: message.tool_name } : {}),
              ...(message.tool_calls ? {
                tool_calls: message.tool_calls.map((call, index) => ({
                  type: 'function',
                  function: {
                    index,
                    name: call.function.name,
                    arguments: JSON.parse(call.function.arguments),
                  },
                })),
              } : {}),
            })),
            ...(chat.tools.length && chat.toolChoice !== 'none' ? {
              tools: chat.tools.map(tool => ({
                type: 'function',
                function: {
                  name: tool.function.name,
                  description: tool.function.description,
                  parameters: tool.function.parameters,
                },
              })),
            } : {}),
            ...(chat.responseFormat ? { format: chat.responseFormat.format } : {}),
            ...(think === undefined ? {} : { think }),
            options: {
              num_ctx: context,
              ...chat.options,
            },
          }
        : {
            prompt: chat.prompt,
            options: { num_ctx: context },
            ...(think === undefined ? {} : { think }),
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

      // Ollama sends complete function calls as native objects in stream records.
      const toolCalls = parseNativeCalls(message.tool_calls);

      if (text || thinking || toolCalls.length) {
        yield { type: 'delta', text, thinking, toolCalls };
      }

      if (record.done) {
        yield { type: 'done', native: record };

        return;
      }
    }

    throw new HttpError(502, 'Ollama stream ended before completion');
  },

  /** Request release of the selected runner using Ollama's zero keep-alive convention. */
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
