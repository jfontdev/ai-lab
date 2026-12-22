import { performance } from 'node:perf_hooks';
import type { BackendConfig } from '../config/backend.js';
import type { ChatInput } from '../domain/chat.js';
import { HttpError } from '../errors/httpError.js';
import { readNdjson, admitModel, checkedFetch } from '../providers/ollama.js';
import { metrics, type InferenceMetrics } from '../observability/metrics.js';
import { ChatQueue } from './chatQueue.js';

export interface AppOptions {
  getAvailableMemory?: () => Promise<number>;
  getAvailableVram?: () => Promise<number | null>;
}

interface ChatOutput {
  onStart: () => void;
  onText: (text: string) => Promise<void>;
}

/** Creates an inference service with a shared, bounded admission queue. */
const createChatService = (config: BackendConfig, { getAvailableMemory, getAvailableVram }: AppOptions = {}) => {
  const queue = new ChatQueue(config.queueLimit);

  /** Runs admitted inference and reports output through transport-independent callbacks. */
  const generate = async (chat: ChatInput, signal: AbortSignal, enqueuedAt: number, { onStart, onText }: ChatOutput): Promise<InferenceMetrics> => {
    signal.throwIfAborted();
    const queueSeconds = (performance.now() - enqueuedAt) / 1000;

    const model = await admitModel(config, chat.model, signal, getAvailableMemory, getAvailableVram);
    const started = performance.now();
    const admissionSeconds = (started - enqueuedAt) / 1000 - queueSeconds;

    const upstream = await checkedFetch(config, '/api/generate', signal, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model, prompt: chat.prompt, stream: true, keep_alive: config.keepAlive,
        options: { num_ctx: config.context },
        ...(chat.think === undefined ? {} : { think: chat.think }),
      }),
    });

    // Delay SSE headers until Ollama has accepted the generation request.
    if (!upstream.body) throw new HttpError(502, 'Ollama response has no body');
    signal.throwIfAborted();

    onStart();

    let first: number | null = null;
    let visible: number | null = null;
    let terminal: Record<string, unknown> | null = null;

    for await (const record of readNdjson(upstream.body)) {
      signal.throwIfAborted();
      if (record.error) throw new HttpError(502, 'Ollama reported a stream error');

      const text = record.response ?? '';
      const thinking = record.thinking ?? '';
      if (typeof text !== 'string' || typeof thinking !== 'string' || typeof record.done !== 'boolean') {
        throw new HttpError(502, 'Invalid Ollama stream fields');
      }

      // The first generated fragment can belong to a hidden thinking channel.
      if ((text || thinking) && first === null) first = (performance.now() - started) / 1000;
      if (text) {
        if (visible === null) visible = (performance.now() - started) / 1000;
        await onText(text);
      }

      if (record.done) {
        terminal = record;
        break;
      }
    }

    // Only a terminal record contains final token counts and native timings.
    if (!terminal) throw new HttpError(502, 'Ollama stream ended before completion');

    const finished = performance.now();
    return metrics(terminal, {
      model, first, visible, elapsed: (finished - started) / 1000,
      queue: queueSeconds, admission: admissionSeconds, requestElapsed: (finished - enqueuedAt) / 1000,
    });
  };

  return { acquire: (signal: AbortSignal) => queue.acquire(signal), generate };
};

export { createChatService };
export type ChatService = ReturnType<typeof createChatService>;
