import express from 'express';
import type { BackendConfig } from '../config/backend.js';
import { authorizeChat } from '../http/auth.js';
import { createChatController } from '../controllers/chat.js';
import { type ChatService } from '../services/chat.js';

/** Registers the authenticated legacy chat endpoint. */
const createChatRouter = (config: BackendConfig, service: ChatService) => {
  const router = express.Router();

  // Authenticate before parsing bodies, queueing requests or contacting Ollama.
  const parseBody = express.json({ limit: Math.max(128 * 1024, config.promptBytes * 6 + 4096) });

  router.post(
    '/chat',
    authorizeChat(config.apiKeyDigest),
    parseBody,
    createChatController(config, service),
  );

  return router;
};

export { createChatRouter };
