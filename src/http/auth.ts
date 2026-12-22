import type { RequestHandler } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { tokenDigest } from '../config/backend.js';

/**
 * Builds middleware for the protected inference endpoint.
 * @param expectedDigest Configured token digest, or null for local development.
 * @returns Authorization middleware.
 */
const authorizeChat = (expectedDigest: Buffer | null): RequestHandler => (req, res, next) => {
  if (expectedDigest === null) return next();

  const token = /^Bearer ([A-Za-z0-9._~-]{32,256})$/i.exec(req.get('authorization') || '')?.[1];

  if (!token || !timingSafeEqual(tokenDigest(token), expectedDigest)) {
    res.set('WWW-Authenticate', 'Bearer');
    return res.status(401).json({ error: 'Unauthorized' });
  }

  next();
};

export { authorizeChat };
