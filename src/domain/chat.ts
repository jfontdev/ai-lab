import type { BackendConfig } from '../config/backend.js';
import { HttpError } from '../errors/httpError.js';

export interface ChatInput {
  prompt: string;
  model: string;
  format: 'text' | 'json';
  think: boolean | undefined;
}

/**
 * Validates the request before it can enter the inference queue.
 * @param body Parsed JSON request body.
 * @param config Application configuration.
 * @returns Validated chat input.
 * @throws If an input field violates the chat contract.
 */
const parseChat = (body: unknown, config: BackendConfig): ChatInput => {
  if (!body || typeof body !== 'object' || !('prompt' in body) || typeof body.prompt !== 'string' || !body.prompt.trim()) {
    throw new HttpError(400, 'Prompt is required');
  }

  // Measure UTF-8 bytes because JavaScript string length counts UTF-16 code units.
  if (Buffer.byteLength(body.prompt, 'utf8') > config.promptBytes) {
    throw new HttpError(413, 'Prompt is too large');
  }

  // Resolve the default model only when the caller omits its selection.
  const model = !('model' in body) || body.model === undefined ? config.defaultModel : body.model;
  if (typeof model !== 'string' || !model.trim() || /\s/.test(model) || model.length > 256) {
    throw new HttpError(400, 'Invalid model name');
  }

  // Preserve both legacy SSE formats; other formats require another API contract.
  const format = !('stream_format' in body) || body.stream_format === undefined ? 'text' : body.stream_format;
  if (format !== 'text' && format !== 'json') {
    throw new HttpError(400, 'Invalid stream_format');
  }

  // Leave the provider's default thinking behavior intact when the field is omitted.
  const think = 'think' in body ? body.think : undefined;
  if (think !== undefined && typeof think !== 'boolean') {
    throw new HttpError(400, 'think must be a boolean');
  }

  return { prompt: body.prompt, model, format, think };
};

export { parseChat };
