import { HttpError } from '../errors/httpError.js';
import { isRecord } from './record.js';
import { parseImage, MAX_IMAGE_COUNT } from './vision.js';
import { parseHistoryCall, type ToolCall } from './tools.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'developer' | 'tool';
  content: string;
  images?: string[];
  tool_calls?: ToolCall[];
  reasoning_content?: string;
  tool_call_id?: string;
  tool_name?: string;
}

/** Normalize OpenAI message parts and resolve tool-result IDs against prior assistant calls. */
const parseMessages = (value: unknown[]): ChatMessage[] => {
  const calls = new Map<string, string>();
  const resolved = new Set<string>();
  let imageCount = 0;

  return value.map((message: unknown) => {
    if (!isRecord(message)) {
      throw new HttpError(400, 'Invalid message');
    }

    const { role, content } = message;

    if (role !== 'system' && role !== 'user' && role !== 'assistant' && role !== 'developer' && role !== 'tool') {
      throw new HttpError(400, 'Unsupported message role');
    }

    const allowed = ['role', 'content'];

    if (role === 'assistant') {
      allowed.push('tool_calls', 'reasoning_content');
    }

    if (role === 'tool') {
      allowed.push('tool_call_id');
    }

    if (Object.keys(message).some(key => !allowed.includes(key))) {
      throw new HttpError(400, 'Unsupported message fields');
    }

    // Preserve an explicitly supplied assistant reasoning channel in subsequent history.
    if (message.reasoning_content !== undefined && typeof message.reasoning_content !== 'string') {
      throw new HttpError(400, 'Invalid reasoning content');
    }

    // Tool calls are associated with IDs supplied by previous completion responses.
    let toolCalls: ToolCall[] | undefined;

    if (message.tool_calls !== undefined) {
      if (!Array.isArray(message.tool_calls) || !message.tool_calls.length || message.tool_calls.length > 16) {
        throw new HttpError(400, 'Invalid assistant tool calls');
      }

      toolCalls = message.tool_calls.map(parseHistoryCall);

      for (const call of toolCalls) {
        if (calls.has(call.id)) {
          throw new HttpError(400, 'Duplicate historical tool call ID');
        }

        calls.set(call.id, call.function.name);
      }
    }

    let text = '';
    const images: string[] = [];

    if (typeof content === 'string') {
      text = content;
    } else if (role === 'assistant' && toolCalls && (content === null || content === undefined)) {
      // Assistant calls may have no visible text.
      text = '';
    } else if (Array.isArray(content) && content.length) {
      const parts: string[] = [];

      for (const part of content) {
        if (!isRecord(part)) {
          throw new HttpError(400, 'Invalid message part');
        }

        if (part.type === 'text' && typeof part.text === 'string'
            && Object.keys(part).every(key => key === 'type' || key === 'text')) {
          parts.push(part.text);
        } else if (role === 'user' && part.type === 'image_url'
            && Object.keys(part).every(key => key === 'type' || key === 'image_url')) {
          // Count images across the entire conversation before decoding each one.
          if (++imageCount > MAX_IMAGE_COUNT) {
            throw new HttpError(413, 'Too many images');
          }

          images.push(parseImage(part.image_url));
        } else {
          throw new HttpError(400, 'Unsupported message content part');
        }
      }

      text = parts.join('\n');
    } else {
      throw new HttpError(400, 'Invalid message content');
    }

    if (role === 'tool') {
      const id = message.tool_call_id;
      const name = typeof id === 'string' ? calls.get(id) : undefined;

      if (typeof id !== 'string' || !name || resolved.has(id)) {
        throw new HttpError(400, 'Tool result has no unresolved historical call');
      }

      resolved.add(id);

      // Ollama identifies tool results by function name rather than OpenAI's call ID.
      return { role, content: text, tool_call_id: id, tool_name: name };
    }

    return {
      role,
      content: text,
      ...(images.length ? { images } : {}),
      ...(toolCalls ? { tool_calls: toolCalls } : {}),
      ...(typeof message.reasoning_content === 'string' ? { reasoning_content: message.reasoning_content } : {}),
    };
  });
};

export { parseMessages };
