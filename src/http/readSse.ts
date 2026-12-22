import { HttpError } from '../errors/httpError.js';

/** Read data fields from a UTF-8 SSE stream across arbitrary HTTP chunks. */
async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<string, void, unknown> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });

  let buffer = '';
  let fields: string[] = [];
  let eventLength = 0;

  try {
    while (true) {
      const { value, done } = await reader.read();

      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

      // Collect complete lines; keep any partial UTF-8 sequence or line for the next chunk.
      let newline: number;

      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline).replace(/\r$/, '');
        buffer = buffer.slice(newline + 1);

        if (line === '') {
          if (fields.length) {
            yield fields.join('\n');
          }

          fields = [];
          eventLength = 0;
        } else if (line.startsWith('data:')) {
          const field = line.slice(5).replace(/^ /, '');
          eventLength += field.length;

          if (eventLength > 2 * 1024 ** 2) {
            throw new HttpError(502, 'llama.cpp SSE event is too large');
          }

          fields.push(field);
        }
      }

      if (buffer.length > 2 * 1024 ** 2) {
        throw new HttpError(502, 'llama.cpp SSE line is too large');
      }

      if (done) {
        if (buffer.length || fields.length) {
          throw new HttpError(502, 'Incomplete llama.cpp SSE event');
        }

        return;
      }
    }
  } finally {
    // Cancellation and early completion must release the upstream reader.
    try {
      await reader.cancel();
    } catch {
      // The fetch signal may already have closed the body.
    } finally {
      reader.releaseLock();
    }
  }
}

export { readSse };
