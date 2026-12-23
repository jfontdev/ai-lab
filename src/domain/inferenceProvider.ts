import type { NativeToolCall } from './tools.js';
import type { ChatInput } from './chat.js';
import type { ChatCompletionInput } from './openaiChat.js';

export type InferenceInput = ChatInput | ChatCompletionInput;

export interface ProviderModel {
  name: string;
  digest?: unknown;
  size?: unknown;
  quantization?: unknown;
  runtimeVersion?: unknown;
  context?: unknown;
  device?: unknown;
}

export type InferenceEvent =
  | { type: 'start' }
  | { type: 'delta'; text: string; thinking: string; toolCalls?: NativeToolCall[] }
  | { type: 'done'; native: Record<string, unknown> };

export interface ResourceUsage {
  residents: string[];
}

export interface InferenceProvider {
  id: 'ollama' | 'llama.cpp';
  listModels(signal: AbortSignal): Promise<ProviderModel[]>;
  generate(model: string, chat: InferenceInput, signal: AbortSignal): AsyncIterable<InferenceEvent>;
  getUsage(signal: AbortSignal): Promise<ResourceUsage>;
  unload(modelId: string, signal: AbortSignal): Promise<void>;
}
