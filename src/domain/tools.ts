import { HttpError } from '../errors/httpError.js';
import { isRecord } from './record.js';
import { compileSchema, withinDepth } from './structuredOutput.js';
import type { ValidateFunction } from 'ajv';

export interface ToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
  };
  validate: ValidateFunction;
}

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

export interface NativeToolCall {
  name: string;
  arguments: Record<string, unknown>;
}

/** Accept the same bounded function identifier in tool definitions and calls. */
const validName = (value: unknown): value is string =>
  typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

/** Decode serialized arguments or accept an existing object. Return undefined for malformed, non-object or excessively nested input. */
const parseArguments = (value: unknown): Record<string, unknown> | undefined => {
  let parsed: unknown = value;

  if (typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch {
      return undefined;
    }
  }

  return isRecord(parsed) && withinDepth(parsed) ? parsed : undefined;
};

const maxToolDefinitions = 64;

/**
 * Check the tool budget before compiling any caller-supplied schemas.
 *
 * @param value Optional tools field from a Chat Completions request.
 * @param promptBytes Total prompt budget, including the tool list.
 * @returns Validated definitions, or an empty list for omitted or empty tools.
 * @throws HTTP 413 when definitions alone exceed the prompt budget.
 * @throws HTTP 400 for malformed definitions, duplicate names or an invalid list size.
 */
const parseTools = (value: unknown, promptBytes: number): ToolDefinition[] => {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(400, 'tools must be an array of function definitions');
  }

  // Report only the count. Tool names and schemas may contain private information.
  if (value.length > maxToolDefinitions) {
    throw new HttpError(400, `Received ${value.length} tools. Enable at most ${maxToolDefinitions} per request`);
  }

  // Reject oversized lists before compiling any of the parameter schemas.
  if (value.length && Buffer.byteLength(JSON.stringify(value)) > promptBytes) {
    throw new HttpError(413, 'Tool definitions are too large');
  }

  const names = new Set<string>();

  return value.map((tool: unknown) => {
    if (!isRecord(tool) || tool.type !== 'function' || !isRecord(tool.function)
        || Object.keys(tool).some(key => key !== 'type' && key !== 'function')) {
      throw new HttpError(400, 'Only function tools are supported');
    }

    const definition = tool.function;

    if (!validName(definition.name) || names.has(definition.name)
        || (definition.description !== undefined && typeof definition.description !== 'string')
        || (definition.strict !== undefined && typeof definition.strict !== 'boolean')
        || Object.keys(definition).some(key => !['name', 'description', 'strict', 'parameters'].includes(key))) {
      throw new HttpError(400, 'Invalid or duplicate function definition');
    }

    names.add(definition.name);

    // Empty definitions describe functions with no specified arguments.
    const parameters = definition.parameters === undefined ? { type: 'object' } : definition.parameters;

    if (!isRecord(parameters)) {
      throw new HttpError(400, 'Invalid function parameters');
    }

    const validate = compileSchema(parameters);

    return {
      type: 'function',
      function: {
        name: definition.name,
        ...(definition.description === undefined ? {} : { description: definition.description }),
        ...(definition.strict === undefined ? {} : { strict: definition.strict }),
        parameters,
      },
      validate,
    };
  });
};

/** Parse a historical assistant call and keep its client-visible ID intact. */
const parseHistoryCall = (value: unknown): ToolCall => {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id || value.id.length > 256
      || value.type !== 'function' || !isRecord(value.function)
      || !validName(value.function.name) || typeof value.function.arguments !== 'string'
      || !parseArguments(value.function.arguments)) {
    throw new HttpError(400, 'Invalid historical tool call');
  }

  return {
    id: value.id,
    type: 'function',
    function: { name: value.function.name, arguments: value.function.arguments },
  };
};

/** Validate a complete native function call before exposing it to clients. */
const parseNativeCalls = (value: unknown): NativeToolCall[] => {
  if (value === undefined || value === null) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new HttpError(502, 'Invalid provider tool calls');
  }

  return value.map((call: unknown) => {
    if (!isRecord(call) || !isRecord(call.function) || !validName(call.function.name)) {
      throw new HttpError(502, 'Invalid provider tool call');
    }

    const args = parseArguments(call.function.arguments);

    if (!args) {
      throw new HttpError(502, 'Invalid provider tool arguments');
    }

    return { name: call.function.name, arguments: args };
  });
};

export { parseTools, parseHistoryCall, parseNativeCalls };
