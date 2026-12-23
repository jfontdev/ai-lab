import { performance } from 'node:perf_hooks';
import type { BackendConfig } from '../config/backend.js';
import type { ChatCompletionInput } from '../domain/openaiChat.js';
import type { ChatInput } from '../domain/chat.js';
import type { NativeToolCall } from '../domain/tools.js';
import { MAX_STRUCTURED_OUTPUT_BYTES, validateStructuredOutput } from '../domain/structuredOutput.js';
import { HttpError } from '../errors/httpError.js';
import { logEvent } from '../observability/events.js';
import { observeResources } from '../observability/resources.js';
import { metrics, type InferenceMetrics } from '../observability/metrics.js';
import { createInferenceCoordinator } from './inferenceCoordinator.js';
import { verifyRelease } from './modelRelease.js';
import { ChatQueue } from './chatQueue.js';

export interface AppOptions {
  getAvailableMemory?: () => Promise<number>;
  getAvailableVram?: () => Promise<number | null>;
}

export interface ChatOutput {
  onStart: (model: string) => void | Promise<void>;
  onText: (text: string) => Promise<void>;
  onThinking?: (text: string) => Promise<void>;
  onToolCall?: (call: NativeToolCall) => Promise<void>;
}

/** Creates an inference service with a shared, bounded admission queue. */
const createChatService = (
  config: BackendConfig,
  { getAvailableMemory, getAvailableVram }: AppOptions = {},
  queue = new ChatQueue(config.queueLimit),
) => {
  // The application also shares this queue with the embedding service.
  const coordinator = createInferenceCoordinator(config, { getAvailableMemory, getAvailableVram });

  /**
   * Run inference inside a slot already owned by the caller.
   *
   * Await output callbacks to propagate backpressure. Validate structured responses and
   * tool calls before forwarding them, then finish provider cleanup before returning.
   *
   * @param chat Parsed request, optionally augmented with retrieved passages.
   * @param signal Request deadline and client cancellation signal.
   * @param enqueuedAt Monotonic request start in milliseconds, used to measure queue delay.
   * @param acquiredAt Monotonic slot acquisition time, before any retrieval work.
   * @returns Timing and token metrics from the completed generation.
   * @throws If admission, generation, validation, delivery or required resource release fails.
   */
  const generate = async (
    chat: ChatInput | ChatCompletionInput,
    signal: AbortSignal,
    enqueuedAt: number,
    acquiredAt: number,
    { onStart, onText, onThinking, onToolCall }: ChatOutput,
  ): Promise<InferenceMetrics> => {
    signal.throwIfAborted();

    // Queue time ends once the controller has acquired the inference slot.
    const queueSeconds = (acquiredAt - enqueuedAt) / 1000;
    // RAG has already completed embedding and retrieval while retaining the same slot.
    const retrievalSeconds = 'messages' in chat && chat.releaseAfterGeneration
      ? (performance.now() - acquiredAt) / 1000 : 0;

    // Complete provider selection and admission before dispatching work.
    const { provider, model } = await coordinator.select(chat, signal);
    const started = performance.now();
    const admissionSeconds = (started - acquiredAt) / 1000 - retrievalSeconds;

    // Normalized events keep HTTP delivery and timing independent of the runtime protocol.
    let first: number | null = null;
    let visible: number | null = null;
    let terminal: Record<string, unknown> | null = null;
    const completion = 'messages' in chat ? chat : undefined;

    // Constrained output is held until the complete visible JSON passes validation.
    const structured = completion?.responseFormat;
    let structuredText = '';
    let structuredBytes = 0;
    let toolCount = 0;

    const stopResources = observeResources();
    let resources: Awaited<ReturnType<typeof stopResources>>;

    try {
      for await (const event of provider.generate(model, chat, signal)) {
        signal.throwIfAborted();

        if (event.type === 'start') {
          await onStart(model);
        } else if (event.type === 'delta') {
          // The first generated fragment can belong to a hidden thinking channel.
          if ((event.text || event.thinking || event.toolCalls?.length) && first === null) {
            first = (performance.now() - started) / 1000;
          }

          // Keep the reasoning channel separate from the visible answer.
          if (event.thinking && onThinking) {
            await onThinking(event.thinking);
          }

          if (event.text) {
            if (visible === null) {
              visible = (performance.now() - started) / 1000;
            }

            if (structured) {
              structuredBytes += Buffer.byteLength(event.text);

              if (structuredBytes > MAX_STRUCTURED_OUTPUT_BYTES) {
                throw new HttpError(502, 'Structured response exceeds the output budget');
              }

              structuredText += event.text;
            } else {
              // Await delivery so a slow client also slows the provider stream.
              await onText(event.text);
            }
          }

          // Validate function names and arguments before returning calls for client execution.
          for (const call of event.toolCalls ?? []) {
            const definition = completion?.tools.find(tool => tool.function.name === call.name);

            if (!definition || completion?.toolChoice === 'none' || !onToolCall || ++toolCount > 16
                || Buffer.byteLength(JSON.stringify(call.arguments)) > MAX_STRUCTURED_OUTPUT_BYTES
                || !definition.validate(call.arguments)) {
              throw new HttpError(502, 'Model returned an invalid or unauthorized tool call');
            }

            await onToolCall(call);
          }
        } else {
          terminal = toolCount ? { ...event.native, done_reason: 'tool_calls' } : event.native;
          break;
        }
      }

      if (!terminal) {
        throw new HttpError(502, 'Inference stream ended before completion');
      }

      if (structured) {
        // A successful stream never exposes unvalidated structured content.
        validateStructuredOutput(structured, structuredText);
        await onText(structuredText);
      }
    } finally {
      try {
        if (provider.id === 'ollama' && completion?.releaseAfterGeneration) {
          await verifyRelease(config, model);
        }

        if (provider.id === 'llama.cpp') {
          // Cleanup uses an independent deadline even after the client disconnects.
          const cleanup = AbortSignal.timeout(30_000);
          await provider.unload(model, cleanup);

          if ((await provider.getUsage(cleanup)).residents.length) {
            throw new HttpError(503, 'llama.cpp resources have not been released');
          }
        }
      } finally {
        resources = await stopResources();
        logEvent('inference_resources', { model, provider: provider.id, ...resources });
      }
    }

    const finished = performance.now();

    const result = metrics(terminal, {
      model,
      first,
      visible,
      elapsed: (finished - started) / 1000,
      queue: queueSeconds,
      admission: admissionSeconds,
      retrieval: retrievalSeconds || undefined,
      requestElapsed: (finished - enqueuedAt) / 1000,
    });

    logEvent('inference', { provider: provider.id, ...result });
    return result;
  };

  return {
    withInferenceSlot: queue.withInferenceSlot.bind(queue),
    generate,
  };
};

export { createChatService };
export type ChatService = ReturnType<typeof createChatService>;
