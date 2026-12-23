import { collectionPrefix } from '../dist/domain/vectorSpace.js';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createApp, loadConfig } from '../dist/server.js';
import { defaultCatalog } from '../dist/config/modelCatalog.js';
import { defaultEmbeddingCatalog } from '../dist/config/embeddingCatalog.js';
import { sha256 } from '../dist/indexing/documents.js';
import { abstention, citeAnswer, prepareContext } from '../dist/services/rag.js';
import { parseCompletion } from '../dist/domain/openaiChat.js';

const listen = async (server, t) => {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
};

const fixture = async (t, options = {}) => {
  const entry = defaultEmbeddingCatalog[0];
  const generation = defaultCatalog.models[0];
  const revision = 'a'.repeat(64);
  const collection = collectionPrefix('ai_lab_rag', options.indexModel ?? entry, entry.validatedContext) + revision;
  const text = 'La API utiliza un token Bearer.';
  const calls = [];
  let residents = [];

  const upstream = await listen(createServer(async (req, res) => {
    if (req.url === '/api/version') return res.end(JSON.stringify({version: entry.runtimeVersion}));
    if (req.url === '/api/tags') return res.end(JSON.stringify({models: [entry, generation].map(model => ({
      name: model.tag, digest: model.digest, size: model.weightBytes, details: {quantization_level: model.quantization},
    }))}));
    if (req.url === '/api/ps') {
      const current = residents;
      residents = [];
      calls.push(current.length ? 'resident' : 'empty');
      return res.end(JSON.stringify({models: current}));
    }

    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());

    if (req.url === '/api/embed') {
      calls.push('embed');
      assert.equal(body.keep_alive, 0);
      assert.ok(body.input[0].startsWith(entry.queryPrefix));
      residents = [{name: entry.tag}];
      return res.end(JSON.stringify({embeddings: [Array(entry.dimension).fill(0.1)]}));
    }

    assert.equal(req.url, '/api/chat');
    calls.push('generate');
    assert.equal(residents.length, 0);
    assert.equal(body.keep_alive, '0');
    assert.equal(body.think, false);
    assert.equal(body.tools, undefined);
    assert.match(body.messages[0].content, /token Bearer/);
    res.end(JSON.stringify({message: {content: options.answer ?? 'Usa un token Bearer [S1].'}, done: false}) + '\n' + JSON.stringify({done: true, done_reason: 'stop', message: {content: ''}}) + '\n');
  }), t);

  const qdrant = await listen(createServer((req, res) => {
    if (req.url === '/aliases') return res.end(JSON.stringify({status: 'ok', result: {aliases: [{alias_name: 'ai_lab_rag', collection_name: options.mismatch ? 'other' : collection}]}}));
    assert.equal(req.url, `/collections/${collection}/points/query`);
    calls.push('retrieve');
    assert.equal(residents.length, 0);
    const payload = {text, contentHash: sha256(text), embeddingDigest: entry.digest, embeddingDimension: entry.dimension, revision,
      source: {path: 'manual.pdf', page: 2, section: 'Auth', startLine: 3, endLine: 4}};
    res.end(JSON.stringify({status: 'ok', result: {points: options.empty ? [] : [{id: 'p1', score: 0.9, payload}]}}));
  }), t);

  const config = loadConfig({OLLAMA_URL: upstream, QDRANT_URL: qdrant, RAG_COLLECTION_ALIAS: 'ai_lab_rag', CHAT_QUEUE_LIMIT: '0'});
  const base = await listen(createServer(createApp(config, {getAvailableMemory: async () => 10 * 1024 ** 3, getAvailableVram: async () => 24 * 1024 ** 3})), t);
  const complete = (stream = false, extra = {}) => fetch(base + '/v1/chat/completions', {method: 'POST', headers: {'content-type': 'application/json'},
    body: JSON.stringify({model: 'rag-fast', messages: [{role: 'user', content: '¿Cómo autentico?'}], stream, ...extra})});
  return {complete, calls, base};
};

