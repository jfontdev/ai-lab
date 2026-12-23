import type { BackendConfig } from '../config/backend.js';
import { HttpError } from '../errors/httpError.js';
import { isRecord } from './record.js';

import { parseMessages, type ChatMessage } from './openaiMessages.js';
import { parseTools, type ToolDefinition } from './tools.js';
import { parseResponseFormat, type StructuredOutput } from './structuredOutput.js';

export type { ChatMessage } from './openaiMessages.js';

export interface ChatCompletionInput {
  model: string;
  releaseAfterGeneration?: boolean;
  messages: ChatMessage[];
  stream: boolean;
  includeUsage: boolean;
  tools: ToolDefinition[];
  toolChoice: 'auto' | 'none';
  responseFormat?: StructuredOutput;
  think?: boolean;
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
  'tools', 'tool_choice', 'parallel_tool_calls', 'response_format', 'think', 'reasoning_effort',
]);

/**
 * Validate the OpenAI Chat Completions body before it can enter the inference queue.
 *
 * @param body Untrusted JSON from the request parser.
 * @param config Gateway defaults and limits applied to the conversation.
 * @returns Normalized messages, generation options and output requirements for routing.
 * @throws If the request is malformed or asks for unsupported combinations of features.
 */
const parseCompletion = (body: unknown, config: BackendConfig): ChatCompletionInput => {
  // Reject unsupported fields explicitly so clients can detect incompatible features.
  if (!isRecord(body)) {
    throw new HttpError(400, 'Expected a JSON object');
  }

  for (const key of Object.keys(body)) {
    if (!supported.has(key)) {
      throw new HttpError(400, `Unsupported parameter: ${key}`);
    }
  }

  // A completion must identify a model and supply the entire conversation.
  if (typeof body.model !== 'string' || !body.model || /\s/.test(body.model) || body.model.length > 256) {
    throw new HttpError(400, 'Invalid model name');
  }

  if (!Array.isArray(body.messages) || !body.messages.length) {
    throw new HttpError(400, 'messages must be a non-empty array');
  }

  const messages = parseMessages(body.messages);
  const tools = parseTools(body.tools, config.promptBytes);
  const responseFormat = parseResponseFormat(body.response_format);

  // The text budget includes history, tool schemas and response constraints, but not encoded image bytes.
  const textBytes = Buffer.byteLength(JSON.stringify(messages.map(({ images, ...message }) => message)))
    + (tools.length ? Buffer.byteLength(JSON.stringify(tools.map(tool => tool.function))) : 0)
    + (responseFormat ? Buffer.byteLength(JSON.stringify(responseFormat.format)) : 0);

  if (textBytes > config.promptBytes) {
    throw new HttpError(413, 'Messages are too large');
  }

  // Ollama supports automatic selection and disabling tools by omitting them.
  const toolChoice = body.tool_choice === undefined ? 'auto' : body.tool_choice;

  if (toolChoice !== 'auto' && toolChoice !== 'none') {
    throw new HttpError(400, 'Only automatic or disabled tool selection is supported');
  }

  if (body.parallel_tool_calls !== undefined && body.parallel_tool_calls !== true) {
    throw new HttpError(400, 'Disabling parallel tool calls is not supported');
  }

  if (responseFormat && tools.length && toolChoice !== 'none') {
    throw new HttpError(400, 'Structured JSON and active tool calling cannot be combined');
  }

  // The currently validated Gemma models expose boolean thinking controls.
  if (body.think !== undefined && typeof body.think !== 'boolean') {
    throw new HttpError(400, 'think must be a boolean');
  }

  if (body.reasoning_effort !== undefined && body.reasoning_effort !== 'none') {
    throw new HttpError(400, 'Named reasoning effort levels are not supported');
  }

  if (body.reasoning_effort === 'none' && body.think === true) {
    throw new HttpError(400, 'Conflicting reasoning settings');
  }

  const think = body.reasoning_effort === 'none' ? false : body.think;

  // This gateway generates one completion and keeps history on the client.
  if (body.stream !== undefined && typeof body.stream !== 'boolean') {
    throw new HttpError(400, 'stream must be a boolean');
  }

  if (body.n !== undefined && body.n !== 1) {
    throw new HttpError(400, 'Only n=1 is supported');
  }

  if (body.store !== undefined && body.store !== false) {
    throw new HttpError(400, 'Only store=false is supported');
  }

  // Usage-only chunks are opt-in and valid only for streamed completions.
  let includeUsage = false;

  if (body.stream_options !== undefined) {
    if (
      !body.stream ||
      !isRecord(body.stream_options) ||
      Object.keys(body.stream_options).some(key => key !== 'include_usage') ||
      (body.stream_options.include_usage !== undefined &&
        typeof body.stream_options.include_usage !== 'boolean')
    ) {
      throw new HttpError(400, 'Invalid stream_options');
    }

    includeUsage = body.stream_options.include_usage === true;
  }

  // Forward sampling options only when supplied, preserving Ollama defaults.
  const options: ChatCompletionInput['options'] = {};

  for (const [key, max] of [['temperature', 2], ['top_p', 1]] as const) {
    const value = body[key];

    if (value === undefined) {
      continue;
    }

    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > max) {
      throw new HttpError(400, `Invalid ${key}`);
    }

    options[key] = value;
  }

  if (body.seed !== undefined) {
    if (typeof body.seed !== 'number' || !Number.isSafeInteger(body.seed)) {
      throw new HttpError(400, 'Invalid seed');
    }

    options.seed = body.seed;
  }

  // Ollama expects an array of stop sequences, even when the client sends one string.
  if (body.stop !== undefined) {
    const stop: unknown = typeof body.stop === 'string' ? [body.stop] : body.stop;

    if (
      !Array.isArray(stop) ||
      !stop.length ||
      stop.length > 4 ||
      !stop.every(value => typeof value === 'string' && value.length)
    ) {
      throw new HttpError(400, 'Invalid stop');
    }

    options.stop = stop;
  }

  // Resolve both OpenAI token-limit names to a single native generation limit.
  if (
    body.max_tokens !== undefined &&
    body.max_completion_tokens !== undefined &&
    body.max_tokens !== body.max_completion_tokens
  ) {
    throw new HttpError(400, 'Conflicting generation limits');
  }

  const limit = body.max_completion_tokens !== undefined
    ? body.max_completion_tokens
    : body.max_tokens;

  if (limit !== undefined) {
    if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) {
      throw new HttpError(400, 'Invalid generation limit');
    }

    options.num_predict = limit;
  }

  return {
    model: body.model,
    messages,
    stream: body.stream === true,
    includeUsage,
    tools,
    toolChoice,
    responseFormat,
    think,
    options,
  };
};

export { parseCompletion };
