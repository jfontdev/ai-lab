import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { metrics } from '../dist/observability/metrics.js';
import { ChatQueue } from '../dist/services/chatQueue.js';
import { terminal, record, fixture, events, deferred } from './fixtures/backend.js';

describe('when validating metrics, admission and request lifecycle,', () => {
  it('Given absent or zero duration fields, when metrics are normalized, then rates are null and zero counts remain valid', () => {
    const timing = { model: 'fixture', first: null, visible: null, elapsed: 0.1, queue: 0 };
    const result = metrics({ eval_count: 0, eval_duration: 0, prompt_eval_count: 10, prompt_eval_cached_count: 11 }, timing);
    assert.equal(result.eval_count, 0);
    assert.equal(result.eval_duration_s, 0);
    assert.equal(result.generation_tps, null);
    assert.equal(result.prompt_eval_cached_count, null);
    assert.equal(result.prefill_basis, 'reported-count-cache-unknown');
    assert.equal(result.prefill_tps, null);
    assert.equal(result.load_duration_s, null);
  });

  it('Given invalid, remote, oversized or conflicting models, when chat is requested, then generation is refused', async t => {
    const f = await fixture(t, { env: { CHAT_MAX_PROMPT_BYTES: '10' } });
    const invalid = [
      [{}, 400], [{ prompt: [] }, 400], [{ prompt: ' ' }, 400],
      [{ prompt: '🌱🌱🌱' }, 413], [{ prompt: 'a', model: 'bad name' }, 400],
      [{ prompt: 'a', stream_format: 'bad' }, 400], [{ prompt: 'a', think: 'true' }, 400],
      [{ prompt: 'a', model: 'unknown' }, 404], [{ prompt: 'a', model: 'oversized' }, 422],
      [{ prompt: 'a', model: 'cloud' }, 404],
    ];
    for (const [body, status] of invalid) {
      const response = await f.chat(body);
      assert.equal(response.status, status, JSON.stringify(body));
      assert.equal(typeof (await response.json()).error, 'string');
    }
    f.state.residents = [{ name: 'gemma4:e2b' }];
    assert.equal((await f.chat({ prompt: 'a' })).status, 409);
    assert.equal(f.calls.length, 0);
    f.state.residents = [{ name: 'gemma4:e4b' }];
    assert.equal((await f.chat({ prompt: 'a' })).status, 200);
    assert.equal(f.calls.length, 1);
  });

  it('Given a restricted allowlist and low RAM, when chat is requested, then admission fails before generation', async t => {
    const f = await fixture(t, { env: { OLLAMA_ALLOWED_MODELS: 'gemma4:e2b' }, getAvailableMemory: async () => 0 });
    assert.equal((await f.chat({ prompt: 'a' })).status, 403);
    assert.equal((await f.chat({ prompt: 'a', model: 'gemma4:e2b' })).status, 503);
    assert.equal(f.calls.length, 0);
  });

  it('Given malformed or oversized JSON, when chat is requested, then a JSON error is returned before Ollama', async t => {
    const f = await fixture(t, { env: { CHAT_MAX_PROMPT_BYTES: '10' } });
    for (const [body, status] of [['{bad', 400], [JSON.stringify({ prompt: 'x'.repeat(200_000) }), 413]]) {
      const response = await fetch(`${f.base}/chat`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
      assert.equal(response.status, status);
      assert.equal(typeof (await response.json()).error, 'string');
    }
    assert.equal(f.routes.length, 0);
  });

  it('Given an upstream HTTP error, when generation starts, then a JSON error is returned before SSE', async t => {
    const f = await fixture(t, { generate: (req, res) => res.writeHead(503).end('private upstream text') });
    const response = await f.chat({ prompt: 'x' });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: 'Ollama returned HTTP 503' });
  });

  for (const [name, tail] of [
  ['invalid record', '{broken\n'], ['upstream error', record({ error: 'private upstream text' })],
  ['premature EOF', ''], ['invalid fields', record({ response: 123, done: false })],
]) {
    it(`Given ${name}, when streaming fails, then an SSE error is emitted without success metrics`, async t => {
      const f = await fixture(t, { generate: (req, res) => res.end(record({ response: 'partial', done: false }) + tail) });
      const response = await f.chat({ prompt: 'x' });
      assert.equal(response.status, 200);
      const stream = events(await response.text());
      assert.equal(stream[0].data, 'partial');
      assert.equal(stream.at(-1).event, 'error');
      assert.equal(stream.some(e => e.data === '[DONE]' || e.event === 'metrics'), false);
      assert.doesNotMatch(stream.at(-1).data, /private upstream text/);
    });
  }

  it('Given an upstream deadline, when it expires before headers, then the request returns 504 and releases the slot', async t => {
    const closed = deferred();
    const f = await fixture(t, { env: { CHAT_TIMEOUT_MS: '100' }, generate: (req, res, payload) => {
      if (payload.prompt === 'stall') res.once('close', closed.resolve);
      else res.end(record(terminal));
    } });
    const response = await f.chat({ prompt: 'stall' });
    assert.equal(response.status, 504);
    await response.json();
    await closed.promise;
    const next = await f.chat({ prompt: 'ok' });
    assert.equal(next.status, 200);
    assert.equal(events(await next.text()).at(-1).data, '[DONE]');
  });

  it('Given an upstream deadline, when it expires during SSE, then an error is emitted and upstream closes', async t => {
    const closed = deferred();
    const f = await fixture(t, { env: { CHAT_TIMEOUT_MS: '150' }, generate: (req, res) => {
      res.once('close', closed.resolve);
      res.write(record({ response: 'partial', done: false }));
    } });
    const response = await f.chat({ prompt: 'stall' });
    const stream = events(await response.text());
    assert.equal(stream[0].data, 'partial');
    assert.equal(stream.at(-1).event, 'error');
    assert.equal(JSON.parse(stream.at(-1).data).error, 'Chat request timed out');
    await closed.promise;
  });

  it('Given an active chat, when the client disconnects, then upstream closes and the next request can run', async t => {
    const closed = deferred();
    const f = await fixture(t, { generate: (req, res, payload) => {
      if (payload.prompt === 'cancel') {
        res.once('close', closed.resolve);
        res.write(record({ response: 'partial', done: false }));
      } else res.end(record(terminal));
    } });
    const controller = new AbortController();
    const response = await f.chat({ prompt: 'cancel' }, controller.signal);
    const reader = response.body.getReader();
    await reader.read();
    controller.abort();
    await assert.rejects(reader.read());
    await closed.promise;
    const next = await f.chat({ prompt: 'next' });
    assert.equal(events(await next.text()).at(-1).data, '[DONE]');
  });

  it('Given a full FIFO, when a waiter cancels or capacity is exceeded, then the queue cleans up and rejects excess work', async () => {
    const queue = new ChatQueue(1);
    const controller = new AbortController();
    const release = await queue.acquire(controller.signal);
    const waiting = new AbortController();
    const pending = queue.acquire(waiting.signal);
    await assert.rejects(queue.acquire(controller.signal), { status: 429 });
    waiting.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    let started = false;
    const replacement = queue.acquire(controller.signal).then(unlock => { started = true; return unlock; });
    assert.equal(started, false);
    release();
    const unlock = await replacement;
    assert.equal(started, true);
    unlock();
  });

  it('Given simultaneous HTTP chats, when the active slot and queue are full, then excess work receives 429', async t => {
    const firstStarted = deferred();
    const finishFirst = deferred();
    const f = await fixture(t, { generate: async (req, res, payload) => {
      if (payload.prompt === 'first') {
        firstStarted.resolve();
        await finishFirst.promise;
      }
      res.end(record(terminal));
    } });
    const first = f.chat({ prompt: 'first' });
    await firstStarted.promise;
    const second = f.chat({ prompt: 'second' });

    // The second request should wait while the simulated first inference is blocked.
    await delay(40);
    assert.equal(f.calls.length, 1);
    const excess = await f.chat({ prompt: 'excess' });
    assert.equal(excess.status, 429);
    finishFirst.resolve();
    assert.equal(events(await (await first).text()).at(-1).data, '[DONE]');
    assert.equal(events(await (await second).text()).at(-1).data, '[DONE]');
    assert.deepEqual(f.calls.map(call => call.prompt), ['first', 'second']);
  });

  it('Given a queued chat, when its client disconnects, then its slot is freed without starting generation', async t => {
    const active = deferred();
    const finish = deferred();
    const f = await fixture(t, { generate: async (req, res, payload) => {
      if (payload.prompt === 'active') {
        active.resolve();
        await finish.promise;
      }
      res.end(record(terminal));
    } });
    const first = f.chat({ prompt: 'active' });
    await active.promise;
    const controller = new AbortController();
    const queued = f.chat({ prompt: 'cancel-queued' }, controller.signal);
    await delay(30);
    // Confirm the cancelled request had occupied the only waiting slot.
    const saturated = await f.chat({ prompt: 'saturated' });
    assert.equal(saturated.status, 429);
    await saturated.json();
    controller.abort();
    await assert.rejects(queued, { name: 'AbortError' });
    await delay(30);
    const replacement = f.chat({ prompt: 'replacement' });
    await delay(30);
    finish.resolve();
    await (await first).text();
    const response = await replacement;
    assert.equal(response.status, 200);
    assert.equal(events(await response.text()).at(-1).data, '[DONE]');
    assert.deepEqual(f.calls.map(call => call.prompt), ['active', 'replacement']);
  });


  it('Given low cold-load VRAM or a changed resident digest, when a model is admitted, then loading is refused', async t => {
    const f = await fixture(t, { getAvailableVram: async () => 0 });
    const cold = await f.chat({ prompt: 'a' });
    assert.equal(cold.status, 503);
    assert.match((await cold.json()).error, /GPU memory/);
    f.state.models = [{ name: 'gemma4:e4b', size: 9000, digest: 'current' }];
    f.state.residents = [{ name: 'gemma4:e4b', digest: 'old' }];
    const conflict = await f.chat({ prompt: 'a' });
    assert.equal(conflict.status, 409);
    assert.equal(f.calls.length, 0);
    f.state.residents = [{ name: 'gemma4:e4b', digest: 'current' }];
    const warm = await f.chat({ prompt: 'a' });
    assert.equal(warm.status, 200);
    assert.equal(events(await warm.text()).at(-1).data, '[DONE]');
  });
});

describe('Inference slot ownership', () => {
  it('holds the slot through asynchronous cleanup and releases it after failure', async () => {
    const queue = new ChatQueue(0);
    const signal = new AbortController().signal;
    const cleanup = deferred();
    const started = deferred();

    const first = queue.withInferenceSlot(signal, async () => {
      started.resolve();
      await cleanup.promise;
      throw new Error('simulated cleanup failure');
    });

    await started.promise;
    await assert.rejects(queue.withInferenceSlot(signal, async () => {}), /queue is full/);

    cleanup.resolve();
    await assert.rejects(first, /simulated cleanup failure/);
    assert.equal(await queue.withInferenceSlot(signal, async () => 'ready'), 'ready');
  });
});
