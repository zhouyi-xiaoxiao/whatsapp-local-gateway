import test from 'node:test';
import assert from 'node:assert/strict';
import { WhatsAppGateway } from '../src/whatsapp.mjs';

const logger = {
  child() { return this; },
  info() {}, warn() {}, error() {}, debug() {}
};

function buildGateway() {
  const sent = [];
  const archived = [];
  const db = {
    getRawMessage() { return null; },
    upsertMessage(message, source) { archived.push({ message, source }); }
  };
  const gateway = new WhatsAppGateway({ config: {}, db, logger });
  gateway.state.connection = 'connected';
  gateway.socket = {
    async groupMetadata() {
      return {
        participants: [
          { id: '999000000010@lid', phoneNumber: '48555000009@s.whatsapp.net' }
        ]
      };
    },
    async sendMessage(jid, content, options) {
      sent.push({ jid, content, options });
      return {
        key: { remoteJid: jid, id: `M${sent.length}`, fromMe: true },
        messageTimestamp: 1788348000,
        message: content
      };
    }
  };
  return { gateway, sent, archived };
}

test('sendText preserves baseline plain-text payload', async () => {
  const { gateway, sent } = buildGateway();
  const result = await gateway.sendText({ to: '445550000005', text: 'hello' });
  assert.deepEqual(sent[0], {
    jid: '445550000005@s.whatsapp.net',
    content: { text: 'hello' },
    options: undefined
  });
  assert.deepEqual(result.mentionedJids, []);
});

test('sendText passes text through unchanged, including a literal backslash-n', async () => {
  const { gateway, sent } = buildGateway();
  const text = 'a\\nb';
  const result = await gateway.sendText({ to: '445550000005', text });
  assert.equal(sent[0].content.text, text);
  assert.equal(sent[0].content.text.length, 4);
});

test('sendText emits true group mention payload and de-duplicates JIDs', async () => {
  const { gateway, sent, archived } = buildGateway();
  const result = await gateway.sendText({
    to: '120363000000000004@g.us',
    text: '@999000000010 please check',
    mentions: ['999000000010@lid', '999000000010@lid']
  });
  assert.deepEqual(sent[0].content, {
    text: '@999000000010 please check',
    mentions: ['999000000010@lid']
  });
  assert.deepEqual(result.mentionedJids, ['999000000010@lid']);
  assert.equal(archived[0].source, 'outbound-api');
});

test('sendText rejects a hidden, non-rendered or non-participant mention', async () => {
  const { gateway } = buildGateway();
  await assert.rejects(
    gateway.sendText({
      to: '120363000000000004@g.us',
      text: 'please check',
      mentions: ['999000000010@lid']
    }),
    /visible mention marker/
  );
  await assert.rejects(
    gateway.sendText({
      to: '120363000000000004@g.us',
      text: '@111111111111 please check',
      mentions: ['111111111111@lid']
    }),
    /not a current group participant/
  );
  await assert.rejects(
    gateway.sendText({
      to: '120363000000000004@g.us',
      text: '@120363000000000004 please check',
      mentions: ['120363000000000004@g.us']
    }),
    /identify WhatsApp participants/
  );
});
