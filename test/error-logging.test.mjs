import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { errorLabel, errorSummary } from '../src/diagnostics.mjs';
import { GatewayHttpServer } from '../src/http.mjs';
import { createLogger } from '../src/logger.mjs';
import { WhatsAppGateway } from '../src/whatsapp.mjs';

// Every failure below carries PLANTED in its message, name, properties and cause. It must reach
// neither logs/gateway.log (written by the real logger), nor /v1/status, nor the event archive.
const PLANTED = 'PLANTED https://media.example/15550000001 hello';

function planted(extra = {}) {
  return Object.assign(new TypeError(PLANTED, { cause: Object.assign(new Error(PLANTED), { code: 'ECONNREFUSED', address: PLANTED }) }),
    { url: PLANTED, data: { url: PLANTED }, ...extra });
}

function setup(t, config = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gw-errors-'));
  const logger = createLogger({ logLevel: 'info', paths: { logs: home } });
  const events = [];
  const db = { addEvent: (...event) => events.push(event), getStats: () => ({}) };
  const gateway = new WhatsAppGateway({ db, logger,
    config: { paths: { home, auth: path.join(home, 'auth') }, mediaMaxBytes: 1024, ...config } });
  t.after(async () => { await gateway.stop(); fs.rmSync(home, { recursive: true, force: true }); });
  const logged = async (msg, file = path.join(home, 'gateway.log')) => {
    for (let i = 0; i < 3000; i += 1) {
      const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const line = text.split('\n').slice(0, -1).map(l => JSON.parse(l)).find(l => l.msg === msg);
      if (line) {
        assert.ok(!/PLANTED|15550000001|hello/.test(text), text);
        assert.ok(!text.includes(home), 'no file path in the log');
        const { at, ...err } = line.err ?? {};
        return { ...line, err, at };
      }
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    throw new Error(`not logged: ${msg}`);
  };
  return { home, gateway, logger, db, events, logged };
}

function attach(gateway) {
  const socket = { ev: new EventEmitter(), ws: new EventEmitter(), async end() {} };
  gateway.socket = socket;
  gateway.attachEvents(socket);
  return socket;
}

test('initialization failure: the log and /v1/status get the kind of error, not its text', async (t) => {
  const { home, gateway, logged } = setup(t);
  // Baileys' own message for this names the full path.
  gateway.config.paths.auth = path.join(home, 'PLANTED-15550000001');
  fs.writeFileSync(gateway.config.paths.auth, '');
  await gateway.connect();
  assert.equal(gateway.publicStatus().connection, 'error');
  assert.equal(gateway.publicStatus().lastError, 'WhatsApp initialization failed (Error)');
  const { err, at } = await logged('WhatsApp initialization failed');
  assert.deepEqual(err, { type: 'Error' });
  assert.match(at, /^whatsapp\.mjs:\d+$/);
});

test('version fetch failure', async (t) => {
  const { gateway, logged } = setup(t);
  gateway.fetchWaWebVersion = async () => { throw planted(); };
  await gateway.resolveWaWebVersion();
  assert.deepEqual((await logged('Latest WhatsApp Web client version fetch failed')).err, { type: 'TypeError', code: 'ECONNREFUSED' });
});

test('version save failure: a known code is kept, an unknown one is not', async (t) => {
  for (const [code, expected] of [['ENOSPC', { type: 'TypeError', code: 'ENOSPC' }], [PLANTED, { type: 'TypeError', code: 'ECONNREFUSED' }]]) {
    const { gateway, logged } = setup(t);
    const mock = t.mock.method(fs, 'renameSync', () => { throw planted({ code }); });
    gateway.saveWaWebVersion([2, 3000, 1]);
    mock.mock.restore();
    assert.deepEqual((await logged('Could not save WhatsApp Web client version')).err, expected);
  }
});

test('request refused by the server: only a status, a known name and a short wait', async (t) => {
  for (const [attrs, expected] of [
    [{ code: '429', text: 'rate-overlimit', retry_after: '3600' }, { code: 429, name: 'rate-overlimit', retry_after: 3600 }],
    [{ code: '15550000001', text: 'PLANTED-server-text', retry_after: '15550000001', duration: '999999', expires: PLANTED, from: PLANTED }, { name: 'other' }]
  ]) {
    const { gateway, logged } = setup(t);
    attach(gateway).ws.emit('CB:iq,,error', { tag: 'iq', attrs: { type: 'error', id: 'PLANTED-ID', from: '15550000001@s.whatsapp.net' }, content: [{ tag: 'error', attrs }] });
    assert.deepEqual((await logged('WhatsApp IQ request rejected')).upstream, expected);
  }
});

test('pairing QR failure', async (t) => {
  const { gateway, logged } = setup(t);
  t.mock.method(QRCode, 'toDataURL', async () => { throw planted(); });
  attach(gateway).ev.emit('connection.update', { qr: PLANTED });
  assert.deepEqual((await logged('Failed to render pairing QR')).err, { type: 'TypeError', code: 'ECONNREFUSED' });
  assert.ok(!JSON.stringify(gateway.publicStatus()).includes('PLANTED'));
});

test('dropped connection: an unknown reason is shown as "other"', async (t) => {
  const { gateway, logged } = setup(t);
  attach(gateway).ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: planted() } });
  await logged('WhatsApp connection closed; reconnect scheduled');
  const status = gateway.publicStatus();
  assert.equal(status.lastError, 'Connection closed (unknown)');
  assert.equal(status.lastDisconnectReason, 'other');
  assert.ok(!JSON.stringify(status).includes('PLANTED'));
});

