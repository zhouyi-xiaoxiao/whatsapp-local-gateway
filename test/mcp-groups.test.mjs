import test from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { buildServer } from '../src/mcp-server.mjs';

// In-process MCP and injected HTTP only; no sockets, real credentials, archive,
// group changes, live WhatsApp instance, or desktop application are used.
function transportPair() {
  const sides = [{}, {}];
  for (const [index, side] of sides.entries()) {
    side.start = async () => {};
    side.send = async (message) => queueMicrotask(() => sides[1 - index].onmessage?.(structuredClone(message)));
    side.close = async () => { const close = side.onclose; side.onclose = undefined; close?.(); };
  }
  return sides;
}
async function harness(t, responder = () => ({ state: 'needs_verification' })) {
  const requests = [];
  const server = buildServer({
    apiKeyReader: () => 'offline-group-contract-not-a-real-key',
    fetchImpl: async (url, options) => {
      const request = {
        pathname: url.pathname, query: Object.fromEntries(url.searchParams),
        method: options.method, headers: options.headers,
        body: options.body === undefined ? undefined : JSON.parse(options.body)
      };
      requests.push(request);
      const result = await responder(request);
      return result instanceof Response ? result : new Response(JSON.stringify(result), {
        headers: { 'content-type': 'application/json' }
      });
    }
  });
  const client = new Client({ name: 'offline-group-contract', version: '1.0.0' });
  const [serverTransport, clientTransport] = transportPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  t.after(async () => { await client.close(); await server.close(); });
  return { client, requests };
}
async function fail(client, name, args) {
  let result;
  try { result = await client.callTool({ name, arguments: args }); }
  catch (error) { return String(error); }
  assert.equal(result.isError, true, `Expected ${name} to fail`);
  return result.content.map((entry) => entry.text || '').join('\n');
}
const GROUP = '120363000000000002@g.us';
const SELF = '445550000006@s.whatsapp.net';
const MEMBER = '445550000007@s.whatsapp.net';
const LID = '999000000001@lid';
const KEY = 'one-group-action-0001';
const group = { groupId: GROUP, expectedSubject: 'Exactly this group', expectedSelfJid: SELF };
const member = { ...group, participantJid: MEMBER, action: 'remove' };
const profile = { ...group, field: 'subject', value: 'Explicit replacement' };
const confirmation = { confirm: true, idempotencyKey: KEY };

test('MCP adds five strict group tools with read/write annotations and preserves total 25', async (t) => {
  const { client, requests } = await harness(t);
  const { tools } = await client.listTools();
  assert.equal(tools.length, 25);
  for (const name of ['find_member_groups', 'preview_group_member_change', 'change_group_member', 'preview_group_profile_change', 'change_group_profile']) {
    const tool = tools.find((tool) => tool.name === `whatsapp_${name}`);
    assert.ok(tool, name);
    assert.equal(tool.inputSchema.additionalProperties, false, name);
    assert.equal(tool.annotations.openWorldHint, true, name);
    assert.equal(tool.annotations.idempotentHint, true, name);
    const write = name.startsWith('change_');
    assert.equal(tool.annotations.readOnlyHint, !write, name);
    assert.equal(tool.annotations.destructiveHint, write, name);
    if (write) {
      assert.ok(tool.inputSchema.required.includes('confirm'));
      assert.ok(tool.inputSchema.required.includes('idempotencyKey'));
      assert.equal(tool.inputSchema.properties.idempotencyKey.minLength, 8);
      assert.equal(tool.inputSchema.properties.idempotencyKey.maxLength, 200);
    }
  }
  assert.equal(requests.length, 0);
});

test('MCP member-group finder makes exactly one GET and preserves incomplete identity coverage', async (t) => {
  const observed = {
    data: [{ groupId: GROUP, subject: group.expectedSubject }], count: 1,
    coverage: 'current protocol group listing only', unresolvedIdentityGroups: ['120363000000000003@g.us'], complete: false
  };
  const { client, requests } = await harness(t, () => observed);
  for (const participantJid of [MEMBER, LID]) {
    const result = await client.callTool({ name: 'whatsapp_find_member_groups', arguments: { participantJid } });
    assert.deepEqual(result.structuredContent, observed);
    assert.equal(requests.at(-1).method, 'GET');
    assert.equal(requests.at(-1).pathname, '/v1/groups/member-groups');
    assert.deepEqual(requests.at(-1).query, { participantJid });
    assert.equal(requests.at(-1).body, undefined);
  }
  assert.equal(requests.length, 2);
});

test('MCP previews route only one exact read-only POST without key or confirmation', async (t) => {
  const { client, requests } = await harness(t, () => ({ dryRun: true, effects: [], state: 'needs_verification' }));
  for (const [name, body, pathname] of [
    ['whatsapp_preview_group_member_change', member, '/v1/groups/participants/preview'],
    ['whatsapp_preview_group_profile_change', profile, '/v1/groups/profile/preview']
  ]) {
    const result = await client.callTool({ name, arguments: body });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.dryRun, true);
    const request = requests.at(-1);
    assert.equal(request.pathname, pathname);
    assert.equal(request.method, 'POST');
    assert.deepEqual(request.body, body);
    assert.equal(request.headers['idempotency-key'], undefined);
  }
  assert.equal(requests.length, 2);
});

