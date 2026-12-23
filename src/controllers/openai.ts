import { completionWriter } from '../http/completionWriter.js';
import { requestScope } from '../http/requestScope.js';
import { performance } from 'node:perf_hooks';
import type { RequestHandler } from 'express';
import type { BackendConfig } from '../config/backend.js';
import { parseCompletion } from '../domain/openaiChat.js';
import { HttpError } from '../errors/httpError.js';
import { handleOpenaiError } from '../errors/openaiError.js';
import type { ChatService } from '../services/chat.js';
import { availableModels } from '../services/models.js';
import { findEmbedding } from '../services/embeddings.js';
import { findEntry } from '../services/modelRouter.js';
import { completeChat } from '../services/completion.js';
import { type RagService } from '../services/rag.js';
import { modelName } from '../providers/ollama.js';

/** Serve both streaming and complete responses using the common inference service. */
const createCompletionController = (
  config: BackendConfig,
  service: ChatService,
  rag: RagService,
): RequestHandler<Record<string, string>, unknown, unknown> => async (req, res) => {
  // The deadline covers queueing, admission, upstream generation and response delivery.
  const { signal, dispose } = requestScope(res, config.timeoutMs, 'Chat request timed out');
  const enqueuedAt = performance.now();

  try {
    // Validate before entering the inference queue and allocate shared response metadata.
    const chat = parseCompletion(req.body, config);

    const writer = completionWriter(res, chat, signal);

    await service.withInferenceSlot(signal, async () => {
      const result = await completeChat(service, rag, chat, signal, enqueuedAt, writer.output);
      await writer.finish(result);
    });
  } catch (error) {
    await handleOpenaiError(error, res, signal);
  } finally {
    dispose();
  }
};

/** List or retrieve model metadata without occupying the inference queue. */
const createModelsController = (config: BackendConfig): RequestHandler<{ id?: string }> => async (req, res) => {
  // Inventory calls are read-only but still obey the request timeout and disconnect signal.
  const { signal, dispose } = requestScope(res, config.timeoutMs, 'Model inventory timed out');

  try {
    const models = await availableModels(config, signal);
    const id = req.params.id;

    // The collection endpoint exposes all statically eligible models and aliases.
    if (id === undefined) {
      res.json({ object: 'list', data: models });
    } else {
      // Resolve configured IDs and canonical provider tags, keeping profile aliases exact.
      const registered = findEntry(config, id) ?? findEmbedding(config, id);
      const match = models.find(model =>
        model.id === id ||
        (model.owned_by !== 'ai-lab' && modelName(model.id) === modelName(registered?.id ?? id)),
      );

      if (!match) {
        throw new HttpError(404, 'Model not found');
      }

      res.json(match);
    }
  } catch (error) {
    await handleOpenaiError(error, res, signal);
  } finally {
    dispose();
  }
};

export { createCompletionController, createModelsController };
