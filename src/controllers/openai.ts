import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import type { RequestHandler } from 'express';
import type { BackendConfig } from '../config/backend.js';
import type { ToolCall } from '../domain/tools.js';
import { parseCompletion } from '../domain/openaiChat.js';
import { HttpError } from '../errors/httpError.js';
import { handleOpenaiError } from '../errors/openaiError.js';
import { writeSse } from '../http/sse.js';
import type { ChatService } from '../services/chat.js';
import { availableModels } from '../services/models.js';
import { findEmbedding } from '../services/embeddings.js';
import { findEntry } from '../services/modelRouter.js';
import { ragProfile, citeAnswer, abstention, type RagService } from '../services/rag.js';
import { modelName } from '../providers/ollama.js';

/** Serve both streaming and complete responses using the common inference service. */
const createCompletionController = (
  config: BackendConfig,
  service: ChatService,
  rag: RagService,
): RequestHandler<Record<string, string>, unknown, unknown> => async (req, res) => {
  // The deadline covers queueing, admission, upstream generation and response delivery.
  const controller = new AbortController();
  const { signal } = controller;
  const enqueuedAt = performance.now();
  const deadline = setTimeout(
    () => controller.abort(new HttpError(504, 'Chat request timed out')),
    config.timeoutMs,
  );

  // A client may disconnect after the request body has already been consumed.
  const onClose = () => {
    if (!res.writableFinished) {
      controller.abort(new Error('Client disconnected'));
    }
  };
  res.once('close', onClose);

  let release: (() => void) | undefined;
  let acquiredAt = enqueuedAt;

  try {
    // Validate before entering the inference queue and allocate shared response metadata.
    const requested = parseCompletion(req.body, config);
    const isRag = ragProfile(requested.model) !== undefined;

    // Hold one slot across both RAG stages so unrelated generation cannot interleave.
    if (isRag) {
      release = await service.acquire(signal);
      acquiredAt = performance.now();
    }

    const retrieval = isRag ? await rag.prepare(requested, signal) : undefined;
    const chat = retrieval?.chat ?? requested;

    let model = requested.model;
    const id = `chatcmpl-${randomUUID()}`;
    const created = Math.floor(Date.now() / 1000);

    // Every SSE chunk reuses the completion ID and the selected model.
    const chunk = async (choices: object[], usage?: object | null) => {
      await writeSse(res, JSON.stringify({
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices,
        ...(chat.includeUsage ? { usage: usage ?? null } : {}),
      }), undefined, signal);
    };

    // Complete responses accumulate visible text; streams deliver it immediately.
    let content = '';
    let reasoning = '';
    const toolCalls: ToolCall[] = [];

    // Announce the selected model and start SSE delivery.
    const start = async (resolved: string) => {
      // Preserve the RAG alias so clients can continue the conversation.
      model = retrieval ? requested.model : resolved;

      if (!chat.stream) {
        return;
      }

      // Send headers only after Ollama accepts the request.
      res.status(200).set({
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        'X-Accel-Buffering': 'no',
      });
      res.flushHeaders();

      // The first chunk announces the assistant role before content arrives.
      await chunk([{
        index: 0,
        delta: { role: 'assistant', content: '' },
        finish_reason: null,
      }]);
    };

    // Ordinary chat requests acquire the slot here.
    if (!release) {
      release = await service.acquire(signal);
      acquiredAt = performance.now();
    }

    // Empty retrieval abstains without loading a generative model.
    const result = retrieval && !retrieval.citations.length
      ? { done_reason: 'stop', prompt_eval_count: null, eval_count: null }
      : await service.generate(chat, signal, enqueuedAt, acquiredAt, {
        onStart: start,
        onText: async text => {
          if (chat.stream && !retrieval) {
            // Await the SSE write to preserve backpressure through the inference service.
            await chunk([{
              index: 0,
              delta: { content: text },
              finish_reason: null,
            }]);
          } else {
            content += text;
          }
        },
        onThinking: async text => {
          // Only explicit thinking requests expose the separate reasoning extension.
          if (chat.think !== true) {
            return;
          }

          if (chat.stream) {
            await chunk([{
              index: 0,
              delta: { reasoning_content: text },
              finish_reason: null,
            }]);
          } else {
            reasoning += text;
          }
        },
        onToolCall: async native => {
          // Generate a stable public call ID and serialize native argument objects as OpenAI expects.
          const call: ToolCall = {
            id: `call_${randomUUID()}`,
            type: 'function',
            function: {
              name: native.name,
              arguments: JSON.stringify(native.arguments),
            },
          };

          const index = toolCalls.length;
          toolCalls.push(call);

          if (chat.stream) {
            await chunk([{
              index: 0,
              delta: { tool_calls: [{ index, ...call }] },
              finish_reason: null,
            }]);
          }
        },
      });

    if (retrieval) {
      // Buffer RAG answers until source references can be checked, including SSE clients.
      content = retrieval.citations.length ? citeAnswer(content, retrieval.citations, result.done_reason === 'length') : abstention;

      if (chat.stream) {
        if (!retrieval.citations.length) {
          await start(requested.model);
        }
        await chunk([{ index: 0, delta: { content }, finish_reason: null }]);
      }
    }

    // Convert the provider's final reason and native token counters into OpenAI usage.
    const finish_reason = result.done_reason === 'tool_calls'
      ? 'tool_calls'
      : result.done_reason === 'length' ? 'length' : 'stop';
    const prompt_tokens = result.prompt_eval_count;
    const completion_tokens = result.eval_count;
    const usage = prompt_tokens === null || completion_tokens === null
      ? null
      : {
          prompt_tokens,
          completion_tokens,
          total_tokens: prompt_tokens + completion_tokens,
        };

    if (chat.stream) {
      // Terminate choices before the optional usage-only chunk and completion marker.
      await chunk([{ index: 0, delta: {}, finish_reason }]);

      if (chat.includeUsage) {
        await chunk([], usage);
      }

      await writeSse(res, '[DONE]', undefined, signal);
      res.end();
    } else {
      res.json({
        id,
        object: 'chat.completion',
        created,
        model,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: toolCalls.length && !content ? null : content,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
          },
          finish_reason,
        }],
        usage,
      });
    }
  } catch (error) {
    await handleOpenaiError(error, res, signal);
  } finally {
    // Release upstream resources and listeners before handing the queue slot to another request.
    clearTimeout(deadline);
    res.removeListener('close', onClose);

    if (!signal.aborted) {
      controller.abort();
    }

    release?.();
  }
};

/** List or retrieve model metadata without occupying the inference queue. */
const createModelsController = (config: BackendConfig): RequestHandler<{ id?: string }> => async (req, res) => {
  // Inventory calls are read-only but still obey the request timeout and disconnect signal.
  const controller = new AbortController();
  const { signal } = controller;

  const deadline = setTimeout(
    () => controller.abort(new HttpError(504, 'Model inventory timed out')),
    config.timeoutMs,
  );

  const onClose = () => controller.abort();
  res.once('close', onClose);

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
    // Inventory does not own a queue slot, but its HTTP resources still need cleanup.
    clearTimeout(deadline);
    res.removeListener('close', onClose);
    controller.abort();
  }
};

export { createCompletionController, createModelsController };
