// Performs every message and group action once through the HTTP API and returns what the recipient
// decrypted and which group requests reached the server.
//   node sim/actions.mjs <gateway-dir> [server-dir]
// Diff the output of two checkouts to see whether a library upgrade changed what is sent.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSim } from './run.mjs';

const SELF = '15550000001@s.whatsapp.net';
const PERSON = '15550000002@s.whatsapp.net';
const NEWCOMER = '15550000003@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';

export async function runActions(sim) {
  const steps = [];
  const names = new Map();
  let count = 0;
  const tidy = value => JSON.parse([...names].reduce((s, [id, name]) => s.replaceAll(id, name), JSON.stringify(value, (key, v) =>
    ['messageContextInfo', 'timestampMs', 'senderTimestampMs', 'senderKeyDistributionMessage'].includes(key) ? undefined : v)));
  const post = async (name, route, body, expected) => {
    const event = expected === 'group' ? 'group-write' : expected === 'receipt' ? 'reply' : 'sent';
    const before = sim.of(event).length;
    const { status, body: result } = await sim.call('POST', route, body, `sim-action-${++count}`);
    const messageId = result.requestMessageId ?? result.messageId;
    if (event === 'sent' && messageId) names.set(messageId, `<${name}>`);
    if (status < 300) await sim.waitFor(name, () => sim.of(event).length > before);
    steps.push({ name, status, state: result.state, error: result.error, wire: sim.of(event).slice(before).map(({ event: _, ...rest }) => rest) });
    return messageId;
  };
  const own = { confirm: true, expectedSelfJid: SELF };
  const hello = await sim.waitFor('the incoming message', async () => (await sim.call('GET', '/v1/messages?q=hello')).body.data[0]);

  const direct = await post('text', '/v1/messages/text', { to: PERSON, text: 'Hello' });
  await post('reply', '/v1/messages/text', { to: hello.chat_id, text: 'Reply', quotedMessageId: hello.id });
  await post('edit', '/v1/messages/edit', { ...own, chatId: PERSON, messageId: direct, text: 'Edited' });
  await post('reaction', '/v1/messages/reaction', { chatId: hello.chat_id, messageId: hello.id, emoji: '👍' });
  await post('revoke', '/v1/messages/revoke', { ...own, chatId: PERSON, messageId: direct });
  await post('read', '/v1/messages/read', { chatId: hello.chat_id, messageId: hello.id }, 'receipt');
  const shared = await post('group text', '/v1/messages/text', { to: GROUP, text: 'Hi @15550000002', mentions: [PERSON] });
  await post('group edit', '/v1/messages/edit', { ...own, chatId: GROUP, messageId: shared, text: 'Edited' });
  await post('group revoke', '/v1/messages/revoke', { ...own, chatId: GROUP, messageId: shared });

  const target = { ...own, groupId: GROUP, expectedSubject: 'Project' };
  for (const action of ['add', 'promote', 'demote', 'remove']) {
    await post(`group ${action}`, '/v1/groups/participants', { ...target, participantJid: NEWCOMER, action }, 'group');
  }
  await post('group description', '/v1/groups/profile', { ...target, field: 'description', value: 'About' }, 'group');
  await post('group subject', '/v1/groups/profile', { ...target, field: 'subject', value: 'Renamed' }, 'group');
  await post('group create', '/v1/groups', { ...own, subject: 'New group', participants: [PERSON] }, 'group');
  return tidy(steps);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [gateway, server = gateway] = process.argv.slice(2).map(dir => path.resolve(dir));
  const sim = await startSim({ gateway, server });
  try { console.log(JSON.stringify(await runActions(sim), null, 1)); } finally { await sim.stop(); }
  if (sim.of('sim-error').length || sim.output()) console.error(JSON.stringify(sim.of('sim-error')), sim.output());
}
