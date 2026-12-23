import type { RequestHandler } from 'express';
import type { BackendConfig } from '../config/backend.js';
import { parseEmbedding, encodeVector } from '../domain/embedding.js';
import { HttpError } from '../errors/httpError.js';
import { handleOpenaiError } from '../errors/openaiError.js';
import type { EmbeddingService } from '../services/embeddings.js';

/** Deliver vectors in input order with real token usage and cancellation. */
const createEmbeddingController = (
  config: BackendConfig,
  service: EmbeddingService,
): RequestHandler<Record<string, string>, unknown, unknown> => async (req, res) => {
  const controller = new AbortController();
  const { signal } = controller;

  const deadline = setTimeout(
    () => controller.abort(new HttpError(504, 'Embedding request timed out')),
    config.timeoutMs,
  );

  const onClose = () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  };

  res.once('close', onClose);

  try {
    const request = parseEmbedding(req.body, config);
    const result = await service.embed(request, signal);
    signal.throwIfAborted();

    res.json({
      object: 'list',
      model: result.model,
      model_digest: result.digest,
      model_runtime_version: result.runtimeVersion,
      data: result.vectors.map((vector, index) => ({
        object: 'embedding',
        index,
        embedding: encodeVector(vector, request.encoding),
      })),
      usage: result.promptTokens === null ? null : {
        prompt_tokens: result.promptTokens,
        total_tokens: result.promptTokens,
      },
    });
  } catch (error) {
    await handleOpenaiError(error, res, signal);
  } finally {
    clearTimeout(deadline);
    res.removeListener('close', onClose);
    controller.abort();
  }
};

export { createEmbeddingController };
