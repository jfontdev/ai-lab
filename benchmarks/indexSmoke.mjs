import { createListener, loadConfig } from '../dist/server.js';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { mkdtemp, writeFile, mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import assert from 'node:assert/strict';
const exec = promisify(execFile);
const ps = async () => (await (await fetch('http://127.0.0.1:11434/api/ps')).json()).models;
assert.equal((await ps()).length, 0);
const qdrant = process.env.RAG_TEST_QDRANT_URL;
assert.ok(qdrant, 'Set RAG_TEST_QDRANT_URL to a fresh isolated Qdrant instance');
const qdrantOrigin = new URL(qdrant);
assert.ok(qdrantOrigin.hostname === '127.0.0.1' && qdrantOrigin.port && qdrantOrigin.port !== '6333');
const root = await mkdtemp(join(tmpdir(), 'rag-smoke-'));
const corpus = join(root, 'corpus');
await mkdir(corpus);
await writeFile(join(corpus, 'guide.md'), '# Qdrant\nVector retrieval uses cosine similarity.\n# Ollama\nOllama serves embedding models.');
await writeFile(join(corpus, 'notes.txt'), 'La autenticación usa un token Bearer.');
await writeFile(join(corpus, 'code.ts'), 'export const square = (n: number) => n * n;');
await writeFile(join(corpus, 'secrets.txt'), 'synthetic secret fixture');
// Minimal two-page text PDF, with a proper cross-reference table.
const stream = text => {
  const commands = `BT /F1 12 Tf 72 720 Td (${text}) Tj ET\n`;
  return `<< /Length ${Buffer.byteLength(commands)} >>\nstream\n${commands}endstream`;
};
const objects = [
  '<< /Type /Catalog /Pages 2 0 R >>',
  '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 4 0 R >>',
  stream('First page about retrieval.'),
  '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 7 0 R >> >> /Contents 6 0 R >>',
  stream('Second page about vector indexing.'),
  '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
];
let pdf = '%PDF-1.4\n';
const offsets = [0];
for (const [i, object] of objects.entries()) {
  offsets.push(Buffer.byteLength(pdf));
  pdf += `${i + 1} 0 obj\n${object}\nendobj\n`;
}
const xref = Buffer.byteLength(pdf);
pdf += `xref\n0 ${offsets.length}\n0000000000 65535 f \n${offsets.slice(1).map(offset => String(offset).padStart(10,'0') + ' 00000 n \n').join('')}trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
await writeFile(join(corpus, 'manual.pdf'), pdf);

const server = createListener(loadConfig({ OLLAMA_KEEP_ALIVE:'0' }));
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const gateway = `http://127.0.0.1:${server.address().port}/v1/`;

const controller = new AbortController();
const measure = async () => {
  const data = await readFile('/proc/meminfo','utf8');
  const fields = Object.fromEntries([...data.matchAll(/^(\w+):\s+(\d+)/gm)].map(match=>[match[1],Number(match[2])*1024]));
  return {ram:fields.MemAvailable,swap:fields.SwapTotal-fields.SwapFree,dimm:Number(await readFile('/sys/class/hwmon/hwmon5/temp1_input','utf8'))};
};
const initial = await measure();
let minRam = initial.ram, peakSwap = initial.swap, peakDimm = initial.dimm;
const monitor = setInterval(async () => {
  const measurement = await measure();
  minRam = Math.min(minRam, measurement.ram);
  peakSwap = Math.max(peakSwap, measurement.swap);
  peakDimm = Math.max(peakDimm, measurement.dimm);

  // Stop the indexing process if the host exceeds the campaign limits.
  if (measurement.ram < 1024 ** 3 || measurement.swap - initial.swap > 256 * 1024 ** 2 || measurement.dimm >= 55000) {
    controller.abort(new Error('Memory or thermal pressure'));
  }
},250);
const index = async () => {
  const { stdout } = await exec(process.execPath, [fileURLToPath(new URL('../dist/cli/indexDocuments.js', import.meta.url)),'--root',corpus,'--alias','ai_lab_rag_smoke'],{
    signal:controller.signal, timeout:120000,
    env:{...process.env,RAG_ALLOWED_ROOTS:JSON.stringify([corpus]),RAG_GATEWAY_URL:gateway,QDRANT_URL:qdrant,RAG_STATE_DIR:join(root,'state')},
  });
  return JSON.parse(stdout);
};
const count=async name=>(await (await fetch(qdrant+'/collections/'+name+'/points/count',{method:'POST',headers:{'content-type':'application/json'},body:'{"exact":true}'})).json()).result.count;
try {
  const first=await index();
  console.log('first',JSON.stringify(first));
  assert.equal(first.documents,4);
  assert.equal(first.chunks,6);
  assert.equal(first.inserted,6);
  assert.equal(first.skippedSecrets,1);
  assert.equal(await count(first.collection),6);
  const second=await index();
  console.log('repeat',JSON.stringify(second));
  assert.equal(second.collection,first.collection);
  assert.equal(second.inserted,0);
  assert.equal(second.reused,6);
  await writeFile(join(corpus,'notes.txt'),'La autenticación usa un token Bearer validado.');
  const third=await index();
  console.log('changed revision',JSON.stringify(third));
  assert.notEqual(third.collection,first.collection);
  assert.equal(await count(first.collection),6);
  assert.equal(await count(third.collection),6);
  const aliases=(await (await fetch(qdrant+'/aliases')).json()).result.aliases;
  assert.equal(aliases.find(a=>a.alias_name==='ai_lab_rag_smoke').collection_name,third.collection);
  assert.equal((await ps()).length,0);
  console.log(JSON.stringify({initial,minRam,peakSwap,peakDimm,residents:(await ps()).map(m=>m.name)}));
}finally{
  clearInterval(monitor);
  server.close();
  await rm(root,{recursive:true,force:true});
}
