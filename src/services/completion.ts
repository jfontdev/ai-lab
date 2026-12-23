import type { ChatCompletionInput } from '../domain/openaiChat.js';
import type { ChatOutput, ChatService } from './chat.js';
import { ragProfile, citeAnswer, abstention, type RagService } from './rag.js';

/** Run both retrieval and generation inside the caller's single inference slot. */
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

  await output.onText(citeAnswer(answer, retrieval.citations, result.done_reason === 'length'));
  return result;
};
