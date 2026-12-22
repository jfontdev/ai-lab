import { performance } from 'node:perf_hooks';
import type { BackendConfig } from '../config/backend.js';
import type { ChatCompletionInput } from '../domain/openaiChat.js';
import type { ChatInput } from '../domain/chat.js';
import { HttpError } from '../errors/httpError.js';
import { metrics, type InferenceMetrics } from '../observability/metrics.js';
import { createInferenceCoordinator } from './inferenceCoordinator.js';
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
  const coordinator = createInferenceCoordinator(config, { getAvailableMemory, getAvailableVram });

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

    // Complete provider selection and admission before dispatching work.
    const { provider, model } = await coordinator.select(chat, signal);
    const started = performance.now();
    const admissionSeconds = (started - enqueuedAt) / 1000 - queueSeconds;

    // Normalized events keep HTTP delivery and timing independent of the runtime protocol.
    let first: number | null = null;
    let visible: number | null = null;
    let terminal: Record<string, unknown> | null = null;

    try {
      for await (const event of provider.generate(model, chat, signal)) {
        signal.throwIfAborted();

        if (event.type === 'start') {
          await onStart(model);
        } else if (event.type === 'delta') {
          // The first generated fragment can belong to a hidden thinking channel.
          if ((event.text || event.thinking) && first === null) {
            first = (performance.now() - started) / 1000;
          }

          if (event.text) {
            if (visible === null) {
              visible = (performance.now() - started) / 1000;
            }

            // Await delivery so a slow client also slows the provider stream.
            await onText(event.text);
          }
        } else {
          terminal = event.native;
          break;
        }
      }

      if (!terminal) {
        throw new HttpError(502, 'Inference stream ended before completion');
      }
    } finally {
      if (provider.id === 'llama.cpp') {
        // Use an independent deadline even after the client disconnects.
        // Never allow the next inference to start while the managed runner remains active.
        const cleanup = AbortSignal.timeout(30_000);
        await provider.unload(model, cleanup);

        if ((await provider.getUsage(cleanup)).residents.length) {
          throw new HttpError(503, 'llama.cpp resources have not been released');
        }
      }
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
