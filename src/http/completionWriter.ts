import { randomUUID } from 'node:crypto';
import type { Response } from 'express';
import type { ChatCompletionInput } from '../domain/openaiChat.js';
import type { ToolCall } from '../domain/tools.js';
import type { ChatOutput } from '../services/chat.js';
import type { completeChat } from '../services/completion.js';
import { writeSse } from './sse.js';

/** Keep OpenAI wire state local to one response, including IDs and usage frames. */
export const completionWriter = (res: Response, chat: ChatCompletionInput, signal: AbortSignal) => {
  let model = chat.model;
  const id = `chatcmpl-${randomUUID()}`;
  const created = Math.floor(Date.now() / 1000);

  /** Frame one SSE event with stable completion metadata and await socket backpressure. */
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

  /** Record the resolved model and announce the assistant role only for streaming responses. */
  const start = async (resolved: string) => {
    model = resolved;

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

  const output: ChatOutput = {
    onStart: start,
    onText: async text => {
      if (chat.stream) {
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
  };

  /** Deliver the final usage and finish reason as a JSON response or terminal SSE frames followed by [DONE]. */
  const finish = async (result: Awaited<ReturnType<typeof completeChat>>) => {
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
  };

  return { output, finish };
};
