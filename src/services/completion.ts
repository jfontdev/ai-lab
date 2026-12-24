import type { ChatCompletionInput } from '../domain/openaiChat.js';
import type { ChatOutput, ChatService } from './chat.js';
import { ragProfile, citeAnswer, abstention, type RagService } from './rag.js';

/**
 * Run a completion while the caller owns the shared inference slot.
 *
 * Ordinary chat forwards deltas immediately. RAG first retrieves evidence, skips generation
 * when no passages fit and buffers generated text until source markers have been checked.
 *
 * @param service Generation service bound to the current inference queue.
 * @param rag Retrieval service sharing the same slot for query embeddings.
 * @param chat Parsed conversation with the original client-facing model ID.
 * @param signal Request lifetime shared by retrieval and generation.
 * @param enqueuedAt Monotonic start time in milliseconds, before waiting for admission.
 * @param output Delivery callbacks that must settle before the caller finishes the response.
 * @returns Completion metrics, or a stop result with unknown token counts for an empty retrieval.
 */
export const completeChat = async (
  service: ChatService,
  rag: RagService,
  chat: ChatCompletionInput,
  signal: AbortSignal,
  enqueuedAt: number,
  output: ChatOutput,
) => {
  const acquiredAt = performance.now();

  if (!ragProfile(chat.model)) {
    return service.generate(chat, signal, enqueuedAt, acquiredAt, output);
  }

  const retrieval = await rag.prepare(chat, signal);

  // Empty retrieval needs no model load or invented token counts.
  if (!retrieval.citations.length) {
    await output.onStart(chat.model);
    await output.onText(abstention);

    return { done_reason: 'stop', prompt_eval_count: null, eval_count: null };
  }

  // Buffer only RAG answers so streaming clients never receive unchecked references.
  let answer = '';
  const result = await service.generate(retrieval.chat, signal, enqueuedAt, acquiredAt, {
    onStart: () => output.onStart(chat.model),
    onText: async text => { answer += text; },
  });

  const question = chat.messages.findLast(message => message.role === 'user')?.content;
  const verified = citeAnswer(answer, retrieval.citations, result.done_reason === 'length', question);

  await output.onText(verified);
  return result;
};
