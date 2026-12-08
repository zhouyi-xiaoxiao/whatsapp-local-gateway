import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { WhatsAppGateway } from '../src/whatsapp.mjs';

const logger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };

async function deliver(config) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return { ok: true, status: 200 }; };
  try {
    const gateway = new WhatsAppGateway({ config, db: {}, logger });
    await gateway.dispatchWebhook('message', { id: 'M1' });
  } finally {
    globalThis.fetch = original;
  }
  return calls;
}

test('no webhook request is made unless webhookUrl is set', async () => {
  assert.deepEqual(await deliver({ webhookUrl: null }), []);
});

test('webhook delivery is signed and does not follow redirects', async () => {
  const [call] = await deliver({ webhookUrl: 'https://example.com/hook', webhookSecret: 'shared-secret' });
  assert.equal(call.url, 'https://example.com/hook');
  assert.equal(call.options.method, 'POST');
  assert.equal(call.options.redirect, 'error');
  const expected = crypto.createHmac('sha256', 'shared-secret').update(call.options.body).digest('hex');
  assert.equal(call.options.headers['x-whatsapp-gateway-signature'], `sha256=${expected}`);
  assert.deepEqual(Object.keys(JSON.parse(call.options.body)), ['event', 'occurredAt', 'data']);
});
