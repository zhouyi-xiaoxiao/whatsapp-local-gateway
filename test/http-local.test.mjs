import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { GatewayHttpServer } from '../src/http.mjs';

const KEY = 'offline-key-for-tests';
const logger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };

function build({ host = '127.0.0.1', port = 3210 } = {}) {
  const whatsapp = new EventEmitter();
  whatsapp.publicStatus = () => ({ connection: 'fixture' });
  whatsapp.state = {};
  const db = { getStats: () => ({}), getOutboundOperation: () => null };
  const config = { host, port, apiKeyHash: crypto.createHash('sha256').update(KEY).digest('hex'), sendRateLimitPerMinute: 50 };
  return new GatewayHttpServer({ config, db, whatsapp, logger });
}

// Calls the route handler directly, so no port is opened.
async function call(server, { method = 'GET', url = '/v1/status', headers = {}, body, remote = '127.0.0.1' } = {}) {
  const request = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
  request.method = method;
  request.url = url;
  request.headers = { host: `127.0.0.1:${server.config.port}`, ...headers };
  request.socket = { remoteAddress: remote };
  let status = null;
  let text = '';
  const response = { writeHead(code) { status = code; }, end(chunk) { if (chunk) text += chunk; } };
  await server.route(request, response);
  return { status, body: text ? JSON.parse(text) : null };
}

test('peers outside this computer and foreign Host headers are refused', async () => {
  const server = build();
  const peer = await call(server, { remote: '192.0.2.10' });
  assert.equal(peer.status, 403);
  assert.deepEqual(peer.body, { error: 'Loopback access only.' });
  const host = await call(server, { headers: { host: 'example.com:3210' } });
  assert.equal(host.status, 403);
  assert.deepEqual(host.body, { error: 'Local Host header required.' });
});

test('requests from a foreign web origin are refused, with or without a key', async () => {
  const server = build();
  for (const origin of ['https://example.com', 'http://127.0.0.1:9999', 'http://localhost', 'http://localhost:3210.evil.example', 'null', '']) {
    const open = await call(server, { url: '/v1/status', headers: { origin } });
    assert.equal(open.status, 403, origin);
    assert.deepEqual(open.body, { error: 'Local Origin required.' });
    const keyed = await call(server, { url: '/v1/capabilities', headers: { origin, 'x-api-key': KEY } });
    assert.equal(keyed.status, 403, origin);
  }
});

test('local origins and requests without an Origin header pass the origin check', async () => {
  const server = build();
  for (const origin of [undefined, 'http://127.0.0.1:3210', 'http://localhost:3210', 'http://[::1]:3210']) {
    const headers = origin === undefined ? {} : { origin };
    assert.equal((await call(server, { url: '/v1/status', headers })).status, 200, String(origin));
  }
});

test('a gateway configured on ::1 answers and describes itself with a bracketed address', async () => {
  const server = build({ host: '::1' });
  const health = await call(server, { url: '/health', headers: { host: '[::1]:3210' }, remote: '::1' });
  assert.equal(health.status, 200);
  assert.equal(health.body.ok, true);
  assert.equal(server.openapi().servers[0].url, 'http://[::1]:3210');
  assert.equal(build().openapi().servers[0].url, 'http://127.0.0.1:3210');
});

test('the OpenAPI description marks exactly the keyless routes as needing no key', () => {
  const { paths } = build().openapi();
  assert.ok(paths['/v1/health'].get);
  assert.ok(paths['/v1/contacts/refresh'].post);
  const keyless = new Set(['/', '/health', '/v1/health', '/v1/status', '/v1/qr', '/openapi.json']);
  for (const [route, operations] of Object.entries(paths)) {
    assert.match(route, /^\//);
    for (const [verb, operation] of Object.entries(operations)) {
      if (keyless.has(route)) assert.equal(operation.security, undefined, `${verb} ${route}`);
      else assert.deepEqual(operation.security, [{ ApiKey: [] }], `${verb} ${route}`);
    }
  }
});

test('keyless routes answer without a key and other routes ask for one', async () => {
  const server = build();
  for (const url of ['/health', '/v1/health', '/v1/status', '/v1/qr', '/openapi.json']) {
    assert.equal((await call(server, { url })).status, 200, url);
  }
  const refused = await call(server, { url: '/v1/capabilities' });
  assert.equal(refused.status, 401);
});

test('a malformed Idempotency-Key is refused with the exact format rule', async () => {
  const server = build();
  const result = await call(server, {
    method: 'POST',
    url: '/v1/messages/text',
    headers: { 'x-api-key': KEY, 'content-type': 'application/json', 'idempotency-key': '-starts-with-a-hyphen' },
    body: { to: '15555550101', text: 'hello' }
  });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /starting with a letter or digit/);
});

test('an unknown operation key is reported without implying that nothing was sent', async () => {
  const server = build();
  const result = await call(server, { url: '/v1/operations/unknown-key-0001', headers: { 'x-api-key': KEY } });
  assert.equal(result.status, 404);
  assert.match(result.body.error, /does not prove that nothing was sent/);
});
