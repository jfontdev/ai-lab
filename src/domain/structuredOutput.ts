import { Ajv, type ValidateFunction } from 'ajv';
import { RE2 } from 're2-wasm';
import { HttpError } from '../errors/httpError.js';
import { isRecord } from './record.js';

export const MAX_SCHEMA_BYTES = 16 * 1024;
export const MAX_STRUCTURED_OUTPUT_BYTES = 256 * 1024;

// RE2 guarantees bounded-time regex matching for untrusted schema pattern constraints.
const safeRegExp = Object.assign(
  (pattern: string, flags: string) => new RE2(pattern, flags),
  { code: 'safeRegExp' },
);

export interface StructuredOutput {
  format: 'json' | Record<string, unknown>;
  validate: ValidateFunction;
}

/** Limit JSON nesting before passing external data to recursive validators. */
const withinDepth = (value: unknown, depth = 0): boolean => {
  if (depth > 32) {
    return false;
  }

  if (Array.isArray(value)) {
    return value.every(item => withinDepth(item, depth + 1));
  }

  if (isRecord(value)) {
    return Object.values(value).every(item => withinDepth(item, depth + 1));
  }

  return true;
};

/** Compile a bounded, local JSON Schema without accessing remote references. */
const compileSchema = (schema: unknown): ValidateFunction => {
  if (!isRecord(schema) || !withinDepth(schema) || Buffer.byteLength(JSON.stringify(schema)) > MAX_SCHEMA_BYTES) {
    throw new HttpError(400, 'Invalid or oversized JSON schema');
  }

  try {
    // Use a request-local validator so arbitrary client schemas cannot accumulate in a global cache.
    const ajv = new Ajv({
      strict: true,
      strictRequired: false,
      allowUnionTypes: true,
      inlineRefs: false,
      code: { regExp: safeRegExp },
    });

    const validate = ajv.compile(schema);

    // Async schemas cannot be evaluated by the synchronous result-validation path.
    if ('$async' in validate && validate.$async) {
      throw new Error('Async JSON schema is unsupported');
    }

    return validate;
  } catch {
    // Schema compilation is synchronous; unresolved references and unsupported keywords fail.
    throw new HttpError(400, 'Unsupported or invalid JSON schema');
  }
};

/**
 * Translate OpenAI response_format into a provider format and an output validator.
 *
 * @param value Untrusted request field, including an omitted or explicit text format.
 * @returns Undefined for plain text, or the validation contract for JSON generation.
 * @throws HTTP 400 for malformed formats or schemas that cannot be safely compiled.
 */
const parseResponseFormat = (value: unknown): StructuredOutput | undefined => {
  if (value === undefined) {
    return undefined;
  }

  if (!isRecord(value)) {
    throw new HttpError(400, 'Invalid response_format');
  }

  // Text is the default and needs no constrained generation.
  if (value.type === 'text' && Object.keys(value).length === 1) {
    return undefined;
  }

  if (value.type === 'json_object' && Object.keys(value).length === 1) {
    return { format: 'json', validate: compileSchema({ type: 'object' }) };
  }

  if (value.type !== 'json_schema' || !isRecord(value.json_schema)
      || Object.keys(value).some(key => key !== 'type' && key !== 'json_schema')) {
    throw new HttpError(400, 'Unsupported response_format');
  }

  const definition = value.json_schema;

  if (typeof definition.name !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(definition.name)
      || (definition.description !== undefined && typeof definition.description !== 'string')
      || (definition.strict !== undefined && typeof definition.strict !== 'boolean')
      || Object.keys(definition).some(key => !['name', 'description', 'strict', 'schema'].includes(key))
      || !isRecord(definition.schema)) {
    throw new HttpError(400, 'Invalid response JSON schema');
  }

  return {
    format: definition.schema,
    validate: compileSchema(definition.schema),
  };
};

/** Validate the final visible content before publishing it as structured output. */
const validateStructuredOutput = (output: StructuredOutput, text: string): void => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(502, 'Model returned invalid JSON');
  }

  if (!withinDepth(parsed) || !output.validate(parsed)) {
    throw new HttpError(502, 'Model output does not match the requested JSON schema');
  }
};

export { compileSchema, parseResponseFormat, validateStructuredOutput, withinDepth };
