import express from 'express';
import type { BackendConfig } from '../config/backend.js';
import { createCompletionController, createModelsController } from '../controllers/openai.js';
import { authorizeChat } from '../http/auth.js';
import { errorEnvelope, openaiMiddleware } from '../errors/openaiError.js';
import type { ChatService } from '../services/chat.js';

/** Register the authenticated OpenAI-compatible endpoints. */
const createOpenaiRouter = (config: BackendConfig, service: ChatService) => {
  const router = express.Router();

  // Authenticate all v1 requests before parsing bodies or calling the provider.
  router.use(authorizeChat(config.apiKeyDigest, () => errorEnvelope(401, 'Unauthorized')));

  // Inventory is read-only and does not occupy an inference slot.
  const models = createModelsController(config);

  router.get('/models', models);
  router.get('/models/:id', models);

  // Bound JSON parsing before entering the shared inference service.
  router.post(
    '/chat/completions',
    express.json({ limit: Math.max(128 * 1024, config.promptBytes * 6 + 4096) }),
    createCompletionController(config, service),
  );

  // Scope parser errors to the OpenAI response envelope.
  router.use(openaiMiddleware);

  return router;
};

export { createOpenaiRouter };
