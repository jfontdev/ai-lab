import type { RequestHandler } from 'express';

/** Reports gateway liveness. */
const health: RequestHandler = (_req, res) => {
  res.json({ status: 'ok' });
};

export { health };
