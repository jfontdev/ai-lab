import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { RequestHandler } from 'express';
import type { BackendConfig } from '../config/backend.js';
import { parseCompletion } from '../domain/openaiChat.js';
import { HttpError } from '../errors/httpError.js';
import { handleOpenaiError } from '../errors/openaiError.js';
import { writeSse } from '../http/sse.js';
import type { ChatService } from '../services/chat.js';
import { availableModels } from '../services/models.js';
import { modelName } from '../providers/ollama.js';

/** Serve both streaming and complete responses using the common inference service. */
const createCompletionController = (config: BackendConfig, service: ChatService): RequestHandler<Record<string, string>, unknown, unknown> => async (req, res) => {
  const controller = new AbortController();
  const { signal } = controller;
  const enqueuedAt = performance.now();
  const deadline = setTimeout(() => controller.abort(new HttpError(504, 'Chat request timed out')), config.timeoutMs);
  const onClose = () => {
    if (!res.writableFinished) controller.abort(new Error('Client disconnected'));
  };
  res.once('close', onClose);
  let release: (() => void) | undefined;

  try {
    const chat = parseCompletion(req.body, config);
    let model = chat.model;
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);
    const chunk = async (choices: object[], usage?: object | null) => {
      await writeSse(res, JSON.stringify({
        id, object: 'chat.completion.chunk', created, model, choices,
        ...(chat.includeUsage ? { usage: usage ?? null } : {}),
      }), undefined, signal);
    };
    let content = '';
    release = await service.acquire(signal);
    const result = await service.generate(chat, signal, enqueuedAt, {
      onStart: async resolved => {
        model = resolved;
        if (!chat.stream) return;
        res.status(200).set({
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        await chunk([{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }]);
      },
      onText: async text => {
        if (chat.stream) await chunk([{ index: 0, delta: { content: text }, finish_reason: null }]);
        else content += text;
      },
    });
    const finish_reason = result.done_reason === 'length' ? 'length' : 'stop';
    const prompt_tokens = result.prompt_eval_count;
    const completion_tokens = result.eval_count;
    const usage = prompt_tokens === null || completion_tokens === null ? null : {
      prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens,
    };

    if (chat.stream) {
      await chunk([{ index: 0, delta: {}, finish_reason }]);
      if (chat.includeUsage) await chunk([], usage);
      await writeSse(res, '[DONE]', undefined, signal);
      res.end();
    } else {
      res.json({
        id, object: 'chat.completion', created, model,
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason }],
        usage,
      });
    }
  } catch (error) {
    await handleOpenaiError(error, res, signal);
  } finally {
    clearTimeout(deadline);
    res.removeListener('close', onClose);
    if (!signal.aborted) controller.abort();
    release?.();
  }
};

/** List or retrieve model metadata without occupying the inference queue. */
const createModelsController = (config: BackendConfig): RequestHandler<{ id?: string }> => async (req, res) => {
  const controller = new AbortController();
  const { signal } = controller;
  const deadline = setTimeout(() => controller.abort(new HttpError(504, 'Model inventory timed out')), config.timeoutMs);
  const onClose = () => controller.abort();
  res.once('close', onClose);
  try {
    const models = await availableModels(config, signal);
    const id = req.params.id;
    if (id === undefined) res.json({ object: 'list', data: models });
    else {
      const match = models.find(model => modelName(model.id) === modelName(id));
      if (!match) throw new HttpError(404, 'Model not found');
      res.json(match);
    }
  } catch (error) {
    await handleOpenaiError(error, res, signal);
  } finally {
    clearTimeout(deadline);
    res.removeListener('close', onClose);
    controller.abort();
  }
};

export { createCompletionController, createModelsController };
