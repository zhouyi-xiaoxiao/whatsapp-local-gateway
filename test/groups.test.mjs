import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { GatewayDatabase } from '../src/db.mjs';
import { GatewayHttpServer } from '../src/http.mjs';

const self = '441111111111@s.whatsapp.net';
const pn = '442222222222@s.whatsapp.net';
const lid = '999999999999@lid';
const gid = '120363000000001@g.us';
const body = { subject: 'Offline test', participants: [pn], expectedSelfJid: self, confirm: true };
async function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-group-test-'));
  const db = new GatewayDatabase(path.join(directory, 'test.sqlite'));
  const calls = { lookup: 0, create: 0, metadata: 0 };
  const gateway = new EventEmitter();
  gateway.ensureConnected = () => { if (options.disconnected) throw new Error('not connected'); };
  gateway.socket = {
    user: { id: self.replace('@', ':1@'), lid: '888888888888@lid' },
    signalRepository: { lidMapping: { getPNForLID: async () => pn, getLIDForPN: async () => lid } },
    onWhatsApp: async (jid) => { calls.lookup++; return options.lookup ? options.lookup(jid) : [{ exists: true, jid, lid }]; },
    groupCreate: async (subject, participants) => {
      calls.create++; calls.subject = subject; calls.participants = participants;
      if (options.create) return options.create();
      return { id: gid };
    }
  };
  gateway.readGroupMetadata = async () => {
    calls.metadata++;
    if (options.metadata) return options.metadata(db);
    return { id: gid, subject: body.subject, participants: [{ id: lid }, { id: self }] };
  };
  const config = { host: '127.0.0.1', port: 0, sendRateLimitPerMinute: 100,
    apiKeyHash: crypto.createHash('sha256').update('offline-key').digest('hex') };
  const logger = { child() { return this; }, info() {}, error() {}, warn() {} };
  const server = new GatewayHttpServer({ config, db, whatsapp: gateway, logger });
  await server.start(); config.port = server.server.address().port;
  t.after(async () => { await server.stop(); db.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const request = async (route = '/v1/groups', value = body, headers = {}) => {
    return new Promise((resolve, reject) => {
      const req = http.request(`http://127.0.0.1:${config.port}${route}`, { method: 'POST', headers: {
        'content-type': 'application/json', 'x-api-key': 'offline-key', 'idempotency-key': 'offline-test-key', ...headers
      } }, (response) => {
        let raw = ''; response.on('data', (data) => { raw += data; });
        response.on('end', () => resolve({ status: response.statusCode, body: JSON.parse(raw) }));
      }); req.on('error', reject); req.end(JSON.stringify(value));
    });
  };
  return { request, calls, db, gateway };
}
test('preview validates without registration or creation or database writes', async (t) => {
  const f = await fixture(t);
  const r = await f.request('/v1/groups/preview', { ...body, confirm: false, participants: [pn, '+442222222222', self] });
  assert.equal(r.status, 200); assert.equal(r.body.created, false); assert.deepEqual(r.body.participants, [pn]);
  assert.deepEqual(f.calls, { lookup: 0, create: 0, metadata: 0 }); assert.equal(f.db.hasOutboundRequest('offline-test-key'), null);
});
test('authentication and DNS-rebinding protections unchanged', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/groups', body, { 'x-api-key': 'wrong' })).status, 401);
  assert.equal((await f.request('/v1/groups', body, { host: 'evil.invalid' })).status, 403);
  assert.equal(f.calls.create, 0);
});
test('reject missing confirmation, missing key, invalid subjects, groups, names and oversize lists', async (t) => {
  const f = await fixture(t);
  for (const patch of [{ confirm: false }, { subject: '' }, { subject: 'x'.repeat(101) }, { participants: [gid] }, { participants: ['Sunny'] }, { participants: Array(33).fill(pn) }, { expectedSelfJid: '' }, { extra: true }, { participants: [self] }]) {
    assert.equal((await f.request('/v1/groups', { ...body, ...patch })).status, 400);
  }
  assert.equal((await f.request('/v1/groups', body, { 'idempotency-key': '' })).status, 400); assert.equal(f.calls.create, 0);
});
test('account mismatch and unknown runtime identity prevent creation', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.request('/v1/groups', { ...body, expectedSelfJid: '443333333333@s.whatsapp.net' })).status, 409);
  f.gateway.socket.user.id = '';
  assert.equal((await f.request()).status, 409); assert.equal(f.calls.create, 0);
});
test('creation verifies registration, resolves aliases, deduplicates and durably replays key', async (t) => {
  const f = await fixture(t);
  const request = { ...body, participants: [pn, lid, self, '+442222222222'] };
  const first = await f.request('/v1/groups', request);
  assert.equal(first.status, 200); assert.equal(first.body.state, 'verified'); assert.equal(first.body.messagesSent, false);
  assert.deepEqual(f.calls.participants, [pn]); assert.equal(first.body.groupId, gid);
  const replay = await f.request('/v1/groups', request);
  assert.equal(replay.body.idempotentReplay, true); assert.equal(f.calls.create, 1);
  assert.equal((await f.request('/v1/groups', { ...request, subject: 'changed' })).status, 409);
});
test('unregistered or ambiguous lookup rejects before any creation and blocks key reuse', async (t) => {
  for (const lookup of [() => [], (jid) => [{ exists: false, jid }], () => [{ exists: true, jid: '443333333333@s.whatsapp.net' }]]) {
    const f = await fixture(t, { lookup });
    assert.equal((await f.request()).status, 400); assert.equal(f.calls.create, 0);
    assert.equal((await f.request()).status, 409);
  }
});
test('unresolvable LID refuses without guessing', async (t) => {
  const f = await fixture(t); f.gateway.socket.signalRepository = undefined;
  assert.equal((await f.request('/v1/groups', { ...body, participants: [lid] })).status, 400); assert.equal(f.calls.create, 0);
});
test('concurrent same-key requests create at most once', async (t) => {
  let release; let started; const reached = new Promise((resolve) => { started = resolve; });
  const f = await fixture(t, { create: () => { started(); return new Promise((resolve) => { release = () => resolve({ id: gid }); }); } });
  const pending = f.request(); await reached;
  assert.equal((await f.request()).status, 409); release(); assert.equal((await pending).status, 200); assert.equal(f.calls.create, 1);
});
test('unknown network failure is uncertain and retry is blocked', async (t) => {
  const f = await fixture(t, { create: () => { throw new Error('socket timeout'); } });
  assert.equal((await f.request()).status, 400);
  assert.match((await f.request()).body.error, /uncertain/); assert.equal(f.calls.create, 1);
});
test('upstream explicit 463 and 429 rejections are recorded and not retried', async (t) => {
  for (const code of [463, 429]) {
    const f = await fixture(t, { create: () => { const e = new Error('upstream rejection'); e.data = code; throw e; } });
    const r = await f.request(); assert.equal(r.status, 502); assert.equal(r.body.upstreamStatusCode, code);
    assert.match((await f.request()).body.error, /rejected/); assert.equal(f.calls.create, 1);
  }
});
test('group ID persisted before metadata awaits and remains available on metadata failure', async (t) => {
  const f = await fixture(t, { metadata: (db) => {
    assert.equal(db.hasOutboundRequest('offline-test-key').groupId, gid);
    throw new Error('metadata timeout');
  } });
  const r = await f.request(); assert.equal(r.body.groupId, gid); assert.equal(r.body.state, 'needs_verification');
  assert.equal((await f.request()).body.groupId, gid); assert.equal(f.calls.create, 1);
});
test('partial membership reports missing participants and never sends invitations', async (t) => {
  const f = await fixture(t, { metadata: () => ({ id: gid, participants: [{ id: self }] }) });
  const r = await f.request(); assert.equal(r.body.state, 'partial_membership'); assert.deepEqual(r.body.missing, [pn]);
  assert.equal(r.body.invitationRequired, true); assert.equal(r.body.messagesSent, false);
});
test('missing group ID blocks retry as uncertain', async (t) => {
  const f = await fixture(t, { create: () => ({}) });
  assert.equal((await f.request()).status, 502); assert.match((await f.request()).body.error, /uncertain/);
});

