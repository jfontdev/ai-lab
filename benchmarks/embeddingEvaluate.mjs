import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultEmbeddingCatalog } from '../dist/config/embeddingCatalog.js';

const corpus = JSON.parse(await readFile(new URL('./embeddingCorpus.json', import.meta.url), 'utf8'));
const output = process.argv[2];

if (!output) {
  throw new Error('Provide an output directory');
}

await mkdir(output);

const origin = 'http://127.0.0.1:11434';
const get = async path => {
  const response = await fetch(origin + path, { signal: AbortSignal.timeout(10000) });

  if (!response.ok) {
    throw new Error(`Ollama HTTP ${response.status}`);
  }

  return response.json();
};

/** Sample host-wide memory and hardware sensors on the GEEKOM. */
const measure = async () => {
  const data = await readFile('/proc/meminfo', 'utf8');
  const fields = Object.fromEntries([...data.matchAll(/^(\w+):\s+(\d+)/gm)].map(match => [match[1], Number(match[2]) * 1024]));
  const [vram, dimm, cpu, gpu] = await Promise.all([
    '/sys/class/drm/card0/device/mem_info_vram_used',
    '/sys/class/hwmon/hwmon5/temp1_input',
    '/sys/class/hwmon/hwmon4/temp1_input',
    '/sys/class/hwmon/hwmon7/temp1_input',
  ].map(path => readFile(path, 'utf8').then(Number)));

  return { ram: fields.MemAvailable, swap: fields.SwapTotal - fields.SwapFree, vram, dimm, cpu, gpu };
};

const waitEmpty = async () => {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (!(await get('/api/ps')).models.length) {
      return;
    }

    await delay(250);
  }

  throw new Error('Model remains resident');
};

const similarity = (a, b) => {
  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }

  return dot / Math.sqrt(normA * normB);
};

const version = await get('/api/version');
const inventory = (await get('/api/tags')).models;

for (const candidate of defaultEmbeddingCatalog) {
  // One model at a time; allow the DIMM to cool before the next campaign.
  if ((await get('/api/ps')).models.length) {
    throw new Error('Competing model resident');
  }

  while ((await measure()).dimm > 44500) {
    await delay(5000);
  }

  const installed = inventory.find(model => model.name === candidate.tag);

  if (!installed || installed.digest !== candidate.digest || version.version !== candidate.runtimeVersion) {
    throw new Error('Embedding manifest or runtime mismatch');
  }

  const initial = await measure();

  if (initial.ram < 3 * 1024 ** 3) {
    throw new Error('Insufficient starting RAM');
  }

  const controller = new AbortController();
  const samples = [];
  const monitor = setInterval(async () => {
    const sample = await measure();
    samples.push(sample);

    if (sample.ram < 1024 ** 3 || sample.swap - initial.swap > 256 * 1024 ** 2
        || sample.dimm >= 55000 || sample.cpu >= 90000 || sample.gpu >= 90000) {
      controller.abort(new Error('Memory or thermal pressure'));
    }
  }, 250);

  const batches = [];
  const embed = async (input, keepAlive) => {
    controller.signal.throwIfAborted();
    const started = performance.now();

    const response = await fetch(origin + '/api/embed', {
      method: 'POST',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: candidate.tag, input, truncate: false, keep_alive: keepAlive, options: { num_ctx: 2048 } }),
    });

    if (!response.ok) {
      throw new Error(`Ollama HTTP ${response.status}`);
    }

    const result = await response.json();

    if (result.embeddings.length !== input.length || result.embeddings.some(vector =>
      vector.length !== candidate.dimension || vector.some(value => !Number.isFinite(value)))) {
      throw new Error('Invalid vector dimensions');
    }

    batches.push({
      count: input.length, clientMs: performance.now() - started,
      promptTokens: result.prompt_eval_count, loadNs: result.load_duration, totalNs: result.total_duration,
    });

    return result.embeddings;
  };

  let failure;
  let ranking = [];
  let resident = [];

  try {
    const documents = [];

    for (let i = 0; i < corpus.documents.length; i += 4) {
      documents.push(...await embed(corpus.documents.slice(i, i + 4).map(doc => candidate.documentPrefix + doc.text), '20s'));
    }

    resident = (await get('/api/ps')).models.map(model => ({
      name: model.name, size: model.size, size_vram: model.size_vram, context_length: model.context_length,
    }));

    const queries = [];

    for (let i = 0; i < corpus.queries.length; i += 4) {
      queries.push(...await embed(corpus.queries.slice(i, i + 4).map(query => candidate.queryPrefix + query.text), '20s'));
    }

    ranking = queries.map((vector, index) => {
      const ordered = documents.map((document, i) => ({
        id: corpus.documents[i].id, score: similarity(vector, document),
      })).sort((a, b) => b.score - a.score);

      return { relevant: corpus.queries[index].relevant, rank: ordered.findIndex(item => item.id === corpus.queries[index].relevant) + 1, ordered };
    });

    // Validate a conservative long input and release before the next candidate.
    await embed([candidate.documentPrefix + 'Text and code retrieval. '.repeat(70)], 0);
  } catch (error) {
    failure = error.message;
  } finally {
    clearInterval(monitor);
    await waitEmpty();
  }

  const result = {
    candidate, installed: { digest: installed.digest, size: installed.size, quantization: installed.details.quantization_level },
    version: version.version, initial, samples, resident, batches, ranking, failure,
    recallAt1: ranking.length ? ranking.filter(item => item.rank === 1).length / ranking.length : null,
    recallAt5: ranking.length ? ranking.filter(item => item.rank <= 5).length / ranking.length : null,
  };

  await writeFile(`${output}/${candidate.tag.replace(':','-')}.json`, JSON.stringify(result, null, 2));
  console.log(JSON.stringify({ model: candidate.tag, recallAt1: result.recallAt1, recallAt5: result.recallAt5, batches, resident, failure }));

  if (failure) {
    process.exitCode = 1;
    break;
  }
}