describe('Conversational RAG', () => {
  it('Given a published library, when requesting RAG, then embedding release precedes retrieval and generation, with verified citations', async t => {
    const {complete, calls, base} = await fixture(t);
    const response = await complete();
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.match(data.choices[0].message.content, /\[S1\] "manual.pdf", page 2, section "Auth", lines 3–4/);
    assert.equal(data.model, 'rag-fast');
    assert.deepEqual(calls.filter(call => ['embed', 'retrieve', 'generate'].includes(call)), ['embed', 'retrieve', 'generate']);
    const inventory = await (await fetch(base + '/v1/models')).json();
    assert.ok(inventory.data.some(model => model.id === 'rag-fast'));
  });

  it('accepts OpenWebUI tool definitions without forwarding them to the RAG model', async t => {
    const {complete} = await fixture(t);
    const tools = Array.from({length: 26}, (_, index) => ({
      type: 'function',
      function: {name: `builtin_${index}`},
    }));

    const response = await complete(true, {tools});

    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.match(stream, /manual.pdf/);
    assert.ok(!stream.includes('tool_calls'));
  });

  it('rejects actual tool history before embedding the question', async t => {
    const {complete, calls} = await fixture(t);
    const messages = [
      {role: 'assistant', content: null, tool_calls: [
        {id: 'call_1', type: 'function', function: {name: 'clock', arguments: '{}'}},
      ]},
      {role: 'tool', tool_call_id: 'call_1', content: '12:00'},
      {role: 'user', content: '¿Cómo autentico?'},
    ];

    const response = await complete(false, {messages});

    assert.equal(response.status, 422);
    assert.deepEqual(calls, []);
  });

  it('Given no relevant passages, when streaming, then abstain without generation', async t => {
    const {complete, calls} = await fixture(t, {empty: true});
    const response = await complete(true);
    assert.equal(response.status, 200);
    const stream = await response.text();
    assert.ok(stream.includes(abstention));
    assert.ok(stream.includes('[DONE]'));
    assert.ok(!calls.includes('generate'));
  });

  it('Given a cited refusal, when streaming, then omit the misleading source from case 7', async t => {
    const answer = 'No hay información disponible sobre cuántos vectores contiene la colección de Qdrant [S1].';
    const {complete} = await fixture(t, {answer});

    const stream = await (await complete(true)).text();

    assert.ok(stream.includes(abstention));
    assert.ok(!stream.includes('[S1]'));
    assert.ok(!stream.includes('manual.pdf'));
  });

  it('distinguishes missing evidence from supported negative facts', () => {
    const sources = [{id: 1, path: 'manual.md', startLine: 1, endLine: 2}];

    assert.equal(citeAnswer('There is no information about the duration [S1].', sources), abstention);
    assert.equal(citeAnswer('INSUFFICIENT_EVIDENCE [S1]', sources), abstention);
    assert.match(citeAnswer('No hay acceso público [S1].', sources), /manual.md/);
  });

  it('checks the number and unit of a direct count against the cited source', () => {
    const sources = [{id: 1, path: 'guide.md', text: 'Cada vector tiene 768 dimensiones. Up to 64 tools.'}];
    const answer = 'Cada vector tiene 768 dimensiones [S1].';

    assert.equal(citeAnswer(answer, sources, false, '¿Cuántos vectores contiene?'), abstention);
    assert.match(citeAnswer(answer, sources, false, '¿Cuántas dimensiones tiene?'), /guide.md/);
    assert.equal(citeAnswer('768 tools [S1]', sources, false, 'How many tools?'), abstention);
    assert.match(citeAnswer('**64** tools [S1]', sources, false, 'How many tools?'), /guide.md/);
  });

  it('Given a hallucinated citation, when streaming, then withhold the unverified answer', async t => {
    const {complete} = await fixture(t, {answer: 'Fake claim [S99]'});
    const stream = await (await complete(true)).text();
    assert.ok(stream.includes(abstention));
    assert.ok(!stream.includes('Fake claim'));
  });

  it('Given an incompatible collection, when requesting RAG, then fail before inference', async t => {
    const {complete, calls} = await fixture(t, {mismatch: true});
    assert.equal((await complete()).status, 503);
    assert.ok(!calls.includes('embed'));
  });

  it('Given a small context, when fitting passages, then omit oversized sources and abstain on missing references', () => {
    const config = loadConfig({OLLAMA_NUM_CTX: '1024'});
    const chat = parseCompletion({model: 'rag', messages: [{role: 'user', content: 'Question'}]}, config);
    const source = {id: 1, path: 'file.ts', startLine: 1, endLine: 2, text: 'a'.repeat(2000)};
    assert.equal(prepareContext(chat, [source], config).citations.length, 0);
    assert.equal(citeAnswer('Unsupported answer', [source]), abstention);
  });
});

describe('Published vector space and citation integrity', () => {
  it('rejects a changed query prefix before embedding the question', async t => {
    const indexModel = { ...defaultEmbeddingCatalog[0], queryPrefix: 'different: ' };
    const { complete, calls } = await fixture(t, { indexModel });

    assert.equal((await complete()).status, 503);
    assert.deepEqual(calls, []);
  });

  it('abstains on malformed references alongside a valid citation', () => {
    const sources = [{ id: 1, path: 'example.md', startLine: 1, endLine: 2 }];
    assert.equal(citeAnswer('Claim [S1] [Sx]', sources), abstention);
  });
});
