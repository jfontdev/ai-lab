import type { InferenceInput } from './inferenceProvider.js';
import type { Capability } from './modelCatalog.js';
import { IMAGE_TOKEN_RESERVE, IMAGE_RAM_RESERVE, IMAGE_VRAM_RESERVE } from './vision.js';

/** Derive requested capabilities from validated conversation content. */
const requestedCapabilities = (chat: InferenceInput): Capability[] => {
  const capabilities: Capability[] = ['text'];

  if (chat.think === true || ('messages' in chat && chat.messages.some(message => message.reasoning_content))) {
    capabilities.push('reasoning');
  }

  if ('messages' in chat) {
    if (chat.messages.some(message => message.images?.length)) {
      capabilities.push('vision');
    }

    if (chat.tools.length || chat.messages.some(message => message.tool_calls?.length || message.role === 'tool')) {
      capabilities.push('tools');
    }

    if (chat.responseFormat) {
      capabilities.push('structured');
    }
  }

  return capabilities;
};

/** Reserve context for text, tool metadata, schema constraints and image embeddings. */
const estimateInput = (chat: InferenceInput): number => {
  if (!('messages' in chat)) {
    return Buffer.byteLength(chat.prompt);
  }

  const messages = chat.messages.reduce((total, message) => {
    const { images, ...text } = message;

    // Encoded image bytes are not tokens; reserve an estimated embedding budget instead.
    return total + Buffer.byteLength(JSON.stringify(text)) + 32 + (images?.length ?? 0) * IMAGE_TOKEN_RESERVE;
  }, 0);

  const tools = chat.tools.length ? Buffer.byteLength(JSON.stringify(chat.tools.map(tool => tool.function))) : 0;
  const schema = chat.responseFormat ? Buffer.byteLength(JSON.stringify(chat.responseFormat.format)) : 0;

  return messages + tools + schema;
};

/** Reserve additional memory for vision independently of the text-only benchmark. */
const capabilityMemory = (chat: InferenceInput): { ram: number; vram: number } => {
  const count = 'messages' in chat
    ? chat.messages.reduce((total, message) => total + (message.images?.length ?? 0), 0)
    : 0;

  return {
    ram: count * IMAGE_RAM_RESERVE,
    vram: count * IMAGE_VRAM_RESERVE,
  };
};

export { requestedCapabilities, estimateInput, capabilityMemory };