test('media download failure: no message id in the log, only the kind of error in the event', async (t) => {
  const { gateway, events, logged } = setup(t);
  gateway.socket = { async end() {} };
  gateway.queueMediaDownload({ get message() { throw planted({ output: { statusCode: 403 } }); } }, { chatId: 'CHAT', id: 'PLANTED-ID', hasMedia: true });
  await gateway.mediaQueue;
  assert.deepEqual(events, [['media.download_failed', 'CHAT', 'PLANTED-ID', { error: 'TypeError ECONNREFUSED' }]]);
  const line = await logged('Media download failed');
  assert.deepEqual(line.err, { type: 'TypeError', code: 'ECONNREFUSED', status: 403 });
  assert.equal(line.messageId, undefined);
});

test('media message without content: the library attaches the whole message to its error', async (t) => {
  const { gateway, logged } = setup(t);
  gateway.socket = { async end() {} };
  gateway.queueMediaDownload({ key: { remoteJid: '15550000001@s.whatsapp.net', id: 'PLANTED-ID' }, pushName: 'PLANTED' }, { chatId: 'CHAT', id: 'PLANTED-ID', hasMedia: true });
  assert.deepEqual((await logged('Media download failed')).err, { type: 'Error', status: 400 });
});

for (const [name, fetch, expected] of [
  ['connection error', async () => { throw planted(); }, { type: 'TypeError', code: 'ECONNREFUSED' }],
  ['HTTP status', async () => ({ ok: false, status: 503, statusText: PLANTED }), { type: 'Error', status: 503 }]
]) {
  test(`webhook failure, ${name}`, async (t) => {
    const { gateway, logged } = setup(t, { webhookUrl: 'https://media.example/PLANTED' });
    t.mock.method(globalThis, 'fetch', fetch);
    await gateway.dispatchWebhook('message', { text: PLANTED });
    assert.deepEqual((await logged('Webhook delivery failed')).err, expected);
  });
}

test('failed HTTP request: the log names the route, not the id in the path', async (t) => {
  const { gateway, logger, db, logged } = setup(t);
  const server = new GatewayHttpServer({ config: { host: '127.0.0.1', port: 3210 }, db, whatsapp: gateway, logger });
  server.isAuthorized = () => { throw planted(); };
  const request = { method: 'GET', url: '/v1/groups/PLANTED-15550000001@g.us', headers: { host: '127.0.0.1:3210' }, socket: { remoteAddress: '127.0.0.1' } };
  await server.route(request, { writeHead() {}, end() {} });
  const line = await logged('HTTP request failed');
  assert.equal(line.route, '/v1/groups/{groupId}');
  assert.deepEqual(line.err, { type: 'TypeError', code: 'ECONNREFUSED' });
  assert.equal(server.routeName('/v1/messages/text'), '/v1/messages/text');
  assert.equal(server.routeName('/v1/operations/PLANTED'), '/v1/operations/{idempotencyKey}');
  for (const other of ['/PLANTED', '/v1/PLANTED', '/toString', '/constructor']) assert.equal(server.routeName(other), 'other');
});

