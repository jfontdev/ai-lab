import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { defaultCatalog } from '../dist/config/modelCatalog.js';
import { loadConfig } from '../dist/server.js';
import { fixture } from './fixtures/backend.js';

describe('Declarative model routing', () => {
  const inventory = () => defaultCatalog.models.map(entry => ({
    name: entry.tag, digest: entry.digest, size: entry.weightBytes,
    details: { quantization_level: entry.quantization },
  }));
  const routingFixture = (t, options = {}) => fixture(t, {
    ...options,
    models: options.models ?? inventory(),
    env: { MODEL_CATALOG_JSON: undefined, OLLAMA_MAX_MODEL_BYTES: String(20 * 1024 ** 3), ...options.env },
  });
  const completion = (base, model, options = {}) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hello' }], ...options }),
  });

  it('Given the reference catalogue, when profiles are requested, then their configured candidates are selected deterministically', async t => {
    const { base, calls } = await routingFixture(t);
    const list = await (await fetch(`${base}/v1/models`)).json();
    assert.deepEqual(list.data.map(model => model.id), ['gemma4:e2b', 'gemma4:e4b', 'gemma4:26b', 'fast', 'balanced', 'quality', 'auto']);
    assert.equal((await (await fetch(`${base}/v1/models/fast`)).json()).owned_by, 'ai-lab');
    for (const [profile, expected] of [['fast', 'gemma4:e2b'], ['balanced', 'gemma4:e4b'], ['quality', 'gemma4:26b'], ['auto', 'gemma4:e2b']]) {
      const response = await completion(base, profile);
      assert.equal(response.status, 200);
      assert.equal((await response.json()).model, expected);
      assert.equal(calls.at(-1).model, expected);
    }
  });

  it('Given a changed digest, when an alias is requested, then only its authorized fallback may run', async t => {
    const models = inventory();
    models[0].digest = '0'.repeat(64);
    const { base, calls } = await routingFixture(t, { models });
    assert.equal((await completion(base, 'gemma4:e2b')).status, 422);
    assert.equal(calls.length, 0);
    const result = await completion(base, 'fast');
    assert.equal(result.status, 200);
    assert.equal((await result.json()).model, 'gemma4:e4b');
    assert.equal(calls.length, 1);
    const list = await (await fetch(`${base}/v1/models`)).json();
    assert.ok(!list.data.some(model => model.id === 'gemma4:e2b'));
  });

  it('Given a resident model, when auto or another alias is requested, then the resident candidate is reused without eviction', async t => {
    const { base, calls, state } = await routingFixture(t);
    state.residents = [inventory()[1]];
    assert.equal((await (await completion(base, 'auto')).json()).model, 'gemma4:e4b');
    assert.equal((await (await completion(base, 'quality')).json()).model, 'gemma4:e4b');
    assert.equal((await completion(base, 'gemma4:26b')).status, 409);
    assert.deepEqual(calls.map(call => call.model), ['gemma4:e4b', 'gemma4:e4b']);
  });

  it('Given insufficient GPU headroom for quality, when routing runs, then memory checks allow a smaller authorized candidate', async t => {
    const { base, calls } = await routingFixture(t, { getAvailableVram: async () => 13 * 1024 ** 3 });
    assert.equal((await (await completion(base, 'quality')).json()).model, 'gemma4:e4b');
    assert.equal(calls.length, 1);
    assert.equal((await completion(base, 'auto', { max_completion_tokens: 65536 })).status, 422);
    assert.equal(calls.length, 1);
  });

  it('Given an allowlist, when routing runs, then forbidden candidates are excluded from generation', async t => {
    const { base, calls } = await routingFixture(t, { env: { OLLAMA_ALLOWED_MODELS: 'gemma4:e2b' } });
    assert.equal((await (await completion(base, 'quality')).json()).model, 'gemma4:e2b');
    assert.equal((await completion(base, 'gemma4:26b')).status, 403);
    assert.equal(calls.length, 1);
  });

  it('Given a new declared model, when the profile is changed, then the router needs no family-specific code', async t => {
    const catalog = structuredClone(defaultCatalog);
    const entry = { ...catalog.models[0], id: 'my-model', tag: 'new-family:small', digest: 'c'.repeat(64) };
    catalog.models.push(entry);
    catalog.profiles.fast = [entry.id];
    const models = [...inventory(), { name: entry.tag, size: entry.weightBytes, digest: entry.digest, details: { quantization_level: entry.quantization } }];
    const { base, calls } = await routingFixture(t, { models, env: { MODEL_CATALOG_JSON: JSON.stringify(catalog) } });
    assert.equal((await (await completion(base, 'fast')).json()).model, entry.tag);
    assert.equal((await (await completion(base, entry.id)).json()).model, entry.tag);
    assert.deepEqual(calls.map(call => call.model), [entry.tag, entry.tag]);
  });

  it('Given a model without reasoning capability, when legacy chat requests thinking, then routing rejects or selects another candidate', async t => {
    const catalog = structuredClone(defaultCatalog);
    catalog.models[0].capabilities = ['text'];
    catalog.models[0].structuredRequiresThinking = false;
    const { chat, calls } = await routingFixture(t, { env: { MODEL_CATALOG_JSON: JSON.stringify(catalog) } });
    assert.equal((await chat({ model: 'gemma4:e2b', prompt: 'hello', think: true })).status, 422);
    const result = await chat({ model: 'fast', prompt: 'hello', think: true });
    assert.equal(result.status, 200);
    await result.text();
    assert.equal(calls[0].model, 'gemma4:e4b');
  });

  it('Given an upstream generation failure, when an alias is selected, then no alternative is attempted after dispatch', async t => {
    const { base, calls } = await routingFixture(t, { generate: (_req, res) => res.writeHead(500).end() });
    assert.equal((await completion(base, 'fast')).status, 502);
    assert.equal(calls.length, 1);
  });

  it('Given a new unvalidated runtime version, when a pinned model or alias is requested, then dispatch is refused', async t => {
    const { base, calls } = await routingFixture(t, { runtimeVersion: '0.99.0' });
    assert.equal((await completion(base, 'gemma4:e2b')).status, 422);
    assert.equal((await completion(base, 'fast')).status, 422);
    assert.equal(calls.length, 0);
    const list = await (await fetch(`${base}/v1/models`)).json();
    assert.deepEqual(list.data, []);
  });

  it('Given invalid catalogue configuration, when loading settings, then startup fails', () => {
    const catalog = structuredClone(defaultCatalog);
    catalog.profiles.fast = ['missing'];
    assert.throws(() => loadConfig({ MODEL_CATALOG_JSON: JSON.stringify(catalog) }), /Invalid model profile/);
    catalog.profiles.fast = ['gemma4:e2b'];
    catalog.models[0].digest = 'invalid';
    assert.throws(() => loadConfig({ MODEL_CATALOG_JSON: JSON.stringify(catalog) }), /Invalid model catalogue/);
  });
});

describe('Reserved gateway names', () => {
  for (const id of ['rag', 'rag-fast', 'rag-auto', 'rag-balanced', 'rag-quality']) {
    it(`rejects ${id} even with retrieval disabled`, () => {
      const catalog = structuredClone(defaultCatalog);
      const old = catalog.models[0].id;
      catalog.models[0].id = id;

      for (const entries of Object.values(catalog.profiles)) {
        const index = entries.indexOf(old);
        if (index >= 0) entries[index] = id;
      }

      assert.throws(() => loadConfig({ MODEL_CATALOG_JSON: JSON.stringify(catalog) }));
    });
  }
});
