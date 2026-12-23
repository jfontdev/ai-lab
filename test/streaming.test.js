import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readNdjson } from '../dist/providers/ollama.js';
import { frameSse, writeSse } from '../dist/http/sse.js';
import { terminal, record } from './fixtures/backend.js';

describe('parsing NDJSON and framing SSE', () => {
  it('Given split UTF-8 and CRLF, when NDJSON is read, then every record is preserved including the final unterminated record', async () => {
    const values = [{ response: 'ñ🌱\nline', done: false }, { response: 'end', done: false }, terminal];
    const bytes = Buffer.from(values.map(JSON.stringify).join('\r\n'));
    const body = new ReadableStream({ start(controller) {
      for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
      controller.close();
    } });
    const parsed = [];

    for await (const item of readNdjson(body)) parsed.push(item);

    assert.deepEqual(parsed, values);
  });

  it('Given malformed or oversized input, when NDJSON is read, then parsing rejects it', async () => {
    for (const [bytes, error] of [[Uint8Array.of(0xff), /UTF-8/], [Buffer.alloc(2 * 1024 * 1024 + 1, 65), /too large/]]) {
      const body = new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close(); } });
      await assert.rejects(async () => { for await (const _ of readNdjson(body)) {} }, error);
    }
  });

  it('Given a terminal record, when iteration stops, then the reader is cancelled and unlocked', async () => {
    let cancelled = false;
    const body = new ReadableStream({ start(controller) { controller.enqueue(Buffer.from(record(terminal))); },
      cancel() { cancelled = true; } });
    for await (const item of readNdjson(body)) if (item.done) break;
    assert.equal(cancelled, true);
    assert.equal(body.locked, false);
  });

  it('Given multiline text, when SSE is framed, then each line is data and field injection is prevented', () => {
    assert.equal(frameSse('one\n\ndata: fake\r\n event: text'), 'data: one\ndata: \ndata: data: fake\ndata:  event: text\n\n');
    assert.equal(frameSse('[DONE]'), 'data: [DONE]\n\n');
  });

  it('Given a blocked socket, when an SSE write waits, then drain resumes it and cancellation removes listeners', async () => {
    const sink = new EventEmitter();
    sink.write = () => false;
    const controller = new AbortController();
    let finished = false;
    const writing = writeSse(sink, 'test', undefined, controller.signal).then(() => { finished = true; });
    await delay(5);
    assert.equal(finished, false);
    sink.emit('drain');
    await writing;
    assert.equal(finished, true);
    const blocked = writeSse(sink, 'again', undefined, controller.signal);
    controller.abort();
    await assert.rejects(blocked, { name: 'AbortError' });
    assert.equal(sink.listenerCount('drain'), 0);
  });

});
