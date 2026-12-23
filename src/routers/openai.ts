import express from 'express';
import type { BackendConfig } from '../config/backend.js';
import { createEmbeddingController } from '../controllers/embeddings.js';
import type { EmbeddingService } from '../services/embeddings.js';
import { createCompletionController, createModelsController } from '../controllers/openai.js';
import { authorizeChat } from '../http/auth.js';
import { errorEnvelope, openaiMiddleware } from '../errors/openaiError.js';
import { MAX_IMAGE_BYTES, MAX_IMAGE_COUNT } from '../domain/vision.js';
import { createRagService } from '../services/rag.js';
import type { ChatService } from '../services/chat.js';

/** Register the authenticated OpenAI-compatible endpoints. */
const createOpenaiRouter = (config: BackendConfig, service: ChatService, embeddings: EmbeddingService) => {
  const router = express.Router();

  // Authenticate all v1 requests before parsing bodies or calling the provider.
  router.use(authorizeChat(config.apiKeyDigest, () => errorEnvelope(401, 'Unauthorized')));

  // Inventory is read-only and does not occupy an inference slot.
  const models = createModelsController(config);

  router.get('/models', models);
  router.get('/models/:id', models);

  // Bound JSON parsing before entering the shared inference service.
  const encodedImageBudget = Math.ceil(MAX_IMAGE_BYTES / 3) * 4 * MAX_IMAGE_COUNT;
  const textBudget = Math.max(128 * 1024, config.promptBytes * 6 + 4096);

  router.post(
    '/chat/completions',
    express.json({ limit: textBudget + encodedImageBudget }),
    createCompletionController(config, service, createRagService(config, embeddings)),
  );

  // Embeddings use the same authentication and admission policies.
  router.post('/embeddings', express.json({ limit: textBudget }), createEmbeddingController(config, embeddings));

  // Scope parser errors to the OpenAI response envelope.
  router.use(openaiMiddleware);

  return router;
};

export { createOpenaiRouter };
