import { measure as sampleResources } from './shared/resourceMonitor.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createListener, loadConfig } from '../dist/server.js';
import { collectCorpus } from '../dist/indexing/documents.js';
import { createGatewayClient } from '../dist/indexing/gatewayClient.js';
import { createQdrantClient } from '../dist/indexing/qdrantClient.js';
import { indexCorpus } from '../dist/indexing/indexer.js';
import { abstention } from '../dist/services/rag.js';

const output = process.argv[2];
const qdrantUrl = process.env.RAG_TEST_QDRANT_URL;
assert.ok(output && qdrantUrl, 'Provide output path and an isolated Qdrant URL');
const origin = new URL(qdrantUrl);
assert.ok(origin.hostname === '127.0.0.1' && origin.port && origin.port !== '6333');
const ps = async () => (await (await fetch('http://127.0.0.1:11434/api/ps')).json()).models;
assert.equal((await ps()).length, 0);
const corpus = JSON.parse(await readFile(new URL('./embeddingCorpus.json', import.meta.url), 'utf8'));
const root = await mkdtemp(join(tmpdir(), 'rag-evaluation-'));
const alias = 'ai_lab_rag_evaluation';
const config = loadConfig({ RAG_COLLECTION_ALIAS: alias, QDRANT_URL: qdrantUrl, OLLAMA_KEEP_ALIVE: '0', RAG_SCORE_THRESHOLD: process.env.RAG_SCORE_THRESHOLD });
const server = createListener(config);
const controller = new AbortController();
const { signal } = controller;

// Discover the memory temperature sensor independently of its boot-time hwmon index.
const sensors = await readdir('/sys/class/hwmon');
const dimm = [];
for (const sensor of sensors) {
  const path = `/sys/class/hwmon/${sensor}`;
  if ((await readFile(`${path}/name`, 'utf8')).trim() === 'spd5118') dimm.push(`${path}/temp1_input`);
}
assert.ok(dimm.length);
const measure = () => sampleResources(dimm);
const initial = await measure();
let minRam = initial.ram;
let peakSwap = initial.swap;
let peakDimm = initial.dimm;
assert.ok(initial.ram > 3 * 1024 ** 3 && initial.dimm < 50000);
const monitor = setInterval(async () => {
  try {
    const current = await measure();
    minRam = Math.min(minRam, current.ram);
    peakSwap = Math.max(peakSwap, current.swap);
    peakDimm = Math.max(peakDimm, current.dimm);
    if (minRam < 1024 ** 3 || peakSwap - initial.swap > 256 * 1024 ** 2 || peakDimm >= 55000) {
      controller.abort(new Error('Memory or thermal pressure'));
    }
  } catch (error) { controller.abort(error); }
}, 250);

const results = { threshold: config.rag.threshold, initial, retrieval: [], answers: [] };
try {
  for (const doc of corpus.documents) await writeFile(join(root, `${doc.id}.txt`), doc.text);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/v1/`;
  const gateway = await createGatewayClient(base, undefined, signal);
  const qdrant = await createQdrantClient(qdrantUrl, undefined, signal);
  const chunks = (await collectCorpus(root, [root])).chunks;
  const model = config.rag.model;
  results.index = await indexCorpus({ alias, model, chunks, gateway, qdrant, signal });
  const identity = await gateway.identity(model);

  // Evaluate retrieval for the full bilingual/code corpus with the actual Qdrant search.
  for (let offset = 0; offset < corpus.queries.length; offset += 4) {
    const batch = corpus.queries.slice(offset, offset + 4);
    const vectors = await gateway.embed(identity, batch.map(query => identity.queryPrefix + query.text));
    for (const [index, query] of batch.entries()) {
      const points = await qdrant.search(results.index.collection, vectors[index], config.rag.threshold);
      results.retrieval.push({ query, hits: points.map(point => ({ path: point.payload.source.path, score: point.score })) });
    }
  }

  // Keep the historical case numbers stable. The final cases test unseen phrasing and missing facts.
  const questions = [corpus.queries[2], corpus.queries[4], corpus.queries[6],
    { text: '¿Cuál es el número de pasaporte de Ana?', relevant: null },
    { text: 'What is the current weather in Tokyo?', relevant: null },
    { text: '¿Qué herramienta permite dos directorios de trabajo con el historial compartido?', relevant: 'd9' },
    { text: 'How many hours does the Bearer token remain valid?', relevant: null },
    { text: '¿Cuántos vectores contiene la colección de Qdrant?', relevant: null },
  ];
  const selected = process.env.RAG_EVAL_CASES?.split(',').map(Number) ?? questions.map((_, index) => index);
  for (const index of selected) {
    const query = questions[index];
    assert.ok(query, 'Invalid evaluation case index');
    signal.throwIfAborted();
    const response = await fetch(base + 'chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' }, signal,
      body: JSON.stringify({ model: 'rag-fast', messages: [{ role: 'user', content: query.text }], temperature: 0, seed: 42, think: false, max_completion_tokens: 192 }),
    });
    const body = await response.json();
    const answer = body.choices?.[0]?.message?.content;
    results.answers.push({ query, status: response.status, answer, usage: body.usage, error: body.error,
      abstained: answer === abstention, citedPaths: [...(answer ?? '').matchAll(/^\[S\d+\] "(d\d+\.txt)"/gm)].map(match => match[1]) });
    // Reference checks do not establish that the generated claim is true.
    const result = results.answers.at(-1);
    result.expectedReference = response.ok && (query.relevant === null
      ? result.abstained
      : result.citedPaths.includes(`${query.relevant}.txt`));

    console.log(JSON.stringify(result));
    assert.equal((await ps()).length, 0);
  }
} catch (error) {
  results.failure = error.message;
  throw error;
} finally {
  clearInterval(monitor);
  // An aborted client may finish before the gateway's independent release check.
  for (let attempt = 0; attempt < 30 && (await ps()).length; attempt++) await delay(1000);
  results.resources = { minRam, peakSwap, peakDimm, residents: await ps() };
  await writeFile(output, JSON.stringify(results, null, 2) + '\n');
  server.close();
  await rm(root, { recursive: true, force: true });
}
