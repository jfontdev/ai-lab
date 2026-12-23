import { requestScope } from '../http/requestScope.js';
import type { RequestHandler } from 'express';
import { performance } from 'node:perf_hooks';
import type { BackendConfig } from '../config/backend.js';
import { parseChat } from '../domain/chat.js';
import { handleChatError } from '../errors/handleChatError.js';
import { writeSse } from '../http/sse.js';
import type { ChatService } from '../services/chat.js';

/** Handles HTTP lifecycle, cancellation and SSE framing for legacy chat. */
const createChatController = (
  config: BackendConfig,
  service: ChatService,
): RequestHandler<Record<string, string>, unknown, unknown> => async (req, res) => {
  // The same signal cancels queue waits, upstream HTTP and stalled SSE writes.
  const { signal, dispose } = requestScope(res, config.timeoutMs, 'Chat request timed out');
  const enqueuedAt = performance.now();

  try {
    // Reject invalid requests before they consume an inference queue slot.
    const chat = parseChat(req.body, config);

    // Retain the slot through response completion, including the final metrics and DONE events.
    await service.withInferenceSlot(signal, async () => {
      const result = await service.generate(chat, signal, enqueuedAt, performance.now(), {
        onStart: () => {
          // Upstream accepted the request; it is now safe to commit SSE headers.
          res.status(200).set({
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            'X-Accel-Buffering': 'no',
          });
          res.flushHeaders();
        },
        onText: async text => {
          // Preserve the legacy text contract as well as the optional structured delta format.
          if (chat.format === 'json') {
            await writeSse(res, JSON.stringify({ text }), 'delta', signal);
          } else {
            await writeSse(res, text, undefined, signal);
          }
        },
      });

      // A successful stream ends with metrics followed by one completion marker.
      await writeSse(res, JSON.stringify(result), 'metrics', signal);
      await writeSse(res, '[DONE]', undefined, signal);
      res.end();
    });
  } catch (error) {
    await handleChatError(error, res, signal);
  } finally {
    dispose();
  }
};

export { createChatController };
