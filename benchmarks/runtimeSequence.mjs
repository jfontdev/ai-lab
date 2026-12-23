import { createListener, loadConfig } from '../dist/server.js';
import { createLlamaManagerApp } from '../dist/management/llamaManager.js';
import { llamaReference } from '../dist/config/llamaCatalog.js';
import { once } from 'node:events';
import { mkdtemp, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomBytes } from 'node:crypto';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

const [binary, artifact, output] = process.argv.slice(2);
assert.ok(binary?.startsWith('/') && artifact?.startsWith('/') && output, 'Provide pinned llama-server, GGUF, and output path');
const ps = async () => (await (await fetch('http://127.0.0.1:11434/api/ps')).json()).models;
assert.equal((await ps()).length, 0);
const dimms = [];
for (const name of await readdir('/sys/class/hwmon')) {
  const path = `/sys/class/hwmon/${name}`;
  if ((await readFile(`${path}/name`, 'utf8')).trim() === 'spd5118') dimms.push(`${path}/temp1_input`);
}
assert.ok(dimms.length);
const measure = async () => {
  const text = await readFile('/proc/meminfo', 'utf8');
  const fields = Object.fromEntries([...text.matchAll(/^(\w+):\s+(\d+)/gm)].map(match => [match[1], Number(match[2]) * 1024]));
  return { ram: fields.MemAvailable, swap: fields.SwapTotal - fields.SwapFree,
    dimm: Math.max(...await Promise.all(dimms.map(async path => Number(await readFile(path, 'utf8'))))) };
};
const initial = await measure();
assert.ok(initial.ram > 4 * 1024 ** 3 && initial.dimm < 50000);
const root = await mkdtemp(join(tmpdir(), 'gateway-sequence-'));
const token = randomBytes(32).toString('hex');
const tokenFile = join(root, 'manager-token');
await writeFile(tokenFile, token, { mode: 0o600 });
const manager = createLlamaManagerApp({ binary, runtimeVersion: llamaReference.runtimeVersion, device: 'Vulkan0', context: 4096,
  port: 18082, runnerPort: 18081, startupTimeoutMs: 120000, token,
  models: [{ name: llamaReference.tag, path: artifact, digest: llamaReference.digest, size: llamaReference.weightBytes,
    quantization: llamaReference.quantization, peakVramBytes: llamaReference.peakVramBytes, estimatedRamBytes: llamaReference.estimatedRamBytes }],
}).listen(0, '127.0.0.1');
await once(manager, 'listening');
const origin = `http://127.0.0.1:${manager.address().port}/`;
const usage = async () => (await (await fetch(origin + 'usage', { headers: { authorization: `Bearer ${token}` } })).json()).residents;
const gateway = createListener(loadConfig({ LLAMA_MANAGER_URL: origin, LLAMA_MANAGER_TOKEN_FILE: tokenFile }));
gateway.listen(0, '127.0.0.1');
await once(gateway, 'listening');
const controller = new AbortController();
const { signal } = controller;
let minimumRam = initial.ram;
let peakSwap = initial.swap;
let peakDimm = initial.dimm;
const timer = setInterval(async () => {
  try {
    const current = await measure();
    minimumRam = Math.min(minimumRam, current.ram);
    peakSwap = Math.max(peakSwap, current.swap);
    peakDimm = Math.max(peakDimm, current.dimm);
    if (minimumRam < 1024 ** 3 || peakSwap - initial.swap > 256 * 1024 ** 2 || peakDimm >= 55000) controller.abort(new Error('Memory or thermal pressure'));
  } catch (error) { controller.abort(error); }
}, 250);
const result = { initial, cases: [] };
try {
  for (const model of [llamaReference.id, 'gemma4:e2b']) {
    signal.throwIfAborted();
    assert.deepEqual(await usage(), []);
    assert.deepEqual(await ps(), []);
    const response = await fetch(`http://127.0.0.1:${gateway.address().port}/v1/chat/completions`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Name one primary color.' }], temperature: 0, seed: 42, think: false, max_completion_tokens: 16 }),
    });
    const body = await response.json();
    result.cases.push({ model, status: response.status, usage: body.usage, finish: body.choices?.[0]?.finish_reason, visible: Boolean(body.choices?.[0]?.message?.content), error: body.error });
    assert.equal(response.status, 200);
    assert.ok(body.choices?.[0]?.message?.content, 'Expected visible generated text');
    for (let attempt = 0; attempt < 30 && (await ps()).length; attempt++) await delay(1000);
    assert.deepEqual(await usage(), []);
    assert.deepEqual(await ps(), []);
  }
} catch (error) {
  result.failure = error.message;
  throw error;
} finally {
  clearInterval(timer);
  for (let attempt = 0; attempt < 30 && ((await usage()).length || (await ps()).length); attempt++) await delay(1000);
  result.resources = { minimumRam, peakSwap, peakDimm, managed: await usage(), ollama: (await ps()).map(model => model.name) };
  gateway.close();
  manager.close();
  await rm(root, { recursive: true, force: true });
  await writeFile(output, JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
}
