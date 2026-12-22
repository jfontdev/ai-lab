import { Router } from 'express';
import { health } from '../controllers/health.js';

/** Registers the public liveness endpoint. */
const healthRouter = Router();
healthRouter.get('/health', health);

export { healthRouter };
