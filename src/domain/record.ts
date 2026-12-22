/** Validates the JSON object boundary before reading its fields. */
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export { isRecord };
