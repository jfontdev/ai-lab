import type { BackendConfig } from '../config/backend.js';
import { HttpError } from '../errors/httpError.js';
import { isRecord } from './record.js';

export interface EmbeddingInput {
  model: string;
  inputs: string[];
  dimensions?: number;
  encoding: 'float' | 'base64';
}

/** Parse bounded text batches and their OpenAI response encoding. */
const parseEmbedding = (value: unknown, config: BackendConfig): EmbeddingInput => {
  if (!isRecord(value) || Object.keys(value).some(key =>
    !['model', 'input', 'dimensions', 'encoding_format', 'user'].includes(key))) {
    throw new HttpError(400, 'Invalid embedding request fields');
  }

  if (typeof value.model !== 'string' || !value.model || /\s/.test(value.model) || value.model.length > 256) {
    throw new HttpError(400, 'Invalid embedding model');
  }

  // Token ID inputs would require a model-specific tokenizer.
  const inputs = typeof value.input === 'string' ? [value.input] : value.input;

  if (!Array.isArray(inputs) || !inputs.length || inputs.length > 16
      || !inputs.every(input => typeof input === 'string' && input.trim().length > 0)) {
    throw new HttpError(400, 'Expected one or more non-empty text inputs');
  }

  if (inputs.reduce((total, input) => total + Buffer.byteLength(input), 0) > config.promptBytes) {
    throw new HttpError(413, 'Embedding inputs are too large');
  }

  const encoding = value.encoding_format === undefined ? 'float' : value.encoding_format;

  if (encoding !== 'float' && encoding !== 'base64') {
    throw new HttpError(400, 'Invalid embedding encoding format');
  }

  if (value.dimensions !== undefined
      && (typeof value.dimensions !== 'number' || !Number.isSafeInteger(value.dimensions) || value.dimensions <= 0)) {
    throw new HttpError(400, 'Invalid embedding dimensions');
  }

  if (value.user !== undefined && typeof value.user !== 'string') {
    throw new HttpError(400, 'Invalid user field');
  }

  return { model: value.model, inputs, dimensions: value.dimensions, encoding };
};

/** Encode OpenAI base64 vectors as little-endian float32 values. */
const encodeVector = (vector: number[], encoding: EmbeddingInput['encoding']): number[] | string => {
  if (encoding === 'float') {
    return vector;
  }

  const buffer = Buffer.alloc(vector.length * 4);
  vector.forEach((value, index) => buffer.writeFloatLE(value, index * 4));

  return buffer.toString('base64');
};

export { parseEmbedding, encodeVector };
