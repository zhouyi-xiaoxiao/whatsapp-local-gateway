import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import { WAMessageStubType } from '@whiskeysockets/baileys';
import { WhatsAppGateway } from '../src/whatsapp.mjs';
import { GatewayDatabase } from '../src/db.mjs';
import { normalizeMessage } from '../src/normalize.mjs';

const chatId = '120363000000001@g.us';
const messageId = 'FIXTURE1';
const self = '441111111111@s.whatsapp.net';
const participant = '442222222222@s.whatsapp.net';
const logger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };

function fixture(t, { own = true, type = 'text', sendResult, noParticipant = false } = {}) {
  const db = new GatewayDatabase(':memory:');
  t.after(() => db.close());
  const gateway = new WhatsAppGateway({ config: { mediaMaxBytes: 1024 * 1024 }, db, logger });
  const calls = { sends: [], reads: [] };
  gateway.socket = {
    user: { id: self.replace('@', ':3@') },
    ev: new EventEmitter(), ws: new EventEmitter(),
    async sendMessage(jid, content, options) {
      calls.sends.push({ jid, content, options });
      return sendResult === undefined ? {
        key: { remoteJid: jid, id: 'REQUEST' + calls.sends.length, fromMe: true },
        messageTimestamp: 300, message: content
      } : sendResult;
    },
    async readMessages(keys) { calls.reads.push(keys); }
  };
  gateway.state.connection = 'connected';
  gateway.attachEvents(gateway.socket);
  const key = { remoteJid: chatId, id: messageId, fromMe: own,
    ...(!noParticipant ? { participant: own ? self : participant } : {}) };
  db.upsertMessage(normalizeMessage({ key, messageTimestamp: 100,
    message: type === 'text' ? { conversation: 'before' } : { imageMessage: { caption: 'image', mimetype: 'image/png' } }
  }), 'fixture');
  return { db, gateway, calls, key };
}
const mutation = { chatId, messageId, confirm: true, expectedSelfJid: self };
const row = (f) => f.db.getMessage(chatId, messageId);

test('REVOKE update marks the original archived message only on exact stub evidence', (t) => {
  const f = fixture(t);
  f.gateway.socket.ev.emit('messages.update', [{ key: { remoteJid: chatId, id: messageId }, update: { message: null } }]);
  assert.equal(row(f).deleted, 0);
  f.gateway.socket.ev.emit('messages.update', [{ key: { remoteJid: chatId, id: messageId }, update: { message: null, messageStubType: WAMessageStubType.REVOKE } }]);
  assert.equal(row(f).deleted, 1);
  assert.equal(row(f).text, 'before');
});

test('linked-device edit observation updates text without changing original timestamp, ownership or sender', (t) => {
  const f = fixture(t);
  f.gateway.socket.ev.emit('messages.update', [{ key: { remoteJid: chatId, id: messageId }, update: {
    message: { editedMessage: { message: { conversation: 'after' } } }, messageTimestamp: 200
  } }]);
  assert.equal(row(f).text, 'after');
  assert.equal(row(f).timestamp, 100);
  assert.equal(row(f).from_me, 1);
  assert.equal(row(f).participant_id, self);
  assert.equal(JSON.parse(row(f).raw_json).key.fromMe, true);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM message_events WHERE event_type='message.edited'").get().n, 1);
});

test('editText sends the original key and reports acceptance without optimistic archive changes', async (t) => {
  const f = fixture(t);
  const result = await f.gateway.editText({ ...mutation, text: 'after' });
  assert.deepEqual(f.calls.sends[0].content, { text: 'after', edit: f.key });
  assert.equal(result.accepted, true); assert.equal(result.remoteVerified, false);
  assert.equal(result.state, 'accepted_not_confirmed');
  assert.equal(result.messageId, messageId); assert.equal(result.requestMessageId, 'REQUEST1');
  assert.equal(row(f).text, 'before'); assert.equal(row(f).deleted, 0);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM message_events WHERE event_type='message.edit_requested'").get().n, 1);
});

test('revokeMessage sends only the original key, records request and waits for linked-device observation', async (t) => {
  const f = fixture(t);
  const result = await f.gateway.revokeMessage(mutation);
  assert.deepEqual(f.calls.sends[0].content, { delete: f.key });
  assert.equal(result.state, 'accepted_not_confirmed'); assert.equal(result.remoteVerified, false);
  assert.equal(row(f).text, 'before'); assert.equal(row(f).deleted, 0);
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM message_events WHERE event_type='message.revoke_requested'").get().n, 1);
});

