import type { Response } from 'express';
import { observeFailure } from '../observability/events.js';
import { HttpError } from './httpError.js';
import { frameSse, writeSse } from '../http/sse.js';

/** Sends an HTTP or SSE error according to the response and cancellation state. */
const handleChatError = async (error: unknown, res: Response, signal: AbortSignal): Promise<void> => {
  observeFailure(error, signal);

  // A disconnected or completed response cannot receive another error event.
  if (res.destroyed || res.writableEnded) {
    return;
  }

  // Preserve timeout and cancellation reasons instead of masking them with transport errors.
  const failure: unknown = signal.aborted ? signal.reason : error;
  const status = failure instanceof HttpError ? failure.status : 502;
  const message = failure instanceof HttpError ? failure.message : 'Ollama request failed';

  // Before SSE starts, send an HTTP error. Afterward, use an SSE error event.
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  } else if (signal.aborted) {
    // Close a blocked socket immediately; an available socket can receive the timeout event.
    if (status === 504 && !res.writableNeedDrain) {
      res.end(frameSse(JSON.stringify({ error: message }), 'error'));
    } else {
      res.destroy();
    }
  } else {
    try {
      await writeSse(res, JSON.stringify({ error: message }), 'error', signal);
      res.end();
    } catch {
      res.destroy();
    }
  }
};

export { handleChatError };
