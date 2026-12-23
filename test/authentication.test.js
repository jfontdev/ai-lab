import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import https from 'node:https';
import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { createListener, loadConfig } from '../dist/server.js';
import { listen, fixture, events } from './fixtures/backend.js';

/**
 * Creates disposable credentials for authentication and TLS tests.
 * @param {import('node:test').TestContext} t Test context.
 * @returns {Promise<Object>} Temporary token and certificate paths.
 */
const securityFixture = async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'ai-lab-security-'));
  t.after(() => rm(directory, { recursive: true, force: true }));

  const token = 'test-token-abcdefghijklmnopqrstuvwxyz-0123456789';
  const tokenFile = join(directory, 'token');
  const certFile = join(directory, 'cert.pem');
  const keyFile = join(directory, 'test.key');

  await writeFile(tokenFile, `${token}\n`, { mode: 0o600 });

  return { token, tokenFile, certFile, keyFile };
};

/**
 * Issues a local HTTPS request with the supplied trust anchor.
 * @param {number} port Test server port.
 * @param {Buffer} [ca] Trusted test certificate.
 * @param {Object} [options] Request method, path and headers.
 * @returns {Promise<{status: number, body: string}>} HTTP response.
 */
const httpsRequest = (port, ca, options = {}) => new Promise((resolve, reject) => {
  const request = https.request({ host: '127.0.0.1', port, path: '/health', ca, ...options }, response => {
    const chunks = [];

    response.on('data', chunk => chunks.push(chunk));
    response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString() }));
  });

  request.on('error', reject);
  request.end();
});

describe('Given a security policy', () => {
  it('when started without credentials, then only loopback listeners are permitted', () => {
    assert.equal(loadConfig({}).host, '127.0.0.1');
    assert.throws(() => loadConfig({ HOST: '0.0.0.0' }), /require an API key and TLS/);
    assert.throws(() => loadConfig({ HOST: '::' }), /require an API key and TLS/);
  });

  it('when credential files are invalid or incomplete, then startup fails', async t => {
    const security = await securityFixture(t);
    await writeFile(security.tokenFile, 'short');

    assert.throws(() => loadConfig({ BACKEND_API_KEY_FILE: security.tokenFile }), /Invalid backend API key/);
    assert.throws(() => loadConfig({ BACKEND_API_KEY_FILE: security.certFile }), /Unable to read/);
    assert.throws(() => loadConfig({ BACKEND_TLS_CERT_FILE: security.certFile }), /Both backend TLS/);
  });

  it('when a request has a missing, invalid or malformed bearer token, then admission is rejected before parsing or contacting Ollama', async t => {
    const security = await securityFixture(t);
    const f = await fixture(t, { env: { BACKEND_API_KEY_FILE: security.tokenFile } });

    for (const authorization of [undefined, 'Basic abc', 'Bearer invalid', `Bearer ${'x'.repeat(48)}`]) {
      const headers = { 'content-type': 'application/json' };
      if (authorization) headers.authorization = authorization;

      const response = await fetch(`${f.base}/chat`, { method: 'POST', headers, body: '{invalid' });

      assert.equal(response.status, 401);
      assert.equal(response.headers.get('www-authenticate'), 'Bearer');
      assert.deepEqual(await response.json(), { error: 'Unauthorized' });
    }

    assert.equal(f.routes.length, 0);
  });

  it('when a valid token is supplied, then the original SSE contract works and health remains public', async t => {
    const security = await securityFixture(t);
    const f = await fixture(t, { env: { BACKEND_API_KEY_FILE: security.tokenFile } });
    const health = await fetch(`${f.base}/health`);

    assert.deepEqual(await health.json(), { status: 'ok' });
    assert.equal(health.headers.get('x-powered-by'), null);

    const response = await fetch(`${f.base}/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${security.token}` },
      body: JSON.stringify({ prompt: 'hello' }),
    });

    assert.equal(response.status, 200);
    assert.equal(events(await response.text()).at(-1).data, '[DONE]');
    assert.equal(f.calls.length, 1);
  });

  it('when a token is configured without TLS on a LAN interface, then startup still fails', async t => {
    const security = await securityFixture(t);

    assert.throws(() => loadConfig({ HOST: '0.0.0.0', BACKEND_API_KEY_FILE: security.tokenFile }), /require an API key and TLS/);
  });

  it('when trusted TLS credentials are provided, then HTTPS works and an untrusted client fails verification', async t => {
    const security = await securityFixture(t);

    // Use a disposable self-signed certificate only as a test trust anchor.
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', security.keyFile, '-out', security.certFile], { stdio: 'ignore' });

    const config = loadConfig({ HOST: '0.0.0.0', BACKEND_API_KEY_FILE: security.tokenFile,
      BACKEND_TLS_CERT_FILE: security.certFile, BACKEND_TLS_KEY_FILE: security.keyFile });
    const listener = createListener(config);
    listener.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    t.after(() => new Promise(resolve => listener.close(resolve)));

    const port = listener.address().port;
    await assert.rejects(httpsRequest(port), /self.signed certificate/i);

    const ca = await readFile(security.certFile);
    const response = await httpsRequest(port, ca);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { status: 'ok' });

    const unauthorized = await httpsRequest(port, ca, { method: 'POST', path: '/chat' });
    const authorized = await httpsRequest(port, ca, { method: 'POST', path: '/chat',
      headers: { authorization: `Bearer ${security.token}` } });

    assert.equal(unauthorized.status, 401);
    assert.equal(authorized.status, 400);
  });
});
