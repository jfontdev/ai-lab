import express from 'express';
import type { BackendConfig } from '../config/backend.js';
import { authorizeChat } from '../http/auth.js';
import { createChatController } from '../controllers/chat.js';
import { createChatService, type AppOptions } from '../services/chat.js';

/** Registers the authenticated legacy chat endpoint. */
const createChatRouter = (config: BackendConfig, options: AppOptions) => {
  const router = express.Router();
  const service = createChatService(config, options);
  // Authenticate before parsing bodies, queueing requests or contacting Ollama.
  const parseBody = express.json({ limit: Math.max(128 * 1024, config.promptBytes * 6 + 4096) });
  router.post('/chat', authorizeChat(config.apiKeyDigest), parseBody, createChatController(config, service));
  return router;
};

export { createChatRouter };
