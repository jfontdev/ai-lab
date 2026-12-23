import type { Response } from 'express';
import { HttpError } from '../errors/httpError.js';

/** One deadline covers queueing, upstream work and slow response writes. */
export const requestScope = (res: Response, timeoutMs: number, message: string) => {
  const controller = new AbortController();
  const deadline = setTimeout(() => controller.abort(new HttpError(504, message)), timeoutMs);

  // The request body may already be consumed when the client disconnects.
  const onClose = () => {
    if (!res.writableFinished) {
      controller.abort(new Error('Client disconnected'));
    }
  };

  res.once('close', onClose);

  const dispose = () => {
    clearTimeout(deadline);
    res.removeListener('close', onClose);
    controller.abort();
  };

  return { signal: controller.signal, dispose };
};
