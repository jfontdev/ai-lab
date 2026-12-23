import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { metrics } from '../dist/observability/metrics.js';
import { terminal, record, fixture, events } from './fixtures/backend.js';

describe('when serving chat requests,', () => {
  it('Given a legacy prompt, when chat completes, then the default model, native metrics and one DONE event are returned', async t => {
    const f = await fixture(t, { generate: async (req, res) => {
      res.setHeader('content-type', 'application/x-ndjson');
      const first = Buffer.from(record({ response: 'Hello ñ🌱\nsecond line', done: false }));
      // Split inside the emoji to simulate an incomplete multibyte HTTP chunk.
      const split = first.indexOf(Buffer.from('🌱')) + 1;
      res.write(first.subarray(0, split));
      await delay(5);
      res.write(first.subarray(split));
      res.end(record({ response: '!', done: false }) + JSON.stringify(terminal));
    } });
    assert.deepEqual(await (await fetch(`${f.base}/health`)).json(), { status: 'ok' });
    const response = await f.chat({ prompt: 'hello' });
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /text\/event-stream/);
    const stream = events(await response.text());

    assert.deepEqual(stream.slice(0, 2).map(e => e.data), ['Hello ñ🌱\nsecond line', '!']);
    assert.equal(stream[2].event, 'metrics');
    const result = JSON.parse(stream[2].data);

    assert.equal(result.eval_count, 16);
    assert.equal(result.generation_tps, 8);
    assert.equal(result.prefill_tps, 200);
    assert.equal(result.prompt_uncached_count, 16);
    assert.equal(result.load_duration_s, 0.5);
    assert.equal(result.total_duration_s, 2.7);
    assert.ok(result.ttft_first_s >= 0 && result.ttft_visible_s >= result.ttft_first_s);
    assert.ok(result.admission_s >= 0 && result.queue_s >= 0);
    assert.ok(Math.abs(result.request_elapsed_s - result.queue_s - result.admission_s - result.elapsed_s) < 1e-6);
    assert.equal(stream.at(-1).data, '[DONE]');
    assert.equal(stream.filter(e => e.data === '[DONE]').length, 1);
    assert.equal(f.calls[0].model, 'gemma4:e4b');
    assert.equal(f.calls[0].options.num_ctx, 4096);
  });

  it('Given an explicit model and JSON format, when thinking arrives first, then visible TTFT is measured separately', async t => {
    const f = await fixture(t, { generate: async (req, res) => {
      res.write(record({ thinking: 'hidden', done: false }));
      await delay(30);
      res.end(record({ response: 'visible\ntext', done: false }) + record(terminal));
    } });
    const response = await f.chat({ prompt: 'x', model: 'llama3', stream_format: 'json', think: false });
    const stream = events(await response.text());
    assert.deepEqual(JSON.parse(stream[0].data), { text: 'visible\ntext' });
    assert.equal(stream[0].event, 'delta');
    const result = JSON.parse(stream[1].data);
    assert.ok(result.ttft_visible_s > result.ttft_first_s);
    assert.equal(f.calls[0].model, 'llama3:latest');
    assert.equal(f.calls[0].think, false);
  });

});
