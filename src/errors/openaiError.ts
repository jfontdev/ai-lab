import type { ErrorRequestHandler, Response } from 'express';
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

const handleOpenaiError = async (error: unknown, res: Response, signal: AbortSignal): Promise<void> => {
  if (res.destroyed || res.writableEnded) return;
  const failure: unknown = signal.aborted ? signal.reason : error;
  const status = failure instanceof HttpError ? failure.status : 502;
  const payload = errorEnvelope(status, failure instanceof HttpError ? failure.message : 'Ollama request failed');
  if (!res.headersSent) {
    res.status(status).json(payload);
  } else if (signal.aborted) {
    if (status === 504 && !res.writableNeedDrain) res.end(frameSse(JSON.stringify(payload)));
    else res.destroy();
  } else {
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
  if (res.headersSent) return next(error);
  const status = isRecord(error) && error.status === 413 ? 413 : isRecord(error) && error.status === 400 ? 400 : 500;
  res.status(status).json(errorEnvelope(status, status === 413 ? 'Request body is too large' : status === 400 ? 'Invalid JSON body' : 'Internal server error'));
};

export { errorEnvelope, handleOpenaiError, openaiMiddleware };
