import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { RequestHandler } from 'express';
import { HttpError } from '../errors/httpError.js';

interface RequestObservation {
  id: string;
  failure?: number;
}

const requests = new AsyncLocalStorage<RequestObservation>();

/** Write structured, correlated events. Callers supply only approved metadata. */
const logEvent = (event: string, fields: Record<string, unknown>, id = requests.getStore()?.id): void => {
  console.info(JSON.stringify({ event, request_id: id, ...fields }));
};

/** Preserve the actual error status after SSE headers have already been sent. */
const observeFailure = (error: unknown, signal: AbortSignal): void => {
  const context = requests.getStore();
  const failure: unknown = signal.aborted ? signal.reason : error;
  const status = failure instanceof HttpError ? failure.status : signal.aborted ? 499 : 502;

  if (context) {
    context.failure = status;
  }

  logEvent('request_failure', { status, cancelled: signal.aborted, timeout: status === 504 });
};

/** Correlate requests without recording URLs, bodies, headers or exception messages. */
const observeRequest: RequestHandler = (req, res, next) => {
  const context: RequestObservation = { id: randomUUID() };
  const started = performance.now();
  const path = req.path;
  const endpoint = ['/health', '/chat', '/v1/models', '/v1/chat/completions', '/v1/embeddings'].includes(path)
    ? path : path.startsWith('/v1/models/') ? '/v1/models/:id' : 'other';

  res.setHeader('X-Request-Id', context.id);

  // Close without finish indicates a disconnected client, even before authentication.
  /** Record the completed response once and ignore the subsequent socket close. */
  const finish = () => {
    res.removeListener('close', close);
    report(false);
  };

  /** Account for a disconnected client even when Express never emits finish. */
  const close = () => {
    res.removeListener('finish', finish);
    report(!res.writableFinished);
  };

  /** Prefer the recorded application failure over the HTTP status already committed by a stream. */
  const report = (cancelled: boolean) => {
    const status = context.failure ?? (cancelled ? 499 : res.statusCode);

    logEvent('request', {
      endpoint,
      status,
      outcome: cancelled || status === 499 ? 'cancelled' : status >= 400 ? 'error' : 'success',
      elapsed_ms: performance.now() - started,
    }, context.id);
  };

  res.once('finish', finish);
  res.once('close', close);
  requests.run(context, next);
};

export { logEvent, observeFailure, observeRequest };
