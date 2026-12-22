import { once } from 'node:events';
import type { ServerResponse } from 'node:http';

/**
 * Encodes a payload as a complete server-sent event.
 * @param data Serialized event payload.
 * @param event Optional event name supplied by the backend.
 * @returns SSE frame terminated by a blank line.
 */
const frameSse = (data: string, event?: string): string => {
  // Prefix every line so generated text cannot inject an SSE field or delimiter.
  const lines = String(data)
    .split(/\r\n|\r|\n/)
    .map(line => `data: ${line}\n`)
    .join('');

  return `${event ? `event: ${event}\n` : ''}${lines}\n`;
};

/**
 * Writes an SSE frame, waiting for socket capacity when necessary.
 * @param response HTTP response stream.
 * @param data Serialized event payload.
 * @param event Optional event name.
 * @param signal Shared request cancellation signal.
 * @returns Resolves when the write can continue.
 */
const writeSse = async (
  response: ServerResponse,
  data: string,
  event: string | undefined,
  signal: AbortSignal,
): Promise<void> => {
  // Avoid writing a frame after the request deadline or client cancellation.
  signal.throwIfAborted();

  // Backpressure must pause upstream reads and respect the request deadline.
  if (!response.write(frameSse(data, event))) {
    await once(response, 'drain', { signal });
  }
};

export { frameSse, writeSse };
