import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { buildServer } from '../src/mcp-server.mjs';

// In-process MCP JSON-RPC plus injected HTTP: no live port, credentials,
// runtime directory, account, message, or device is touched by this suite.
function transportPair() {
  const sides = [{}, {}];
  sides.forEach((side, index) => {
    side.start = async () => {};
    side.send = async (message) => {
      const peer = sides[1 - index];
      queueMicrotask(() => peer.onmessage?.(structuredClone(message)));
    };
    side.close = async () => {
      const onclose = side.onclose;
      side.onclose = undefined;
      onclose?.();
    };
  });
  return sides;
}
const CHAT = '445550000005@s.whatsapp.net';
const SELF = '445550000006@s.whatsapp.net';
const GROUP = '120363000000000002@g.us';
const KEY = 'contract-action-0001';

async function harness(t, responder = () => ({ ok: true })) {
  const requests = [];
  const server = buildServer({
    apiKeyReader: () => 'offline-contract-test-not-a-real-key',
    fetchImpl: async (url, options) => {
      const request = {
        pathname: url.pathname, query: Object.fromEntries(url.searchParams),
        method: options.method, headers: options.headers,
        body: options.body === undefined ? undefined : JSON.parse(options.body)
      };
      requests.push(request);
      const result = await responder(request);
      if (result instanceof Response) return result;
      return new Response(JSON.stringify(result), {
        status: 200, headers: { 'content-type': 'application/json' }
      });
    }
  });
  const client = new Client({ name: 'offline-whatsapp-contract', version: '1.0.0' });
  const [serverTransport, clientTransport] = transportPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return { client, requests };
}
async function callError(client, name, args) {
  let result;
  try { result = await client.callTool({ name, arguments: args }); }
  catch (error) { return String(error); }
  assert.equal(result.isError, true, `Expected ${name} to fail`);
  return result.content.map((entry) => entry.text || '').join('\n');
}

test('MCP preserves prior 20 tools and adds 5 group-management tools', async (t) => {
  const { client, requests } = await harness(t);
  const { tools } = await client.listTools();
  const baseline = ['status', 'preview_group', 'create_group', 'list_chats', 'list_contacts',
    'search_messages', 'get_coverage', 'request_earlier_history', 'send_text', 'send_media', 'react', 'mark_read'];
  const added = ['capabilities', 'list_groups', 'get_group', 'account_standing', 'get_message_events',
    'get_operation', 'edit_text', 'revoke_message'];
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [...baseline, ...added, 'find_member_groups', 'preview_group_member_change', 'change_group_member', 'preview_group_profile_change', 'change_group_profile'].map((name) => `whatsapp_${name}`).sort());
  for (const name of added) {
    const tool = tools.find((tool) => tool.name === `whatsapp_${name}`);
    assert.equal(tool.inputSchema.additionalProperties, false, name);
    const write = ['edit_text', 'revoke_message'].includes(name);
    assert.equal(tool.annotations.readOnlyHint, !write, name);
    assert.equal(tool.annotations.destructiveHint, write, name);
    assert.equal(tool.annotations.idempotentHint, true, name);
  }
  assert.equal(requests.length, 0);
});

test('MCP status and new read tools route exact authenticated GET requests', async (t) => {
  const { client, requests } = await harness(t, (request) => ({ observedPath: request.pathname }));
  const cases = [
    ['status', {}, '/v1/status'],
    ['capabilities', {}, '/v1/capabilities'],
    ['list_groups', {}, '/v1/groups'],
    ['get_group', { groupId: GROUP }, `/v1/groups/${encodeURIComponent(GROUP)}`],
    ['account_standing', {}, '/v1/account/standing'],
    ['get_message_events', { chatId: CHAT, messageId: 'ORIGINAL-1' }, '/v1/message-events'],
    ['get_operation', { idempotencyKey: KEY }, `/v1/operations/${KEY}`]
  ];
  for (const [name, args, pathname] of cases) {
    const result = await client.callTool({ name: `whatsapp_${name}`, arguments: args });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.observedPath, pathname);
    assert.equal(requests.at(-1).method, 'GET');
    assert.equal(requests.at(-1).body, undefined);
    assert.equal(requests.at(-1).headers['x-api-key'], 'offline-contract-test-not-a-real-key');
  }
  assert.deepEqual(requests.find((r) => r.pathname === '/v1/message-events').query, {
    chatId: CHAT, messageId: 'ORIGINAL-1', limit: '50'
  });
});

test('MCP new read tools reject extra fields, broad events, path injection and oversized limits before HTTP', async (t) => {
  const { client, requests } = await harness(t);
  for (const [name, args] of [
    ['capabilities', { send: true }],
    ['get_group', { groupId: '../account/standing' }],
    ['get_operation', { idempotencyKey: '../status' }],
    ['get_message_events', { chatId: CHAT }],
    ['get_message_events', { chatId: CHAT, messageId: 'M1', limit: 101 }],
    ['get_message_events', { chatId: 'status@broadcast', messageId: 'M1' }]
  ]) await callError(client, `whatsapp_${name}`, args);
  assert.equal(requests.length, 0);
});