test('edit/revoke reject missing authorization, wrong account, malformed/missing targets and non-own messages', async (t) => {
  const f = fixture(t);
  for (const method of ['editText', 'revokeMessage']) {
    for (const change of [
      { confirm: false }, { confirm: undefined }, { expectedSelfJid: participant },
      { expectedSelfJid: self.replace('@', ':3@') }, { messageId: 'missing' },
      { messageId: 'contains space' }, { chatId: '441111111111' }, { chatId: 'status@broadcast' },
      { chatId: '120363000000001@newsletter' }, { chatId: chatId + ' ' }
    ]) await assert.rejects(f.gateway[method]({ ...mutation, text: 'after', ...change }));
  }
  assert.equal(f.calls.sends.length, 0);
  const incoming = fixture(t, { own: false });
  await assert.rejects(incoming.gateway.editText({ ...mutation, text: 'after' }), /Only a message sent/);
  await assert.rejects(incoming.gateway.revokeMessage(mutation), /Only a message sent/);
  assert.equal(incoming.calls.sends.length, 0);
});

test('edit rejects non-text and blank text; both actions reject deleted messages', async (t) => {
  const f = fixture(t, { type: 'image' });
  await assert.rejects(f.gateway.editText({ ...mutation, text: 'after' }), /Only ordinary text/);
  for (const text of ['', ' ', null, 'a'.repeat(60001)]) {
    await assert.rejects(f.gateway.editText({ ...mutation, text }), /text must/);
  }
  f.db.markDeleted(chatId, messageId);
  await assert.rejects(f.gateway.editText({ ...mutation, text: 'after' }), /already deleted/);
  await assert.rejects(f.gateway.revokeMessage(mutation), /already deleted/);
  assert.equal(f.calls.sends.length, 0);
});

test('reaction and read derive incoming group participant and ownership from the archive', async (t) => {
  const f = fixture(t, { own: false });
  await f.gateway.sendReaction({ chatId, messageId, emoji: '👍' });
  await f.gateway.markRead({ chatId, messageId });
  assert.deepEqual(f.calls.sends[0].content.react.key, f.key);
  assert.deepEqual(f.calls.reads[0], [f.key]);
});

test('legacy fromMe:false cannot replace a stored own key; explicit conflicts are rejected', async (t) => {
  const f = fixture(t);
  await f.gateway.sendReaction({ chatId, messageId, fromMe: false, emoji: '' });
  assert.equal(f.calls.sends[0].content.react.key.fromMe, true);
  assert.equal(f.calls.sends[0].content.react.text, '');
  for (const action of ['sendReaction', 'markRead']) {
    await assert.rejects(f.gateway[action]({ chatId, messageId, participant, emoji: '👍' }), /participant conflicts/);
    await assert.rejects(f.gateway[action]({ chatId, messageId: 'missing', emoji: '👍' }), /not found/);
  }
  const incoming = fixture(t, { own: false });
  await assert.rejects(incoming.gateway.markRead({ chatId, messageId, fromMe: true }), /fromMe conflicts/);
  const absentSender = fixture(t, { own: false, noParticipant: true });
  await assert.rejects(absentSender.gateway.markRead({ chatId, messageId }), /no exact sender/);
});

test('conflicting raw archive identity refuses before any action', async (t) => {
  const f = fixture(t);
  const info = JSON.parse(row(f).raw_json); info.key.id = 'OTHER';
  f.db.db.prepare('UPDATE messages SET raw_json=? WHERE chat_id=? AND id=?').run(JSON.stringify(info), chatId, messageId);
  await assert.rejects(f.gateway.revokeMessage(mutation), /identity is inconsistent/);
  assert.equal(f.calls.sends.length, 0);
});

test('text/media/edit/revoke/reaction never claim success without a returned message ID', async (t) => {
  const f = fixture(t, { sendResult: { key: {} } });
  await assert.rejects(f.gateway.sendText({ to: chatId, text: 'after' }), /uncertain.*no message ID/);
  await assert.rejects(f.gateway.sendMedia({ to: chatId, filePath: fileURLToPath(import.meta.url), asDocument: true }), /uncertain.*no message ID/);
  await assert.rejects(f.gateway.editText({ ...mutation, text: 'after' }), /uncertain.*no message ID/);
  await assert.rejects(f.gateway.revokeMessage(mutation), /uncertain.*no message ID/);
  await assert.rejects(f.gateway.sendReaction({ chatId, messageId, emoji: '👍' }), /uncertain.*no message ID/);
  assert.equal(row(f).text, 'before'); assert.equal(row(f).deleted, 0);
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM message_events').get().n, 0);
});

// Static connection-configuration guard only: no real WhatsApp connection is opened.
// Behavioral tests above separately exercise explicit archive writes and incoming updates.
test('connection configuration disables locally synthesized outbound events', () => {
  const source = fs.readFileSync(new URL('../src/whatsapp.mjs', import.meta.url), 'utf8');
  assert.match(source, /emitOwnEvents:\s*false/);
  assert.doesNotMatch(source, /emitOwnEvents:\s*true/);
});
