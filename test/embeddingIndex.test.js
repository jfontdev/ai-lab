import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, mkdir, writeFile, rm, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import OpenAI from 'openai';
import { createApp, loadConfig } from '../dist/server.js';
import { defaultEmbeddingCatalog } from '../dist/config/embeddingCatalog.js';
import { collectCorpus, chunkDocument, sha256 } from '../dist/indexing/documents.js';
import { indexCorpus } from '../dist/indexing/indexer.js';
import { withIndexLock } from '../dist/indexing/indexLock.js';

const listen = async (server, t) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  t.after(() => {
    server.close();
    server.closeAllConnections();
  });

  return `http://127.0.0.1:${server.address().port}`;
};

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });

  return { promise, resolve };
};

describe('Embedding API', () => {
  const fixture = async (t, options = {}) => {
    const entry = {
      ...defaultEmbeddingCatalog[0],
      dimension: 3,
      weightBytes: 10,
      peakVramBytes: 10,
      estimatedRamBytes: 1,
    };
    const state = { residents: [], calls: [], chatCalls: 0 };
    const upstream = createServer(async (req, res) => {
      if (req.url === '/api/version') {
        res.end(JSON.stringify({ version: entry.runtimeVersion }));
      } else if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [
          { name: entry.tag, digest: entry.digest, size: entry.weightBytes, details: { quantization_level: entry.quantization } },
          { name: 'text:latest', size: 10 },
        ] }));
      } else if (req.url === '/api/ps') {
        res.end(JSON.stringify({ models: state.residents }));
      } else if (req.url === '/api/embed') {
        let body = '';
        for await (const chunk of req) body += chunk;
        const payload = JSON.parse(body);
        state.calls.push(payload);

        if (options.embed) {
          return options.embed(req, res, payload, state);
        }

        res.end(JSON.stringify({
          embeddings: payload.input.map(() => [0.25, 0.5, 0.75]),
          prompt_eval_count: 7,
          total_duration: 1000,
        }));
      } else if (req.url === '/api/generate') {
        state.chatCalls++;
        res.end('{"response":"hi","done":false}\n{"done":true}\n');
      } else {
        res.writeHead(404).end();
      }
    });
    const origin = await listen(upstream, t);
    const config = loadConfig({
      OLLAMA_URL: origin,
      MODEL_CATALOG_JSON: JSON.stringify({ models: [], profiles: { fast: [], balanced: [], quality: [], auto: [] } }),
      EMBEDDING_CATALOG_JSON: JSON.stringify([entry]),
      CHAT_QUEUE_LIMIT: '0',
    });
    const gateway = createServer(createApp(config, {
      getAvailableMemory: async () => 10 * 1024 ** 3,
      getAvailableVram: async () => 24 * 1024 ** 3,
    }));
    const base = await listen(gateway, t);
    const embed = (body, signal) => fetch(base + '/v1/embeddings', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: entry.id, input: 'hello', ...body }),
      signal,
    });

    return { base, entry, state, embed };
  };

  it('Given a pinned embedding model, when the official SDK submits a batch, then vectors, usage and public metadata are returned', async t => {
    const { base, entry, state } = await fixture(t);
    const sdk = new OpenAI({ baseURL: base + '/v1', apiKey: 'test', maxRetries: 0 });

    const response = await sdk.embeddings.create({ model: entry.id, input: ['a', 'b'], encoding_format: 'float' });
    assert.deepEqual(response.data.map(item => item.embedding), [[0.25, 0.5, 0.75], [0.25, 0.5, 0.75]]);
    assert.equal(response.usage.prompt_tokens, 7);
    assert.equal(state.calls[0].keep_alive, 0);
    assert.equal(state.calls[0].truncate, false);

    const model = await (await fetch(base + '/v1/models/' + entry.id)).json();
    assert.equal(model.embedding.digest, entry.digest);
    assert.equal(model.embedding.dimension, 3);
  });

  it('Given base64 encoding, when a vector is returned, then it uses little-endian float32', async t => {
    const { embed } = await fixture(t);
    const result = await (await embed({ encoding_format: 'base64' })).json();
    const bytes = Buffer.from(result.data[0].embedding, 'base64');
    assert.equal(bytes.length, 12);
    assert.equal(bytes.readFloatLE(4), 0.5);
  });

  it('Given invalid dimensions or token IDs, when embeddings are requested, then dispatch is refused; generation rejects embedding models', async t => {
    const { base, entry, state, embed } = await fixture(t);
    assert.equal((await embed({ dimensions: 2 })).status, 400);
    assert.equal((await embed({ input: [1, 2] })).status, 400);
    assert.equal((await embed({ input: 'a'.repeat(2049) })).status, 422);
    const chat = await fetch(base + '/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: entry.id, prompt: 'hi' }),
    });
    assert.equal(chat.status, 422);
    assert.equal(state.calls.length, 0);
  });

  it('Given another resident model, when embedding is requested, then no runner loads', async t => {
    const { state, embed } = await fixture(t);
    state.residents = [{ name: 'text:latest' }];
    assert.equal((await embed({})).status, 409);
    assert.equal(state.calls.length, 0);
  });

  it('Given active embedding inference, when chat arrives, then the common queue rejects concurrent loading', async t => {
    const started = deferred();
    const finish = deferred();
    const { base, embed, state } = await fixture(t, {
      embed: async (_req, res) => {
        started.resolve();
        await finish.promise;
        res.end(JSON.stringify({ embeddings: [[0.25, 0.5, 0.75]], prompt_eval_count: 2 }));
      },
    });

    const active = embed({});
    await started.promise;

    try {
      const chat = await fetch(base + '/chat', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'text:latest', prompt: 'hi' }),
      });
      assert.equal(chat.status, 429);
      assert.equal(state.chatCalls, 0);
    } finally {
      finish.resolve();
      assert.equal((await active).status, 200);
    }
  });

  it('Given malformed native vectors, when embedding completes, then the response fails and releases the shared queue', async t => {
    const { embed, base } = await fixture(t, {
      embed: (_req, res) => res.end(JSON.stringify({ embeddings: [[0, 0, 0]] })),
    });
    assert.equal((await embed({})).status, 502);
    const chat = await fetch(base + '/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'text:latest', prompt: 'hi' }),
    });
    assert.equal(chat.status, 200);
    await chat.text();
  });
});

