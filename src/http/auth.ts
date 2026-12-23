import type { RequestHandler } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { tokenDigest } from '../config/backend.js';

/**
 * Builds middleware for the protected inference endpoint.
 * @param expectedDigest Configured token digest, or null for local development.
 * @returns Authorization middleware.
 */
const authorizeChat = (
  expectedDigest: Buffer | null,
  unauthorized: () => object = () => ({ error: 'Unauthorized' }),
): RequestHandler => (req, res, next) => {
  // The configuration permits unauthenticated access only for local development.
  if (expectedDigest === null) {
    return next();
  }

  // Compare fixed-length digests in constant time and reject invalid token syntax.
  const token = /^Bearer ([A-Za-z0-9._~-]{32,256})$/i.exec(req.get('authorization') || '')?.[1];

  if (!token || !timingSafeEqual(tokenDigest(token), expectedDigest)) {
    res.set('WWW-Authenticate', 'Bearer');
    return res.status(401).json(unauthorized());
  }

  next();
};

export { authorizeChat };
