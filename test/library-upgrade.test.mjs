import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Browsers, generateRegistrationNode, initAuthCreds, proto } from '@whiskeysockets/baileys';
import { runActions } from '../sim/actions.mjs';
import { roundtrip } from '../sim/roundtrip.mjs';
import { startSim } from '../sim/run.mjs';
import { WhatsAppGateway } from '../src/whatsapp.mjs';

// What must not change when Baileys is upgraded. Runs against sim/fake-server.mjs, offline.
const here = path.dirname(fileURLToPath(import.meta.url));
const gateway = path.resolve(here, '..');
const fixture = name => JSON.parse(fs.readFileSync(path.join(here, 'fixtures', name), 'utf8'));

test('messages and group changes reach the recipient exactly as in release 1.0.0', async (t) => {
  const sim = await startSim({ gateway });
  t.after(() => sim.stop());
  assert.deepEqual(await runActions(sim), fixture('actions-1.0.0.json'));
  assert.deepEqual(sim.of('sim-error'), []);
  assert.equal(sim.output(), '', 'the library prints nothing; the version in 1.0.0 printed session keys');
});

// With OLD_GATEWAY_DIR=<checkout of release 1.0.0 with its dependencies installed> the two versions
// take turns on one login directory: old, new, old, new. Otherwise this version restarts on its own.
test('a login directory keeps working after a restart, an upgrade and a downgrade', async () => {
  const old = process.env.OLD_GATEWAY_DIR && path.resolve(process.env.OLD_GATEWAY_DIR);
  const steps = [];
  for await (const step of roundtrip(old ? [old, gateway, old, gateway] : [gateway, gateway], gateway)) steps.push(step);
  assert.equal(steps.length, old ? 4 : 2);
});

test('a resend request is answered for a sent message and refused for a received one', async (t) => {
  const sim = await startSim({ gateway });
  t.after(() => sim.stop());
  const incoming = await sim.waitFor('the incoming message', async () => (await sim.call('GET', '/v1/messages?q=hello')).body.data[0]);
  const { body } = await sim.call('POST', '/v1/messages/text', { to: incoming.chat_id, text: 'Mine' }, 'resend-test-1');
  const ask = id => sim.push({ tag: 'receipt', attrs: { id, from: incoming.chat_id, type: 'retry', t: '1760000000' },
    content: [{ tag: 'retry', attrs: { count: '1', id, t: '1760000000', v: '1' } }] });
  const sent = id => sim.of('sent').filter(e => e.id === id).length;
  ask(incoming.id);
  await sim.waitFor('the refusal', () => sim.of('reply').some(r => r.id === incoming.id && r.class === 'receipt'));
  ask(body.messageId);
  await sim.waitFor('the resend', () => sent(body.messageId) === 2);
  assert.equal(sent(incoming.id), 0, 'a received message is never sent as our own');
});

test('stored messages are only returned for the direction that was asked for', () => {
  const rows = { IN: { key: { fromMe: false }, message: { conversation: 'in' } }, OUT: { key: { fromMe: true }, message: { conversation: 'out' } }, OLD: { message: { conversation: 'old' } }, BAD: null };
  const logger = { child() { return this; } };
  const wa = new WhatsAppGateway({ config: {}, logger, db: { getRawMessage: (_chat, id) => id === 'BAD' ? '{' : rows[id] && JSON.stringify(rows[id]) } });
  const get = (id, fromMe) => wa.lookupStoredMessage({ remoteJid: '15550000002@s.whatsapp.net', id, fromMe })?.conversation;
  assert.equal(get('OUT', true), 'out');
  assert.equal(get('IN', false), 'in');
  for (const [id, fromMe] of [['IN', true], ['IN'], ['OUT', false], ['OUT'], ['OLD', true], ['BAD', true], ['NONE', true]]) assert.equal(get(id, fromMe), undefined, id);
  assert.equal(wa.lookupStoredMessage({ id: 'OUT', fromMe: true }), undefined);
});

// Release 1.0.0 carried three patches on top of Baileys 7.0.0-rc14. The next two tests cover them.
test('pairing: a QR code is offered, and replaced when the server retires its secret (#2749, #2765)', async (t) => {
  const sim = await startSim({ gateway, scenario: { paired: false } });
  t.after(() => sim.stop());
  const qr = async () => { const { body } = await sim.call('GET', '/v1/qr'); return (body.data ?? body).qrDataUrl ?? (body.data ?? body).dataUrl; };
  const first = await sim.waitFor('a QR code', qr);
  assert.equal((await sim.status()).connection, 'awaiting_scan');
  sim.push({ tag: 'notification', attrs: { id: 'REFRESH', from: 's.whatsapp.net', type: 'companion_reg_refresh', t: '1760000000' }, content: [{ tag: 'companion_reg_refresh', attrs: {} }] });
  await sim.waitFor('a new QR code', async () => { const next = await qr(); return next && next !== first; });
  await sim.waitFor('an acknowledgement before login', () => sim.of('reply').some(r => r.id === 'REFRESH' && r.class === 'notification' && !r.error));
});

test('pairing: Windows identifies itself as WIN_HYBRID (#2741)', () => {
  const node = generateRegistrationNode(initAuthCreds(), { version: [2, 3000, 1], browser: Browsers.windows('Desktop'), syncFullHistory: true, countryCode: 'US' });
  assert.equal(node.webInfo.webSubPlatform, proto.ClientPayload.WebInfo.WebSubPlatform.WIN_HYBRID);
});

test('the version shown in /v1/status is the installed one', () => {
  const read = file => JSON.parse(fs.readFileSync(path.join(gateway, file), 'utf8'));
  const { version } = read('node_modules/@whiskeysockets/baileys/package.json');
  assert.equal(read('package.json').dependencies['@whiskeysockets/baileys'], version, 'pinned to one exact version');
  assert.ok(fs.readFileSync(path.join(gateway, 'src', 'whatsapp.mjs'), 'utf8').includes(`this.state.version = 'baileys-${version}'`));
});
