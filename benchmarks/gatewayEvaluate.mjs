import { readFile, readdir, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { performance } from 'node:perf_hooks';
import assert from 'node:assert/strict';
import { createListener, loadConfig } from '../dist/server.js';

const destination = process.argv[2];
assert.ok(destination, 'Provide a new output file');
const baseline = (await readFile(new URL('./baselines/2026-12-21-repeated/requests.jsonl', import.meta.url), 'utf8'))
  .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.model === 'gemma4:e2b' && ['cold', 'warm-same-prompt'].includes(row.case.case_id));
const ps = async () => (await (await fetch('http://127.0.0.1:11434/api/ps')).json()).models;
assert.equal((await ps()).length, 0);
const runtime = await (await fetch('http://127.0.0.1:11434/api/version')).json();
const inventory = await (await fetch('http://127.0.0.1:11434/api/tags')).json();
const model = inventory.models.find(entry => entry.name === 'gemma4:e2b');
assert.equal(model.digest, baseline[0].digest);

const dimms = [];
for (const name of await readdir('/sys/class/hwmon')) {
  const path = `/sys/class/hwmon/${name}`;
  if ((await readFile(`${path}/name`, 'utf8')).trim() === 'spd5118') dimms.push(`${path}/temp1_input`);
}
assert.ok(dimms.length);
const measure = async () => {
  const meminfo = await readFile('/proc/meminfo', 'utf8');
  const fields = Object.fromEntries([...meminfo.matchAll(/^(\w+):\s+(\d+)/gm)].map(match => [match[1], Number(match[2]) * 1024]));
  const temperatures = await Promise.all(dimms.map(async path => Number(await readFile(path, 'utf8'))));
  return { ram: fields.MemAvailable, swap: fields.SwapTotal - fields.SwapFree, dimm: Math.max(...temperatures) };
};
const initial = await measure();
assert.ok(initial.ram > 4 * 1024 ** 3 && initial.dimm < 50000);
const controller = new AbortController();
const { signal } = controller;
const config = loadConfig({ OLLAMA_KEEP_ALIVE: '10s' });
const server = createListener(config);
const events = [];
const originalInfo = console.info;
console.info = line => { events.push(JSON.parse(line)); originalInfo(line); };
let minimumRam = initial.ram;
let peakSwap = initial.swap;
let peakDimm = initial.dimm;
const timer = setInterval(async () => {
  try {
    const current = await measure();
    minimumRam = Math.min(minimumRam, current.ram);
    peakSwap = Math.max(peakSwap, current.swap);
    peakDimm = Math.max(peakDimm, current.dimm);
    if (minimumRam < 1024 ** 3 || peakSwap - initial.swap > 256 * 1024 ** 2 || peakDimm >= 55000) {
      controller.abort(new Error('Memory or thermal pressure'));
    }
  } catch (error) { controller.abort(error); }
}, 250);
const result = { runtime, model: { name: model.name, digest: model.digest, size: model.size, quantization: model.details.quantization_level }, initial, cases: [] };
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/v1/chat/completions`;
  for (const row of baseline) {
    signal.throwIfAborted();
    const before = performance.now();
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ model: row.model, messages: [{ role: 'user', content: row.case.prompt }], stream: true,
        think: false, temperature: 0, seed: 42, max_completion_tokens: row.case.num_predict }) });
    const id = response.headers.get('x-request-id');
    const text = await response.text();
    const elapsedMs = performance.now() - before;
    const inference = events.find(event => event.request_id === id && event.event === 'inference');
    const resources = events.find(event => event.request_id === id && event.event === 'inference_resources');
    const residents = await ps();
    result.cases.push({ phase: row.case.phase, status: response.status, complete: text.includes('[DONE]'), elapsedMs, baseline: {
      ttft_s: row.ttft_first_s, generation_tps: row.generation_tps, prompt_tokens: row.terminal.prompt_eval_count, completion_tokens: row.terminal.eval_count,
    }, inference, resources, residents: residents.map(({ name, size, size_vram, context_length }) => ({ name, size, size_vram, context_length })) });
    assert.equal(response.status, 200);
    assert.ok(inference && text.includes('[DONE]'));
  }
} catch (error) {
  result.failure = error.message;
  throw error;
} finally {
  clearInterval(timer);
  console.info = originalInfo;
  server.close();
  // Allow the short, explicitly configured residence to expire without evicting other work.
  for (let attempt = 0; attempt < 30 && (await ps()).length; attempt++) await delay(1000);
  result.resources = { minimumRam, peakSwap, peakDimm, residents: (await ps()).map(entry => entry.name) };
  await writeFile(destination, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
}
