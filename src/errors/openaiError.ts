import type { ErrorRequestHandler, Response } from 'express';
import { observeFailure } from '../observability/events.js';
import { HttpError } from './httpError.js';
import { frameSse, writeSse } from '../http/sse.js';
import { isRecord } from '../domain/record.js';

/** Convert a gateway error into the public OpenAI error envelope. */
const errorEnvelope = (status: number, message: string) => ({
  error: {
    message,
    type: status === 401 ? 'authentication_error' : status >= 500 ? 'server_error' : 'invalid_request_error',
    param: null,
    code: status === 404 ? 'model_not_found' : status === 429 ? 'rate_limit_exceeded' : null,
  },
});

/**
 * Report a failure using the response format still available to the client.
 *
 * Before headers, send an HTTP error envelope. After SSE starts, send a final error
 * frame when possible. A stalled or disconnected client must not delay cleanup.
 *
 * @param error Failure from parsing, admission, inference or response delivery.
 * @param res Response that may already be streaming.
 * @param signal Request lifetime. Its abort reason takes precedence over upstream errors.
 */
const handleOpenaiError = async (error: unknown, res: Response, signal: AbortSignal): Promise<void> => {
  observeFailure(error, signal);

  // The client may have disconnected before the provider reports its failure.
  if (res.destroyed || res.writableEnded) {
    return;
  }

  // Prefer the cancellation reason and expose only client-safe error messages.
  const failure: unknown = signal.aborted ? signal.reason : error;
  const status = failure instanceof HttpError ? failure.status : 502;
  const payload = errorEnvelope(status, failure instanceof HttpError ? failure.message : 'Ollama request failed');

  // HTTP status can only be set before the SSE response commits its headers.
  if (!res.headersSent) {
    res.status(status).json(payload);
  } else if (signal.aborted) {
    // A timeout can be sent only if the socket can accept data immediately.
    if (status === 504 && !res.writableNeedDrain) {
      res.end(frameSse(JSON.stringify(payload)));
    } else {
      res.destroy();
    }
  } else {
    // Provider failures after streaming begins use an SSE error envelope.
    try {
      await writeSse(res, JSON.stringify(payload), undefined, signal);
      res.end();
    } catch {
      res.destroy();
    }
  }
};

/** Handle JSON parser errors within the OpenAI router. */
const openaiMiddleware: ErrorRequestHandler = (error: unknown, _req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  // Normalize parser failures while hiding internal exception details.
  const reportedStatus = isRecord(error) ? error.status : undefined;
  const status = reportedStatus === 413 ? 413 : reportedStatus === 400 ? 400 : 500;
  const message = status === 413
    ? 'Request body is too large'
    : status === 400 ? 'Invalid JSON body' : 'Internal server error';

  res.status(status).json(errorEnvelope(status, message));
};

export { errorEnvelope, handleOpenaiError, openaiMiddleware };
