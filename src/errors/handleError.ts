import type { ErrorRequestHandler } from 'express';

/**
 * Normalize Express parser failures for legacy routes without exposing exception details.
 * Preserve 400 and 413, mask other errors as 500 and delegate if headers were already sent.
 */
const handleError: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) {
    return next(error);
  }

  // Only parser failures have public details; all other errors use a generic 500 response.
  const reportedStatus = error !== null && typeof error === 'object' && 'status' in error
    ? error.status
    : undefined;
  const status = reportedStatus === 413 ? 413 : reportedStatus === 400 ? 400 : 500;
  const message = status === 413
    ? 'Request body is too large'
    : status === 400 ? 'Invalid JSON body' : 'Internal server error';

  res.status(status).json({ error: message });
};

export { handleError };