test('MCP member mutation supports each single action and sends exact body/key', async (t) => {
  const { client, requests } = await harness(t, () => ({ state: 'verified', membershipVerified: true }));
  for (const action of ['add', 'remove', 'promote', 'demote']) {
    const body = { ...member, action, participantJid: action === 'add' ? LID : MEMBER, confirm: true };
    const result = await client.callTool({ name: 'whatsapp_change_group_member', arguments: { ...body, idempotencyKey: KEY } });
    assert.equal(result.isError, undefined);
    assert.equal(requests.at(-1).pathname, '/v1/groups/participants');
    assert.equal(requests.at(-1).method, 'POST');
    assert.equal(requests.at(-1).headers['idempotency-key'], KEY);
    assert.deepEqual(requests.at(-1).body, body);
  }
  assert.equal(requests.length, 4);
});

test('MCP mutations preserve verified/no_change/needs_verification/rejected without success inflation', async (t) => {
  let observed;
  const { client, requests } = await harness(t, () => observed);
  for (const state of ['verified', 'no_change', 'needs_verification', 'rejected']) {
    observed = { ok: true, state, upstream: { status: state === 'rejected' ? 403 : 200 }, verified: state === 'verified', detail: 'fresh metadata scope only' };
    for (const [name, body] of [['whatsapp_change_group_member', member], ['whatsapp_change_group_profile', profile]]) {
      const result = await client.callTool({ name, arguments: { ...body, ...confirmation } });
      assert.deepEqual(result.structuredContent, observed);
      assert.equal(Object.hasOwn(result.structuredContent, 'remoteVerified'), false);
    }
  }
  assert.equal(requests.length, 8);
});

test('MCP profile permits explicit description clearing and 100 Unicode code point subjects', async (t) => {
  const { client, requests } = await harness(t);
  for (const body of [
    { ...group, field: 'description', value: '' },
    { ...group, field: 'subject', value: '🎊'.repeat(100) },
    { ...group, expectedSubject: '🎊'.repeat(100), field: 'description', value: '📝'.repeat(2048) }
  ]) {
    const result = await client.callTool({ name: 'whatsapp_change_group_profile', arguments: { ...body, ...confirmation } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(requests.at(-1).body, { ...body, confirm: true });
    assert.equal(requests.at(-1).pathname, '/v1/groups/profile');
  }
  assert.equal(requests.length, 3);
});

test('MCP group tools reject absent confirmation, unsafe keys, guessed/bulk identities, stale-name omission and extras before HTTP', async (t) => {
  const { client, requests } = await harness(t);
  for (const missing of ['confirm', 'idempotencyKey', 'expectedSelfJid', 'expectedSubject', 'groupId', 'participantJid', 'action']) {
    const args = { ...member, ...confirmation }; delete args[missing];
    await fail(client, 'whatsapp_change_group_member', args);
  }
  for (const args of [
    { ...member, ...confirmation, confirm: false },
    { ...member, ...confirmation, participantJid: 'Display Name' },
    { ...member, ...confirmation, participantJid: '+445550000007' },
    { ...member, ...confirmation, participantJid: `${MEMBER}:4` },
    { ...member, ...confirmation, participantJid: GROUP },
    { ...member, ...confirmation, participantJid: [MEMBER, LID] },
    { ...member, ...confirmation, action: 'invite' },
    { ...member, ...confirmation, groupId: '../groups' },
    { ...member, ...confirmation, expectedSubject: '' },
    { ...member, ...confirmation, expectedSubject: ' Wrong whitespace ' },
    { ...member, ...confirmation, idempotencyKey: 'unsafe key' },
    { ...member, ...confirmation, idempotencyKey: 'short' },
    { ...member, ...confirmation, idempotencyKey: 'x'.repeat(201) },
    { ...member, ...confirmation, force: true }
  ]) await fail(client, 'whatsapp_change_group_member', args);
  await fail(client, 'whatsapp_preview_group_member_change', { ...member, ...confirmation });
  await fail(client, 'whatsapp_preview_group_profile_change', { ...profile, confirm: true });
  await fail(client, 'whatsapp_find_member_groups', { participantJid: MEMBER, allGroups: true });
  await fail(client, 'whatsapp_find_member_groups', { participantJid: 'Display Name' });
  assert.equal(requests.length, 0);
});

test('MCP profile rejects unknown fields and invalid Unicode-aware subject/description lengths before HTTP', async (t) => {
  const { client, requests } = await harness(t);
  for (const body of [
    { ...profile, field: 'icon' },
    { ...profile, value: '' },
    { ...profile, value: '🎊'.repeat(101) },
    { ...profile, value: ' trimmed ' },
    { ...profile, value: 'line\nbreak' },
    { ...profile, field: 'description', value: '📝'.repeat(2049) },
    { ...profile, expectedSubject: 'x'.repeat(101) }
  ]) await fail(client, 'whatsapp_change_group_profile', { ...body, ...confirmation });
  assert.equal(requests.length, 0);
});

test('MCP group management does not retry or fall back after permission/rate errors or lost transport', async (t) => {
  let status = 403;
  const { client, requests } = await harness(t, () => {
    if (status === 0) throw new Error('transport result unknown');
    return new Response(JSON.stringify({ error: status === 403 ? 'admin required' : 'rate limited' }), { status });
  });
  assert.match(await fail(client, 'whatsapp_change_group_member', { ...member, ...confirmation }), /HTTP 403: admin required/);
  status = 429;
  assert.match(await fail(client, 'whatsapp_change_group_profile', { ...profile, ...confirmation }), /HTTP 429: rate limited/);
  status = 0;
  assert.match(await fail(client, 'whatsapp_change_group_member', { ...member, ...confirmation }), /transport result unknown/);
  assert.equal(requests.length, 3);
  assert.ok(requests.every((request) => request.headers['idempotency-key'] === KEY));
});
