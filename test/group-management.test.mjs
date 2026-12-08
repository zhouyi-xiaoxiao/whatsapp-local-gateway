import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GatewayDatabase } from '../src/db.mjs';
import { validateParticipantAction, previewParticipantAction, executeParticipantAction,
  validateProfileAction, previewProfileAction, executeProfileAction } from '../src/group-management.mjs';

const SELF = '441111111111@s.whatsapp.net';
const SELF_LID = '911111111111@lid';
const OWNER = '442222222222@s.whatsapp.net';
const TARGET = '443333333333@s.whatsapp.net';
const TARGET_LID = '933333333333@lid';
const NEW = '444444444444@s.whatsapp.net';
const NEW_LID = '944444444444@lid';
const GROUP = '120363000000001@g.us';
const KEY = 'offline-group-management-key';
const request = (action, participantJid = TARGET) => ({ groupId: GROUP, expectedSubject: 'Fixture group', expectedSelfJid: SELF, participantJid, action, confirm: true });
const profile = (field = 'subject', value = 'Renamed fixture') => ({ groupId: GROUP, expectedSubject: 'Fixture group', expectedSelfJid: SELF, field, value, confirm: true });
function fixture(t, options = {}) {
  let db = new GatewayDatabase(options.dbPath || ':memory:');
  t.after(() => { try { db.close(); } catch {} });
  const calls = { metadata: 0, registration: 0, participants: [], subject: [], description: [], rate: 0 };
  const metadata = { id: GROUP, subject: 'Fixture group', desc: 'Before', owner: OWNER, participants: [
    { id: SELF, lid: SELF_LID, admin: 'admin' }, { id: OWNER, admin: 'superadmin' },
    { id: TARGET, lid: TARGET_LID, admin: options.targetAdmin || null }
  ] };
  const context = { metadata, calls, get db() { return db; } };
  const socket = {
    user: { id: SELF.replace('@', ':5@'), lid: SELF_LID },
    signalRepository: { lidMapping: { getPNForLID: async (lid) => lid === NEW_LID ? NEW : null } },
    async groupMetadata(id) {
      assert.equal(id, GROUP); calls.metadata++;
      if (options.metadata) { const result = await options.metadata(calls.metadata, context); if (result) return structuredClone(result); }
      return structuredClone(metadata);
    },
    async onWhatsApp(jid) {
      calls.registration++;
      return options.registration ? options.registration(jid) : [{ exists: true, jid, lid: jid === NEW ? NEW_LID : TARGET_LID }];
    },
    async groupParticipantsUpdate(groupId, participants, action) {
      assert.equal(groupId, GROUP); assert.equal(participants.length, 1);
      const jid = participants[0]; calls.participants.push({ groupId, participants, action });
      if (options.mutationError) throw options.mutationError;
      const target = metadata.participants.find((p) => [p.id, p.lid, p.phoneNumber].includes(jid));
      if (!options.noEffect) {
        if (action === 'add') metadata.participants.push({ id: jid, lid: NEW_LID, admin: null });
        if (action === 'remove') metadata.participants = metadata.participants.filter((p) => p !== target);
        if (action === 'promote' && target) target.admin = 'admin';
        if (action === 'demote' && target) target.admin = null;
      }
      return options.response !== undefined ? options.response : [{ jid, status: '200', content: { invitationCode: 'NEVER-EXPOSE' } }];
    },
    async groupUpdateSubject(id, value) { assert.equal(id, GROUP); calls.subject.push(value); if (options.mutationError) throw options.mutationError; if (!options.noEffect) metadata.subject = value; },
    async groupUpdateDescription(id, value) { assert.equal(id, GROUP); calls.description.push(value); if (options.mutationError) throw options.mutationError; if (!options.noEffect) metadata.desc = value; }
  };
  const gateway = { socket, ensureConnected() { if (options.disconnected) throw new Error('not connected'); } };
  context.gateway = gateway;
  const f = { ...context, get db() { return db; }, gateway, metadata, calls,
    run(body = request('remove'), key = KEY) { return executeParticipantAction({ gateway, db, request: body, key, enforceRate: () => calls.rate++ }); },
    runProfile(body = profile(), key = KEY) { return executeProfileAction({ gateway, db, request: body, key, enforceRate: () => calls.rate++ }); },
    restart() { db.close(); db = new GatewayDatabase(options.dbPath); }
  };
  return f;
}

