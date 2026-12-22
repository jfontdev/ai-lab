const { once } = require('node:events');

/**
 * Encodes a payload as a complete server-sent event.
 * @param {string} data Serialized event payload.
 * @param {string} [event] Optional event name supplied by the backend.
 * @returns {string} SSE frame terminated by a blank line.
 */
const frameSse = (data, event) => {
  // Prefix every line so generated text cannot inject an SSE field or delimiter.
  const lines = String(data).split(/\r\n|\r|\n/).map(line => `data: ${line}\n`).join('');

  return `${event ? `event: ${event}\n` : ''}${lines}\n`;
};

/**
 * Writes an SSE frame, waiting for socket capacity when necessary.
 * @param {import('node:http').ServerResponse} response HTTP response stream.
 * @param {string} data Serialized event payload.
 * @param {string|undefined} event Optional event name.
 * @param {AbortSignal} signal Shared request cancellation signal.
 * @returns {Promise<void>} Resolves when the write can continue.
 */
const writeSse = async (response, data, event, signal) => {
  signal.throwIfAborted();

  // Backpressure must pause upstream reads and respect the request deadline.
  if (!response.write(frameSse(data, event))) {
    await once(response, 'drain', { signal });
  }
};

module.exports = { frameSse, writeSse };
