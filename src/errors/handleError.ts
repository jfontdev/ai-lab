import type { ErrorRequestHandler } from 'express';

// Normalize input parser errors and avoid exposing internal exception details.
const handleError: ErrorRequestHandler = (error: unknown, req, res, next) => {
  if (res.headersSent) return next(error);

  const reportedStatus = error !== null && typeof error === 'object' && 'status' in error ? error.status : undefined;
  const status = reportedStatus === 413 ? 413 : reportedStatus === 400 ? 400 : 500;
  res.status(status).json({ error: status === 413 ? 'Request body is too large' : status === 400 ? 'Invalid JSON body' : 'Internal server error' });
};

export { handleError };