test('missing creator or mismatched subject never claims verification', async (t) => {
  for (const metadata of [() => ({ id: gid, subject: body.subject, participants: [{ id: lid }] }), () => ({ id: gid, subject: 'Wrong subject', participants: [{ id: lid }, { id: self }] })]) {
    const f = await fixture(t, { metadata }); const r = await f.request();
    assert.equal(r.body.state, 'needs_verification'); assert.equal(r.body.membershipVerified, false); assert.equal(r.body.groupId, gid);
  }
});
test('persistence failure after creation preserves returned ID and blocks retry', async (t) => {
  const f = await fixture(t);
  f.db.completeOutboundRequest = () => { throw new Error('disk unavailable'); };
  const r = await f.request(); assert.equal(r.body.groupId, gid); assert.equal(r.body.state, 'needs_verification');
  assert.ok(r.body.persistenceError); assert.equal((await f.request()).status, 409); assert.equal(f.calls.create, 1);
});
test('account change during registration is blocked immediately before create', async (t) => {
  const f = await fixture(t);
  f.gateway.socket.onWhatsApp = async (jid) => {
    f.gateway.socket.user.id = '443333333333@s.whatsapp.net';
    return [{ exists: true, jid }];
  };
  assert.equal((await f.request()).status, 409); assert.equal(f.calls.create, 0);
});
test('conflicting phone/LID aliases refuse a guessed identity', async (t) => {
  const f = await fixture(t);
  const r = await f.request('/v1/groups', { ...body, participants: [pn, '443333333333@s.whatsapp.net'] });
  assert.equal(r.status, 400); assert.match(r.body.error, /Conflicting/); assert.equal(f.calls.create, 0);
});
