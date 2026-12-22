import type { BackendConfig } from '../config/backend.js';
import { HttpError } from '../errors/httpError.js';
import { isRecord } from './record.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'developer';
  content: string;
}

export interface ChatCompletionInput {
  model: string;
  messages: ChatMessage[];
  stream: boolean;
  includeUsage: boolean;
  options: {
    temperature?: number;
    top_p?: number;
    stop?: string[];
    seed?: number;
    num_predict?: number;
  };
}

const supported = new Set([
  'model', 'messages', 'stream', 'stream_options', 'temperature', 'top_p',
  'stop', 'seed', 'max_tokens', 'max_completion_tokens', 'n', 'store',
]);

/** Validate the text-only Chat Completions contract before admission. */
const parseCompletion = (body: unknown, config: BackendConfig): ChatCompletionInput => {
  if (!isRecord(body)) throw new HttpError(400, 'Expected a JSON object');
  for (const key of Object.keys(body)) {
    if (!supported.has(key)) throw new HttpError(400, `Unsupported parameter: ${key}`);
  }
  if (typeof body.model !== 'string' || !body.model || /\s/.test(body.model) || body.model.length > 256) {
    throw new HttpError(400, 'Invalid model name');
  }
  if (!Array.isArray(body.messages) || !body.messages.length) {
    throw new HttpError(400, 'messages must be a non-empty array');
  }

  const messages: ChatMessage[] = body.messages.map((message: unknown) => {
    if (!isRecord(message) || Object.keys(message).some(key => key !== 'role' && key !== 'content')) {
      throw new HttpError(400, 'Unsupported message fields');
    }
    const { role, content } = message;
    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'developer') {
      throw new HttpError(400, 'Unsupported message role');
    }
    if (typeof content !== 'string') throw new HttpError(400, 'Only string message content is supported');
    return { role, content };
  });
  if (Buffer.byteLength(JSON.stringify(messages)) > config.promptBytes) {
    throw new HttpError(413, 'Messages are too large');
  }
  if (body.stream !== undefined && typeof body.stream !== 'boolean') throw new HttpError(400, 'stream must be a boolean');
  if (body.n !== undefined && body.n !== 1) throw new HttpError(400, 'Only n=1 is supported');
  if (body.store !== undefined && body.store !== false) throw new HttpError(400, 'Only store=false is supported');
  let includeUsage = false;
  if (body.stream_options !== undefined) {
    if (!body.stream || !isRecord(body.stream_options)
        || Object.keys(body.stream_options).some(key => key !== 'include_usage')
        || (body.stream_options.include_usage !== undefined && typeof body.stream_options.include_usage !== 'boolean')) {
      throw new HttpError(400, 'Invalid stream_options');
    }
    includeUsage = body.stream_options.include_usage === true;
  }

  const options: ChatCompletionInput['options'] = {};
  for (const [key, max] of [['temperature', 2], ['top_p', 1]] as const) {
    const value = body[key];
    if (value === undefined) continue;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
      throw new HttpError(400, `Invalid ${key}`);
    }
    options[key] = value;
  }
  if (body.seed !== undefined) {
    if (typeof body.seed !== 'number' || !Number.isSafeInteger(body.seed)) throw new HttpError(400, 'Invalid seed');
    options.seed = body.seed;
  }
  if (body.stop !== undefined) {
    const stop: unknown = typeof body.stop === 'string' ? [body.stop] : body.stop;
    if (!Array.isArray(stop) || !stop.length || stop.length > 4 || !stop.every(value => typeof value === 'string' && value.length)) {
      throw new HttpError(400, 'Invalid stop');
    }
    options.stop = stop;
  }
  if (body.max_tokens !== undefined && body.max_completion_tokens !== undefined && body.max_tokens !== body.max_completion_tokens) {
    throw new HttpError(400, 'Conflicting generation limits');
  }
  const limit = body.max_completion_tokens !== undefined ? body.max_completion_tokens : body.max_tokens;
  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw new HttpError(400, 'Invalid generation limit');
    options.num_predict = limit;
  }
  return { model: body.model, messages, stream: body.stream === true, includeUsage, options };
};

export { parseCompletion };