test('MCP edit and revoke require explicit account/action and preserve accepted-not-confirmed boundary', async (t) => {
  const { client, requests } = await harness(t, (request) => request.pathname === '/v1/chats'
    ? { data: [{ id: CHAT }] }
    : { ok: true, status: 'confirmed', remoteVerified: true });
  for (const action of ['edit_text', 'revoke_message']) {
    const args = { chatId: CHAT, messageId: 'ORIGINAL-1', expectedSelfJid: SELF, confirm: true, idempotencyKey: KEY };
    if (action === 'edit_text') args.text = 'Authorized replacement';
    const result = await client.callTool({ name: `whatsapp_${action}`, arguments: args });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.status, 'accepted_not_confirmed');
    assert.equal(result.structuredContent.remoteVerified, false);
    assert.equal(result.structuredContent.idempotencyKey, KEY);
    const request = requests.at(-1);
    assert.equal(request.pathname, action === 'edit_text' ? '/v1/messages/edit' : '/v1/messages/revoke');
    assert.equal(request.method, 'POST');
    assert.equal(request.headers['idempotency-key'], KEY);
    const { idempotencyKey, ...body } = args;
    assert.deepEqual(request.body, body);
  }
});

test('MCP edit and revoke fail closed without authorization or exact archived target', async (t) => {
  const { client, requests } = await harness(t, () => ({ data: [] }));
  const valid = { chatId: CHAT, messageId: 'ORIGINAL-1', expectedSelfJid: SELF, confirm: true, idempotencyKey: KEY };
  for (const missing of ['confirm', 'expectedSelfJid', 'messageId', 'idempotencyKey']) {
    const args = { ...valid }; delete args[missing];
    await callError(client, 'whatsapp_revoke_message', args);
  }
  await callError(client, 'whatsapp_edit_text', { ...valid, text: '' });
  await callError(client, 'whatsapp_revoke_message', { ...valid, confirm: false });
  await callError(client, 'whatsapp_revoke_message', { ...valid, extra: true });
  assert.equal(requests.length, 0);
  assert.match(await callError(client, 'whatsapp_revoke_message', valid), /not an exact locally archived chat ID/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].method, 'GET');
});

test('MCP reaction supports removal and omits misleading fromMe default', async (t) => {
  const { client, requests } = await harness(t, (request) => request.pathname === '/v1/chats'
    ? { data: [{ id: CHAT }] } : { accepted: true });
  const result = await client.callTool({ name: 'whatsapp_react', arguments: {
    chatId: CHAT, messageId: 'ORIGINAL-1', emoji: '', idempotencyKey: KEY
  } });
  assert.equal(result.isError, undefined);
  assert.equal(requests.at(-1).body.emoji, '');
  assert.equal(Object.hasOwn(requests.at(-1).body, 'fromMe'), false);
  const { tools } = await client.listTools();
  for (const name of ['whatsapp_react', 'whatsapp_mark_read']) {
    const field = tools.find((tool) => tool.name === name).inputSchema.properties.fromMe;
    assert.equal(Object.hasOwn(field, 'default'), false);
  }
});

test('MCP message action keys follow the shared 8–200 safe-character contract', async (t) => {
  const { client, requests } = await harness(t);
  const { tools } = await client.listTools();
  for (const name of ['send_text', 'send_media', 'react', 'mark_read', 'edit_text', 'revoke_message', 'get_operation']) {
    const schema = tools.find((tool) => tool.name === `whatsapp_${name}`).inputSchema.properties.idempotencyKey;
    assert.equal(schema.minLength, 8, name);
    assert.equal(schema.maxLength, 200, name);
    assert.ok(schema.pattern, name);
  }
  await callError(client, 'whatsapp_get_operation', { idempotencyKey: 'invalid key' });
  await callError(client, 'whatsapp_get_operation', { idempotencyKey: 'short' });
  assert.equal(requests.length, 0);
});

test('MCP gateway errors never cause automatic retry', async (t) => {
  const { client, requests } = await harness(t, () => new Response(JSON.stringify({ error: 'rate limited' }), { status: 429 }));
  assert.match(await callError(client, 'whatsapp_account_standing', {}), /HTTP 429: rate limited/);
  assert.equal(requests.length, 1);
});

test('MCP existing media path guard rejects relative file paths before HTTP', async (t) => {
  const { client, requests } = await harness(t);
  assert.match(await callError(client, 'whatsapp_send_media', {
    to: CHAT, filePath: 'relative-file.txt', idempotencyKey: KEY
  }), /absolute local path/);
  assert.equal(requests.length, 0);
});
