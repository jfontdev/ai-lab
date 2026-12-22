import express from 'express';
import type { BackendConfig } from '../config/backend.js';
import { createCompletionController, createModelsController } from '../controllers/openai.js';
import { authorizeChat } from '../http/auth.js';
import { errorEnvelope, openaiMiddleware } from '../errors/openaiError.js';
import type { ChatService } from '../services/chat.js';

/** Register the authenticated OpenAI-compatible endpoints. */
const createOpenaiRouter = (config: BackendConfig, service: ChatService) => {
  const router = express.Router();
  router.use(authorizeChat(config.apiKeyDigest, () => errorEnvelope(401, 'Unauthorized')));
  const models = createModelsController(config);
  router.get('/models', models);
  router.get('/models/:id', models);
  router.post('/chat/completions',
    express.json({ limit: Math.max(128 * 1024, config.promptBytes * 6 + 4096) }),
    createCompletionController(config, service));
  router.use(openaiMiddleware);
  return router;
};

export { createOpenaiRouter };