test('a route without a key answers a failure with a fixed text', async (t) => {
  const { gateway, logger, logged } = setup(t);
  const db = { getStats() { throw planted(); } };
  const server = new GatewayHttpServer({ config: { host: '127.0.0.1', port: 3210 }, db, whatsapp: gateway, logger });
  const get = async (url) => {
    const sent = {};
    await server.route({ method: 'GET', url, headers: { host: '127.0.0.1:3210' }, socket: { remoteAddress: '127.0.0.1' } },
      { writeHead(code) { sent.code = code; }, end(body) { sent.body = String(body); } });
    return sent;
  };
  const text = '{"ok":false,"error":"The gateway could not answer this request. See logs/gateway.log."}';
  assert.deepEqual(await get('/v1/status'), { code: 500, body: text });
  await logged('HTTP request failed');
  t.mock.method(fs, 'readFileSync', () => { throw planted(); });
  const page = await get('/');
  t.mock.restoreAll();
  assert.deepEqual(page, { code: 500, body: text });
});

// The real src/server.mjs in its own process. The preload replaces the WhatsApp side, so nothing connects.
const src = new URL('../src/', import.meta.url).href;
for (const [name, broken, msg, exitCode] of [
  ['startup', 'WhatsAppGateway.prototype.start = async () => { throw planted; };', 'Gateway startup failed', 1],
  ['uncaught exception', 'WhatsAppGateway.prototype.start = async () => { setTimeout(() => { throw planted; }, 300); };', 'Uncaught exception', 1],
  ['unhandled rejection', 'WhatsAppGateway.prototype.start = async () => { setTimeout(() => { Promise.reject(planted); setTimeout(() => process.emit("SIGTERM"), 300); }, 300); };', 'Unhandled rejection', 0],
  ['shutdown', 'WhatsAppGateway.prototype.start = async () => { setTimeout(() => process.emit("SIGTERM"), 300); }; WhatsAppGateway.prototype.stop = async () => { throw planted; };', 'Gateway shutdown encountered an error', 1]
]) {
  test(`gateway process, ${name} failure`, async (t) => {
    const { home, logged } = setup(t);
    const probe = net.createServer().listen(0, '127.0.0.1');
    await new Promise(resolve => probe.once('listening', resolve));
    const { port } = probe.address();
    await new Promise(resolve => probe.close(resolve));
    const run = path.join(home, 'run');
    fs.mkdirSync(path.join(run, 'logs'), { recursive: true });
    fs.writeFileSync(path.join(run, 'config.json'), JSON.stringify({ port }));
    const preload = path.join(home, 'preload.mjs');
    fs.writeFileSync(preload, `import { WhatsAppGateway } from ${JSON.stringify(`${src}whatsapp.mjs`)};
const text = ${JSON.stringify(PLANTED)};
const planted = Object.assign(new TypeError(text, { cause: Object.assign(new Error(text), { code: 'ECONNREFUSED' }) }), { url: text, data: { url: text } });
${broken}`);
    const child = spawn(process.execPath, ['--import', preload, fileURLToPath(`${src}server.mjs`)],
      { env: { ...process.env, WHATSAPP_GATEWAY_HOME: run }, stdio: 'ignore' });
    t.after(() => child.kill());
    assert.equal(await new Promise(resolve => child.once('exit', resolve)), exitCode);
    assert.deepEqual((await logged(msg, path.join(run, 'logs', 'gateway.log'))).err, { type: 'TypeError', code: 'ECONNREFUSED' });
  });
}

test('errorSummary only returns values from fixed lists, a status and a line of this repository', () => {
  assert.deepEqual(errorSummary(Object.assign(new Error(PLANTED), { name: PLANTED, code: PLANTED, stack: `${PLANTED}\n at /home/PLANTED/src/x.mjs:1:1` })), { type: 'other' });
  assert.deepEqual(errorSummary({ name: 'Error', code: 15550000001, statusCode: 15550000001 }), { type: 'Error' });
  for (const value of [undefined, null, PLANTED, 15550000001, {}]) assert.deepEqual(errorSummary(value), { type: 'other' });
  assert.equal(errorSummary({ stack: `at f (${src}http.mjs:12:3)` }).at, 'http.mjs:12');
  assert.equal(errorSummary({ stack: `at f (${src}15550000001.mjs:12:3)` }).at, undefined);
  assert.equal(errorLabel(planted()), 'TypeError ECONNREFUSED');
  assert.equal(errorLabel({ name: 'Error', output: { statusCode: 404 } }), 'Error 404');
  assert.equal(errorLabel(undefined), 'other');
});
