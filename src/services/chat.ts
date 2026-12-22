import { performance } from 'node:perf_hooks';
import type { BackendConfig } from '../config/backend.js';
import type { ChatCompletionInput } from '../domain/openaiChat.js';
import { isRecord } from '../domain/record.js';
import type { ChatInput } from '../domain/chat.js';
import { HttpError } from '../errors/httpError.js';
import { readNdjson, checkedFetch } from '../providers/ollama.js';
import { metrics, type InferenceMetrics } from '../observability/metrics.js';
import { routeModel } from './modelRouter.js';
import { ChatQueue } from './chatQueue.js';

export interface AppOptions {
  getAvailableMemory?: () => Promise<number>;
  getAvailableVram?: () => Promise<number | null>;
}

interface ChatOutput {
  onStart: (model: string) => void | Promise<void>;
  onText: (text: string) => Promise<void>;
}

/** Creates an inference service with a shared, bounded admission queue. */
const createChatService = (
  config: BackendConfig,
  { getAvailableMemory, getAvailableVram }: AppOptions = {},
) => {
  // Both HTTP contracts share this single queue for model admission and generation.
  const queue = new ChatQueue(config.queueLimit);

  /** Runs admitted inference and reports output through transport-independent callbacks. */
  const generate = async (
    chat: ChatInput | ChatCompletionInput,
    signal: AbortSignal,
    enqueuedAt: number,
    { onStart, onText }: ChatOutput,
  ): Promise<InferenceMetrics> => {
    signal.throwIfAborted();

    // Queue time ends once the controller has acquired the inference slot.
    const queueSeconds = (performance.now() - enqueuedAt) / 1000;

    // Complete routing and admission before dispatching any work to Ollama.
    const model = await routeModel(config, chat, signal, { getAvailableMemory, getAvailableVram });
    const started = performance.now();
    const admissionSeconds = (started - enqueuedAt) / 1000 - queueSeconds;

    // Keep the legacy prompt endpoint and conversational endpoint on the same inference path.
    const conversational = 'messages' in chat;
    const endpoint = conversational ? '/api/chat' : '/api/generate';

    const payload = {
      model,
      stream: true,
      keep_alive: config.keepAlive,
      ...(conversational
        ? {
            // Ollama represents developer instructions as system messages.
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

    // Delay SSE headers until Ollama has accepted the generation request.
    if (!upstream.body) {
      throw new HttpError(502, 'Ollama response has no body');
    }

    signal.throwIfAborted();

    await onStart(model);

    // Track first output and first visible text independently of native runtime timings.
    let first: number | null = null;
    let visible: number | null = null;
    let terminal: Record<string, unknown> | null = null;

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

      // The first generated fragment can belong to a hidden thinking channel.
      if ((text || thinking) && first === null) {
        first = (performance.now() - started) / 1000;
      }

      if (text) {
        if (visible === null) {
          visible = (performance.now() - started) / 1000;
        }

        // Await delivery so slow clients apply backpressure to upstream iteration.
        await onText(text);
      }

      if (record.done) {
        terminal = record;
        break;
      }
    }

    // Only a terminal record contains final token counts and native timings.
    if (!terminal) {
      throw new HttpError(502, 'Ollama stream ended before completion');
    }

    const finished = performance.now();

    return metrics(terminal, {
      model,
      first,
      visible,
      elapsed: (finished - started) / 1000,
      queue: queueSeconds,
      admission: admissionSeconds,
      requestElapsed: (finished - enqueuedAt) / 1000,
    });
  };

  return {
    acquire: (signal: AbortSignal) => queue.acquire(signal),
    generate,
  };
};

export { createChatService };
export type ChatService = ReturnType<typeof createChatService>;