test('strict validation rejects batches, names, device IDs, controls, confirmation/key errors', () => {
  assert.equal(validateParticipantAction(request('remove'), { execute: true, key: KEY }).action, 'remove');
  for (const patch of [{ participantJid: [TARGET] }, { participantJid: 'Alice' }, { participantJid: TARGET.replace('@', ':4@') },
    { groupId: TARGET }, { expectedSelfJid: SELF_LID }, { expectedSubject: '' }, { action: 'leave' }, { confirm: false }, { extra: true }]) {
    assert.throws(() => validateParticipantAction({ ...request('remove'), ...patch }, { execute: true, key: KEY }));
  }
  for (const key of [undefined, 'short', 'unsafe key', 'a'.repeat(201)]) assert.throws(() => validateParticipantAction(request('add'), { execute: true, key }));
  for (const body of [profile('subject', ' '), profile('subject', 'x'.repeat(101)), profile('description', 'x'.repeat(2049)), profile('description', '\x00'), profile('other')]) assert.throws(() => validateProfileAction(body));
  assert.equal(validateProfileAction(profile('description', '')).value, '');
});

test('participant/profile previews perform fresh read only and report no-op without reservations', async (t) => {
  const f = fixture(t);
  const p = await previewParticipantAction({ gateway: f.gateway, request: request('add') });
  assert.equal(p.dryRun, true); assert.equal(p.noOp, true); assert.equal(p.canExecute, true);
  const added = await previewParticipantAction({ gateway: f.gateway, request: request('add', NEW) });
  assert.equal(added.noOp, false); assert.equal(f.calls.registration, 1);
  const changed = await previewProfileAction({ gateway: f.gateway, request: profile('description', 'After') });
  assert.equal(changed.noOp, false); assert.deepEqual(changed.effects, []);
  assert.equal(f.calls.participants.length + f.calls.subject.length + f.calls.description.length, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM outbound_requests').get().n, 0);
});

for (const action of ['add', 'remove', 'promote', 'demote']) test(`${action} changes one exact member and verifies fresh metadata`, async (t) => {
  const f = fixture(t, { targetAdmin: action === 'demote' ? 'admin' : null });
  const result = await f.run(request(action, action === 'add' ? NEW : TARGET_LID));
  assert.equal(result.state, 'verified'); assert.equal(result.verified, true); assert.equal(result.mutationStarted, true);
  assert.equal(f.calls.participants.length, 1); assert.equal(f.calls.participants[0].participants.length, 1);
  assert.equal(f.calls.metadata, 3); assert.equal(f.calls.rate, 1);
  assert.equal(JSON.stringify(result).includes('NEVER-EXPOSE'), false);
  const replay = await f.run(request(action, action === 'add' ? NEW : TARGET_LID));
  assert.equal(replay.idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
});

for (const field of ['subject', 'description']) test(`${field} update has exact fresh-field verification and idempotent replay`, async (t) => {
  const f = fixture(t);
  const result = await f.runProfile(profile(field, field === 'description' ? '' : 'Renamed fixture'));
  assert.equal(result.state, 'verified'); assert.equal(result.mutationStarted, true);
  assert.equal((await f.runProfile(profile(field, field === 'description' ? '' : 'Renamed fixture'))).idempotentReplay, true);
  assert.equal(f.calls[field].length, 1);
});

test('no-op removal and already satisfied membership/role/profile perform zero mutations', async (t) => {
  const scenarios = [[request('remove', NEW), {}], [request('add'), {}], [request('promote'), { targetAdmin: 'admin' }], [request('demote'), {}]];
  for (const [body, options] of scenarios) {
    const f = fixture(t, options); const result = await f.run(body);
    assert.equal(result.state, 'no_change'); assert.equal(result.mutationStarted, false); assert.equal(f.calls.participants.length, 0); assert.equal(f.calls.rate, 0);
  }
  const f = fixture(t); assert.equal((await f.runProfile(profile('description', 'Before'))).state, 'no_change'); assert.equal(f.calls.description.length, 0);
});

test('self, owner, ownerPn and superadmin danger operations are refused with no mutations', async (t) => {
  for (const target of [SELF, SELF_LID, OWNER]) {
    const f = fixture(t); await assert.rejects(f.run(request('remove', target)), (error) => error.httpStatus === 403); assert.equal(f.calls.participants.length, 0);
  }
  for (const mode of ['ownerPn', 'superadmin']) {
    const f = fixture(t);
    if (mode === 'ownerPn') { delete f.metadata.owner; f.metadata.ownerPn = TARGET; }
    else f.metadata.participants[2].admin = 'superadmin';
    await assert.rejects(f.run(request('demote')), (error) => error.httpStatus === 403); assert.equal(f.calls.participants.length, 0);
  }
});

test('group owner string does not confer caller role; ordinary members receive 403', async (t) => {
  const f = fixture(t); f.metadata.owner = SELF; f.metadata.participants[0].admin = null;
  await assert.rejects(f.run(), (error) => error.httpStatus === 403);
  await assert.rejects(f.runProfile(profile(), KEY + '-profile'), (error) => error.httpStatus === 403);
  assert.equal(f.calls.participants.length + f.calls.subject.length, 0);
});

test('account/group/name mismatch and incomplete/ambiguous participant metadata refuse before mutation', async (t) => {
  for (const change of [
    (f) => { f.gateway.socket.user.id = OWNER; }, (f) => { f.metadata.id = '999999999@g.us'; },
    (f) => { f.metadata.subject = 'Wrong'; }, (f) => { f.metadata.size = 99; },
    (f) => { f.metadata.participants.push({ id: NEW, phoneNumber: TARGET }); },
    (f) => { f.metadata.participants[2].admin = 'unknown'; }
  ]) {
    const f = fixture(t); change(f); await assert.rejects(f.run()); assert.equal(f.calls.participants.length, 0);
  }
});

test('unknown registrations and unresolved PN/LID identities never add or guess', async (t) => {
  for (const registration of [async () => [], async () => [{ jid: NEW, exists: false }], async () => [{ jid: TARGET, exists: true }], async () => [{ jid: NEW, exists: true }, { jid: NEW, exists: true }]]) {
    const f = fixture(t, { registration }); await assert.rejects(f.run(request('add', NEW))); assert.equal(f.calls.participants.length, 0);
  }
  const lid = fixture(t); await assert.rejects(lid.run(request('add', '955555555555@lid')), /Cannot resolve/);
  const absence = fixture(t); absence.metadata.participants[2] = { id: TARGET_LID, admin: null };
  await assert.rejects(absence.run(request('remove', NEW)), /Cannot prove participant absence/); assert.equal(absence.calls.participants.length, 0);
});

test('add resolves an explicitly registered LID without guessing or sending an invite', async (t) => {
  const f = fixture(t); const out = await f.run(request('add', NEW_LID));
  assert.equal(out.state, 'verified'); assert.equal(f.calls.participants[0].participants[0], NEW);
  assert.equal(out.invitationsSent, false); assert.equal(out.messagesSent, false);
});

test('second fresh preflight rechecks permissions and account immediately before mutation', async (t) => {
  for (const mode of ['admin', 'account']) {
    const f = fixture(t, { metadata: (count, context) => {
      if (count === 2) { if (mode === 'admin') context.metadata.participants[0].admin = null; else context.gateway.socket.user.id = OWNER; }
    } });
    await assert.rejects(f.run()); assert.equal(f.calls.participants.length, 0);
  }
});

test('privacy 403 is rejected with invitationRequired but no invitation code or automatic retry', async (t) => {
  const f = fixture(t, { noEffect: true, response: [{ jid: NEW, status: '403', content: { code: 'PRIVATE-INVITE' } }] });
  const out = await f.run(request('add', NEW));
  assert.equal(out.state, 'rejected'); assert.equal(out.ok, false); assert.equal(out.invitationRequired, true);
  assert.equal(JSON.stringify(out).includes('PRIVATE-INVITE'), false);
  assert.equal((await f.run(request('add', NEW))).idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
});

test('participant non200 never becomes success merely because the transport returned', async (t) => {
  const f = fixture(t, { noEffect: true, response: [{ jid: TARGET, status: '429' }] });
  assert.equal((await f.run()).state, 'rejected'); assert.equal((await f.run()).idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
});

test('unknown/missing/partial upstream response identity never verifies the operation', async (t) => {
  for (const response of [[], [{ status: '200' }], [{ jid: NEW, status: '200' }], [{ jid: TARGET, status: '200' }, { jid: NEW, status: '200' }]]) {
    const f = fixture(t, { response }); const out = await f.run(); assert.equal(out.state, 'needs_verification'); assert.equal(out.verified, false);
    assert.equal((await f.run()).idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
  }
});

test('returned upstream result is persisted before readback awaits; failed readback retains operation', async (t) => {
  const f = fixture(t, { metadata: (count, context) => {
    if (count === 3) { assert.equal(context.db.getOutboundOperation(KEY).result.state, 'needs_verification'); throw new Error('offline readback failure'); }
  } });
  const out = await f.run(); assert.equal(out.state, 'needs_verification'); assert.equal(out.mutationStarted, true);
  assert.equal((await f.run()).idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
});

test('metadata mismatch or unchanged profile remains needs_verification', async (t) => {
  const f = fixture(t, { noEffect: true }); assert.equal((await f.runProfile()).state, 'needs_verification');
  const member = fixture(t, { noEffect: true }); assert.equal((await member.run()).state, 'needs_verification');
});

test('concurrent same-key calls mutate at most once; changed request conflicts', async (t) => {
  const f = fixture(t); const settled = await Promise.allSettled([f.run(), f.run()]);
  assert.equal(settled.filter((s) => s.status === 'fulfilled').length, 1);
  assert.equal(settled.find((s) => s.status === 'rejected').reason.httpStatus, 409);
  assert.equal(f.calls.participants.length, 1);
  await assert.rejects(f.run(request('promote')), (e) => e.httpStatus === 409);
});

test('timeout/5xx is uncertain and cannot automatically retry; explicit 429 remains rejected', async (t) => {
  for (const error of [new Error('timeout'), Object.assign(new Error('server'), { data: 500 })]) {
    const f = fixture(t, { mutationError: error }); const out = await f.run(); assert.equal(out.state, 'needs_verification');
    assert.equal(f.db.getOutboundOperation(KEY).status, 'uncertain'); await assert.rejects(f.run(), (e) => e.httpStatus === 409); assert.equal(f.calls.participants.length, 1);
  }
  const f = fixture(t, { mutationError: Object.assign(new Error('rate limited'), { data: 429 }) });
  assert.equal((await f.run()).state, 'rejected'); assert.equal((await f.run()).idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
});

test('disk failure after mutation keeps original reservation and forbids retry', async (t) => {
  const f = fixture(t); f.db.completeOutboundRequest = () => { throw new Error('disk full'); };
  const out = await f.run(); assert.equal(out.state, 'needs_verification'); assert.ok(out.persistenceError);
  assert.equal(f.calls.metadata, 2); assert.equal(f.db.getOutboundOperation(KEY).status, 'pending');
  await assert.rejects(f.run(), (e) => e.httpStatus === 409); assert.equal(f.calls.participants.length, 1);
});

test('restart preserves a pending key and completed mutation; no replay after process boundary', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-group-management-'));
  const f = fixture(t, { dbPath: path.join(dir, 'fixture.sqlite') });
  // Register after fixture teardown: Windows cannot remove an open SQLite file.
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const body = validateParticipantAction(request('remove'), { execute: true, key: KEY });
  f.db.reserveOutboundRequest(KEY, 'group-participant-action', body); f.restart();
  await assert.rejects(f.run(), (e) => e.httpStatus === 409); assert.equal(f.calls.participants.length, 0);
  assert.equal((await f.run(body, KEY + '-completed')).state, 'verified'); f.restart();
  assert.equal((await f.run(body, KEY + '-completed')).idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
});


test('a single metadata member cannot name two different PNs or LIDs', async (t) => {
  for (const member of [
    { id: TARGET, phoneNumber: NEW, admin: null },
    { id: TARGET_LID, lid: NEW_LID, phoneNumber: TARGET, admin: null }
  ]) {
    const f = fixture(t); f.metadata.participants[2] = member;
    await assert.rejects(f.run(), /Conflicting PN\/LID aliases/);
    assert.equal(f.calls.participants.length, 0);
  }
});

test('registration LID cannot silently alias another member phone number', async (t) => {
  const f = fixture(t, { registration: async () => [{ exists: true, jid: NEW, lid: TARGET_LID }] });
  await assert.rejects(f.run(request('add', NEW)), /Conflicting PN\/LID aliases/);
  assert.equal(f.calls.participants.length, 0);
});

test('empty participants never passes admin checks; uncertain mutation does not claim unchanged', async (t) => {
  const empty = fixture(t); empty.metadata.participants = [];
  await assert.rejects(empty.run(), (e) => e.httpStatus === 403);
  assert.equal(empty.calls.participants.length, 0);
  const timeout = fixture(t, { mutationError: Object.assign(new Error('server'), { data: 500 }) });
  const out = await timeout.runProfile();
  assert.equal(out.state, 'needs_verification'); assert.equal(out.changed, null);
  assert.equal(timeout.db.getOutboundOperation(KEY).status, 'uncertain');
  await assert.rejects(timeout.runProfile(), (e) => e.httpStatus === 409);
  assert.equal(timeout.calls.subject.length, 1);
});


test('returned participant 5xx persists bounded evidence without claiming rejection or no change', async (t) => {
  const f = fixture(t, { response: [{ jid: TARGET, status: '500', content: { token: 'PRIVATE' } }] });
  const out = await f.run();
  assert.equal(out.state, 'needs_verification'); assert.equal(out.changed, null); assert.equal(out.verified, false);
  assert.deepEqual(out.upstream, [{ jid: TARGET, status: 500 }]);
  assert.equal(f.db.getOutboundOperation(KEY).result.state, 'needs_verification');
  assert.equal((await f.run()).idempotentReplay, true); assert.equal(f.calls.participants.length, 1);
});
