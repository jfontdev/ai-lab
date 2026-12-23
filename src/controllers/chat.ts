import type { RequestHandler } from 'express';
import { performance } from 'node:perf_hooks';
import type { BackendConfig } from '../config/backend.js';
import { parseChat } from '../domain/chat.js';
import { HttpError } from '../errors/httpError.js';
import { handleChatError } from '../errors/handleChatError.js';
import { writeSse } from '../http/sse.js';
import type { ChatService } from '../services/chat.js';

/** Handles HTTP lifecycle, cancellation and SSE framing for legacy chat. */
const createChatController = (
  config: BackendConfig,
  service: ChatService,
): RequestHandler<Record<string, string>, unknown, unknown> => async (req, res) => {
  // The same signal cancels queue waits, upstream HTTP and stalled SSE writes.
  const controller = new AbortController();
  const { signal } = controller;
  const enqueuedAt = performance.now();
  const deadline = setTimeout(
    () => controller.abort(new HttpError(504, 'Chat request timed out')),
    config.timeoutMs,
  );

  // The response can close after the request body has already been consumed.
  const onClose = () => {
    if (!res.writableFinished) {
      controller.abort(new Error('Client disconnected'));
    }
  };
  res.once('close', onClose);

  let release: (() => void) | undefined;

  try {
    // Reject invalid requests before they consume an inference queue slot.
    const chat = parseChat(req.body, config);

    // Retain the slot through response completion, including the final metrics and DONE events.
    release = await service.acquire(signal);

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
  } catch (error) {
    await handleChatError(error, res, signal);
  } finally {
    // Dispose of request resources before making the queue slot available.
    clearTimeout(deadline);
    res.removeListener('close', onClose);

    if (!signal.aborted) {
      controller.abort();
    }

    release?.();
  }
};

export { createChatController };
