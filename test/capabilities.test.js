import OpenAI from 'openai';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseResponseFormat, validateStructuredOutput } from '../dist/domain/structuredOutput.js';
import { defaultCatalog } from '../dist/config/modelCatalog.js';
import { terminal, record, fixture, events } from './fixtures/backend.js';

describe('Gateway advanced capabilities', () => {
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0uAAAAAASUVORK5CYII=';
  const image = (url = `data:image/png;base64,${png}`) => ({ type: 'image_url', image_url: { url } });
  const imageMessage = { role: 'user', content: [{ type: 'text', text: 'Describe the image' }, image()] };
  const schema = {
    type: 'object',
    properties: { color: { type: 'string' } },
    required: ['color'],
    additionalProperties: false,
  };
  const responseFormat = { type: 'json_schema', json_schema: { name: 'color', strict: true, schema } };
  const tools = [{
    type: 'function',
    function: {
      name: 'get_color',
      parameters: schema,
    },
  }];
  const nativeCall = { function: { index: 0, name: 'get_color', arguments: { color: 'red' } } };
  const finish = { ...terminal, message: { role: 'assistant', content: '' } };

  const capabilityFixture = (t, options = {}) => fixture(t, {
    ...options,
    models: defaultCatalog.models.map(entry => ({
      name: entry.tag,
      digest: entry.digest,
      size: entry.weightBytes,
      details: { quantization_level: entry.quantization },
    })),
    env: { MODEL_CATALOG_JSON: undefined, OLLAMA_MAX_MODEL_BYTES: String(20 * 1024 ** 3), ...options.env },
  });

  const complete = (base, options = {}) => fetch(base + '/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: 'gemma4:e2b',
      messages: [{ role: 'user', content: 'hello' }],
      ...options,
    }),
  });

  it('uses 64K for every registered Gemma and respects smaller configured contexts', async t => {
    const { base, calls } = await capabilityFixture(t);
    const messages = [{ role: 'user', content: 'a'.repeat(5000) }];

    for (const { tag } of defaultCatalog.models) {
      const response = await complete(base, { model: tag, messages, tools });

      assert.equal(response.status, 200);
      assert.equal(calls.at(-1).options.num_ctx, 65536);
    }

    // A smaller deployment must reject the same request before inference.
    const small = await capabilityFixture(t, { env: { OLLAMA_NUM_CTX: '4096' } });
    assert.equal((await complete(small.base, { messages, tools })).status, 422);
    assert.equal(small.calls.length, 0);
  });

  it('distinguishes malformed, empty and oversized tool lists before contacting Ollama', async t => {
    const { base, routes, calls } = await capabilityFixture(t);
    const definitions = Array.from({ length: 65 }, (_, index) => ({
      type: 'function',
      function: { name: `private_function_${index}` },
    }));

    for (const [value, expected] of [
      [null, 'tools must be an array of function definitions'],
      [definitions, 'Received 65 tools. Enable at most 64 per request'],
    ]) {
      const response = await complete(base, { tools: value });
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error.message, expected);
    }
    // A single large description can exceed the budget even with one function.
    const oversized = [{ type: 'function', function: { name: 'large', description: 'x'.repeat(65536) } }];
    assert.equal((await complete(base, { tools: oversized })).status, 413);
    assert.deepEqual(routes, []);

    // A client at the limit must retain every declared function.
    const accepted = await complete(base, { tools: definitions.slice(0, 64) });
    assert.equal(accepted.status, 200);
    assert.equal(calls[0].tools.length, 64);
    assert.equal(calls[0].options.num_ctx, 65536);

    const empty = await complete(base, { tools: [] });
    assert.equal(empty.status, 200);
    assert.equal(calls[1].tools, undefined);
  });

  it('Given a local base64 image, when a vision model is selected, then Ollama receives text and native image data', async t => {
    const { base, calls } = await capabilityFixture(t);
    const response = await complete(base, { messages: [imageMessage] });

    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].messages, [{ role: 'user', content: 'Describe the image', images: [png] }]);
  });

  it('Given JPEG and WebP data URLs, when vision is requested, then both validated formats reach the provider', async t => {
    const jpeg = '/9j/4AAQSkZJRgABAQAAAAAAAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/2wBDAQMDAwQDBAgEBAgQCwkLEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBD/wAARCAABAAEDAREAAhEBAxEB/8QAFAABAAAAAAAAAAAAAAAAAAAACP/EABQQAQAAAAAAAAAAAAAAAAAAAAD/xAAVAQEBAAAAAAAAAAAAAAAAAAAHCf/EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/ADoDFU3/2Q==';
    const webp = 'UklGRjwAAABXRUJQVlA4IDAAAADQAQCdASoBAAEAAgA0JaACdLoB+AADsAD+8MQL/yC5YXXI1/8gP+QH/ID/+PIAAAA=';
    const { base, calls } = await capabilityFixture(t);

    const response = await complete(base, {
      messages: [{ role: 'user', content: [
        image('data:image/jpeg;base64,' + jpeg),
        image('data:image/webp;base64,' + webp),
      ] }],
    });

    assert.equal(response.status, 200);
    assert.deepEqual(calls[0].messages[0].images, [jpeg, webp]);
  });

  it('Given unsupported or malformed images, when requests are validated, then no provider is contacted', async t => {
    const { base, routes } = await capabilityFixture(t);

    for (const part of [
      image('https://example.invalid/photo.png'),
      image('data:image/jpeg;base64,' + png),
      image('data:image/png;base64,AAAA'),
      image('data:image/png;base64,' + 'A'.repeat(1_400_000)),
    ]) {
      const response = await complete(base, { messages: [{ role: 'user', content: [part] }] });
      assert.ok([400, 413].includes(response.status));
    }

    const tooMany = await complete(base, { messages: [{ role: 'user', content: [image(), image(), image()] }] });
    assert.equal(tooMany.status, 413);
    assert.deepEqual(routes, []);
  });

  it('Given an alias whose first model lacks vision, when an image is requested, then a capable alternative is selected', async t => {
    const catalog = structuredClone(defaultCatalog);
    catalog.models[0].capabilities = ['text'];
    catalog.models[0].structuredRequiresThinking = false;
    const { base, calls } = await capabilityFixture(t, { env: { MODEL_CATALOG_JSON: JSON.stringify(catalog) } });

    // Explicit model identity must be preserved even when the requested capability is missing.
    assert.equal((await complete(base, { messages: [imageMessage] })).status, 422);
    const response = await complete(base, { model: 'fast', messages: [imageMessage] });

    assert.equal(response.status, 200);
    assert.equal((await response.json()).model, 'gemma4:e4b');
    assert.equal(calls.length, 1);
  });

  it('Given insufficient vision workspace, when an image is requested, then memory admission rejects before generation', async t => {
    const entry = defaultCatalog.models[0];
    const { base, calls, state } = await capabilityFixture(t, {
      getAvailableVram: async () => 2 * 1024 ** 3,
    });
    state.residents = [{ name: entry.tag, digest: entry.digest }];

    assert.equal((await complete(base, { messages: [imageMessage] })).status, 503);
    assert.equal(calls.length, 0);
  });

  it('Given function definitions, when the model emits a call, then its ID and arguments are accessible to the client and usable in history', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res, payload) => {
        if (payload.messages.at(-1).role === 'tool') {
          res.end(record({ message: { content: 'red' }, done: false }) + record(finish));
        } else {
          res.end(record({ message: { content: '', thinking: 'thought', tool_calls: [nativeCall] }, done: false }) + record(finish));
        }
      },
    });

    const first = await complete(base, { tools, think: true });
    assert.equal(first.status, 200);
    const data = await first.json();
    const message = data.choices[0].message;
    const call = message.tool_calls[0];

    assert.equal(data.choices[0].finish_reason, 'tool_calls');
    assert.equal(message.content, null);
    assert.equal(message.reasoning_content, 'thought');
    assert.match(call.id, /^call_/);
    assert.deepEqual(JSON.parse(call.function.arguments), { color: 'red' });
    assert.equal(calls[0].tools[0].function.name, 'get_color');

    const followup = await complete(base, {
      tools,
      messages: [
        { role: 'user', content: 'hello' },
        message,
        { role: 'tool', tool_call_id: call.id, content: 'red' },
      ],
    });

    assert.equal(followup.status, 200);
    assert.equal((await followup.json()).choices[0].message.content, 'red');
    assert.deepEqual(calls[1].messages.at(-1), { role: 'tool', content: 'red', tool_name: 'get_color' });
    assert.deepEqual(calls[1].messages[1].tool_calls[0].function.arguments, { color: 'red' });
    assert.equal(calls[1].messages[1].thinking, 'thought');
  });

  it('Given an official SDK streaming tool request, when a function call arrives, then it receives indexed deltas and tool_calls finish reason', async t => {
    const { base } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { tool_calls: [nativeCall] }, done: false }) + record(finish)),
    });

    const client = new OpenAI({ baseURL: base + '/v1', apiKey: 'local-test', maxRetries: 0 });
    const stream = await client.chat.completions.create({
      model: 'gemma4:e2b', messages: [{ role: 'user', content: 'hello' }], tools, stream: true,
    });
    const chunks = await Array.fromAsync(stream);
    const emitted = chunks.flatMap(chunk => chunk.choices.flatMap(choice => choice.delta.tool_calls ?? []));

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0].index, 0);
    assert.equal(emitted[0].function.name, 'get_color');
    assert.equal(chunks.at(-1).choices[0].finish_reason, 'tool_calls');
  });

  it('Given an invalid tool call or history, when the API receives it, then invalid arguments and unknown IDs are rejected', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({
        message: { tool_calls: [{ function: { name: 'get_color', arguments: { color: 123 } } }] },
        done: false,
      }) + record(finish)),
    });

    assert.equal((await complete(base, { tools })).status, 502);
    assert.equal((await complete(base, { messages: [{ role: 'tool', tool_call_id: 'missing', content: 'result' }] })).status, 400);
    assert.equal((await complete(base, { tools, tool_choice: 'required' })).status, 400);
    assert.equal(calls.length, 1);
  });

  it('Given a requested JSON schema, when fragmented valid JSON completes, then only the validated result is emitted', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { content: '{"color":' }, done: false })
        + record({ message: { content: '"red"}' }, done: false }) + record(finish)),
    });

    const response = await complete(base, { response_format: responseFormat, stream: true });
    const chunks = events(await response.text()).slice(0, -1).map(event => JSON.parse(event.data));
    const visible = chunks.flatMap(chunk => chunk.choices).map(choice => choice.delta.content).filter(Boolean);

    assert.deepEqual(visible, ['{"color":"red"}']);
    assert.deepEqual(calls[0].format, schema);
  });

  it('Given a pinned runtime requiring thinking for constraints, when JSON is requested, then default thinking is enabled silently and explicit disabling is rejected', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { thinking: 'hidden', content: '{"color":"red"}' }, done: false }) + record(finish)),
    });

    const response = await complete(base, { response_format: responseFormat });
    assert.equal(response.status, 200);
    const message = (await response.json()).choices[0].message;
    assert.equal(message.content, '{"color":"red"}');
    assert.equal(message.reasoning_content, undefined);
    assert.equal(calls[0].think, true);

    const incompatible = await complete(base, { response_format: responseFormat, think: false });
    assert.equal(incompatible.status, 422);
    assert.equal(calls.length, 1);
  });

  it('Given an image with a JSON object format, when both capabilities are requested, then native inputs and output validation are combined', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { content: '{"color":"red"}' }, done: false }) + record(finish)),
    });

    const response = await complete(base, {
      messages: [imageMessage],
      response_format: { type: 'json_object' },
    });

    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse((await response.json()).choices[0].message.content), { color: 'red' });
    assert.deepEqual(calls[0].messages[0].images, [png]);
    assert.equal(calls[0].format, 'json');
    assert.equal(calls[0].think, true);
  });

  it('Given invalid generated JSON, when the response schema is checked, then invalid content is not delivered as a successful response', async t => {
    const { base } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { content: '{"color":1}' }, done: false }) + record(finish)),
    });

    assert.equal((await complete(base, { response_format: responseFormat })).status, 502);
    const stream = await complete(base, { response_format: responseFormat, stream: true });
    const frames = events(await stream.text());

    assert.ok(!frames.some(frame => frame.data === '[DONE]' || frame.data.includes('{"color":1}')));
    assert.equal(JSON.parse(frames.at(-1).data).error.type, 'server_error');
  });

  it('Given invalid or asynchronous schemas, when the request is validated, then they fail before contacting the provider', async t => {
    const { base, routes } = await capabilityFixture(t);

    for (const invalid of [{ type: 'invalid' }, { $ref: 'https://example.invalid/schema' }, { $async: true, type: 'object' }]) {
      const response = await complete(base, { response_format: { type: 'json_schema', json_schema: { name: 'bad', schema: invalid } } });
      assert.equal(response.status, 400);
    }

    assert.deepEqual(routes, []);
  });

  it('Given a schema pattern, when a long nonmatching string is validated, then validation rejects it without unbounded regex backtracking', () => {
    const format = parseResponseFormat({
      type: 'json_schema',
      json_schema: {
        name: 'pattern',
        schema: { type: 'object', properties: { text: { type: 'string', pattern: '^(a+)+$' } } },
      },
    });

    assert.throws(() => validateStructuredOutput(format, JSON.stringify({ text: 'a'.repeat(20_000) + '!' })), /does not match/);
  });

  it('Given explicit thinking, when generation emits reasoning and final text, then the channels are distinct in streaming and complete responses', async t => {
    const { base, calls } = await capabilityFixture(t, {
      generate: (_req, res) => res.end(record({ message: { thinking: 'thought' }, done: false })
        + record({ message: { content: 'answer' }, done: false }) + record(finish)),
    });

    const data = await (await complete(base, { think: true })).json();
    assert.equal(data.choices[0].message.reasoning_content, 'thought');
    assert.equal(data.choices[0].message.content, 'answer');
    assert.equal(calls[0].think, true);

    const stream = await complete(base, { think: true, stream: true });
    const chunks = events(await stream.text()).slice(0, -1).map(event => JSON.parse(event.data));
    assert.ok(chunks.some(chunk => chunk.choices[0].delta.reasoning_content === 'thought'));
    assert.ok(chunks.some(chunk => chunk.choices[0].delta.content === 'answer'));

    const hidden = await (await complete(base)).json();
    assert.equal(hidden.choices[0].message.reasoning_content, undefined);
    assert.equal(hidden.choices[0].message.content, 'answer');
  });
});