describe('Document indexing', () => {
  it('Given an authorized corpus, when extracted twice, then IDs and source locations are deterministic and secrets and symlinks are excluded', async t => {
    const root = await mkdtemp(join(tmpdir(), 'rag-documents-'));
    t.after(() => rm(root, { recursive: true, force: true }));

    await writeFile(join(root, 'guide.md'), '# Intro\nHello\n# Setup\nHola');
    await writeFile(join(root, 'code.ts'), 'const x = 1;\n' + 'á'.repeat(900));
    await writeFile(join(root, 'secrets.txt'), 'private');
    await writeFile(join(root, '.env'), 'PRIVATE=secret');
    await writeFile(join(root, 'private.ts'), 'const api_key = "private_example_token_123";');
    await symlink('/etc/passwd', join(root, 'external.txt'));

    const first = await collectCorpus(root, [root]);
    const second = await collectCorpus(root, [root]);

    assert.deepEqual(first, second);
    assert.equal(first.documents, 2);
    assert.ok(first.chunks.every(chunk => Buffer.byteLength(chunk.text) <= 1024));
    assert.ok(first.chunks.some(chunk => chunk.source.section === 'Setup' && chunk.source.startLine === 3));
    assert.ok(first.chunks.some(chunk => chunk.source.path === 'code.ts' && chunk.source.endLine === 2));
    assert.ok(first.chunks.every(chunk => /^[0-9a-f-]{36}$/.test(chunk.id)));
    await assert.rejects(collectCorpus(root, [join(root, 'missing')]));
  });

  it('Given PDF pages, when chunking, then page numbers are preserved', () => {
    const chunks = chunkDocument('manual.pdf', sha256('pdf'), 'first page\fsecond page\f', '.pdf');
    assert.deepEqual(chunks.map(chunk => chunk.source.page), [1, 2]);
  });

  it('Given an interrupted index, when resumed, then the alias moves only after complete verification and identical reruns reuse all points', async () => {
    const identity = {
      id: 'embed', tag: 'embed:latest', digest: 'a'.repeat(64), dimension: 3,
      context: 2048, documentPrefix: '', queryPrefix: '', runtimeVersion: '1',
    };
    const chunks = Array.from({ length: 5 }, (_, i) =>
      chunkDocument(`doc-${i}.txt`, sha256(String(i)), `content ${i}`, '.txt')[0]);
    const collections = new Map();
    const aliases = new Map();
    let calls = 0;
    let fail = true;
    const gateway = {
      identity: async () => identity,
      embed: async (_identity, inputs) => {
        if (++calls === 2 && fail) throw new Error('simulated interruption');
        return inputs.map(() => [1, 0, 0]);
      },
    };
    const qdrant = {
      ensureCollection: async name => { if (!collections.has(name)) collections.set(name, new Map()); },
      retrieve: async (name, ids) => ids.filter(id => collections.get(name).has(id)).map(id => collections.get(name).get(id)),
      upsert: async (name, points) => { for (const point of points) collections.get(name).set(point.id, point); },
      count: async name => collections.get(name).size,
      aliasTarget: async alias => aliases.get(alias) ?? null,
      activate: async (alias, name) => { aliases.set(alias, name); },
    };
    const options = { alias: 'ai_lab_rag_test', model: 'embed', chunks, gateway, qdrant, signal: new AbortController().signal };

    await assert.rejects(indexCorpus(options), /interruption/);
    assert.equal(aliases.size, 0);
    fail = false;

    const resumed = await indexCorpus(options);
    assert.equal(resumed.reused, 4);
    assert.equal(resumed.inserted, 1);
    assert.equal(aliases.get(options.alias), resumed.collection);

    const repeated = await indexCorpus(options);
    assert.equal(repeated.collection, resumed.collection);
    assert.equal(repeated.inserted, 0);
    assert.equal(repeated.reused, 5);
    assert.equal(calls, 3);

    const changed = await indexCorpus({ ...options, chunks: chunks.slice(0, 4) });
    assert.notEqual(changed.collection, resumed.collection);
    assert.equal(collections.get(resumed.collection).size, 5);
    assert.equal(aliases.get(options.alias), changed.collection);
  });

  it('Given a running index operation, when another process tries the same alias, then the lock rejects it and releases on completion', async t => {
    const root = await mkdtemp(join(tmpdir(), 'rag-lock-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const started = deferred();
    const finish = deferred();
    const first = withIndexLock(root, 'ai_lab_rag_test', async () => {
      started.resolve();
      await finish.promise;
    });

    await started.promise;

    try {
      await assert.rejects(withIndexLock(root, 'ai_lab_rag_test', async () => {}), /Another indexing process/);
    } finally {
      finish.resolve();
      await first;
    }

    assert.equal(await withIndexLock(root, 'ai_lab_rag_test', async () => 'ok'), 'ok');
  });
});
