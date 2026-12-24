// A minimal model of the WhatsApp server, loaded inside the gateway process by sim/preload.mjs.
// All accounts, keys and groups are made up. SIM_SCENARIO (JSON) selects the behaviour:
//   paired    false: offer pairing QR codes; true: accept the login
//   statuses  contact statuses to deliver: [{ id, kind: 'plain'|'undecryptable'|'empty', offline }]
//   limitMs   stands in for the 50 minutes after which the real server closes a stream that still
//             has an unacknowledged <status> (Baileys issue #2858)
//   strict    a retry receipt alone does not count as an answer to a status
import { randomInt } from 'node:crypto';
import { EventEmitter } from 'node:events';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const scenario = { paired: true, statuses: [], limitMs: 1500, strict: false, ...JSON.parse(process.env.SIM_SCENARIO || '{}') };
const load = file => import(pathToFileURL(path.join(process.env.SIM_BAILEYS, 'lib', file)).href);
const { decodeBinaryNode } = await load('WABinary/index.js');
const log = (event, extra = {}) => process.send?.({ event, ...extra });

// User n has the phone JID 1555000000n and the LID 10000000000000n. User 1 is the linked account.
export const pnOf = n => `1555000000${n}@s.whatsapp.net`;
export const lidOf = n => `10000000000000${n}@lid`;
const userOf = jid => Number(/^(?:1555000000|10000000000000)(\d)(?=[:@]|$)/.exec(String(jid).replace('+', ''))?.[1]);
const GROUP = '120363000000000001';
const group = { subject: 'Project', description: null, members: new Map([[1, 'admin'], [2, null]]) };

const now = () => String(Math.floor(Date.now() / 1000));
const child = (node, tag) => Array.isArray(node?.content) ? node.content.find(n => n.tag === tag) : undefined;
const children = (node, tag) => Array.isArray(node?.content) ? node.content.filter(n => n.tag === tag) : [];
const uint = (value, size) => { const b = Buffer.alloc(size); b.writeUIntBE(value, 0, size); return b; };
const text = value => [{ tag: 'plaintext', attrs: {}, content: Buffer.concat([Buffer.from([10, Buffer.byteLength(value)]), Buffer.from(value)]) }];
const body = { plain: text, undecryptable: () => [{ tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: Buffer.alloc(80, 7) }], empty: () => [] };

// The Noise layer: no encryption, one node per frame.
export const makeNoiseHandler = () => ({
  encrypt: x => x, decrypt: x => x, authenticate() {}, mixIntoKey() {},
  finishInit: async () => {}, processHandshake: () => Buffer.alloc(48),
  encodeFrame: x => x, decodeFrame: async (node, onFrame) => onFrame(node)
});

// One recipient device with its own Signal identity, so the test can read what was really sent.
const devices = new Map();
async function device(n) {
  if (!devices.has(n)) devices.set(n, (async () => {
    const lib = await load('index.js');
    const { makeLibSignalRepository } = await load('Signal/libsignal.js');
    const quiet = { level: 'silent', child: () => quiet, trace() {}, debug() {}, info() {}, warn() {}, error() {} };
    // Kept on disk so that a conversation can continue after the gateway is restarted.
    const { state, saveCreds } = await lib.useMultiFileAuthState(path.join(process.env.SIM_PEERS, String(n)));
    await saveCreds();
    const keys = lib.addTransactionCapability(state.keys, quiet, { maxCommitRetries: 1, delayBetweenTriesMs: 1 });
    return { lib, creds: state.creds, keys, signal: makeLibSignalRepository({ creds: state.creds, keys }, quiet, async () => []) };
  })());
  return devices.get(n);
}
async function keyBundle(jid) {
  const { lib, creds, keys } = await device(userOf(jid));
  const signed = creds.signedPreKey;
  const preKeyId = randomInt(1, 0xffffff); // one-time keys are never handed out twice
  const preKey = lib.Curve.generateKeyPair();
  await keys.set({ 'pre-key': { [preKeyId]: preKey } });
  return { tag: 'user', attrs: { jid }, content: [
    { tag: 'registration', attrs: {}, content: uint(creds.registrationId, 4) },
    { tag: 'type', attrs: {}, content: Buffer.from([5]) },
    { tag: 'identity', attrs: {}, content: Buffer.from(creds.signedIdentityKey.public) },
    { tag: 'skey', attrs: {}, content: [{ tag: 'id', attrs: {}, content: uint(signed.keyId, 3) },
      { tag: 'value', attrs: {}, content: Buffer.from(signed.keyPair.public) }, { tag: 'signature', attrs: {}, content: Buffer.from(signed.signature) }] },
    { tag: 'key', attrs: {}, content: [{ tag: 'id', attrs: {}, content: uint(preKeyId, 3) }, { tag: 'value', attrs: {}, content: Buffer.from(preKey.public) }] }
  ] };
}
const GATEWAY = '15550000001:5@s.whatsapp.net';
async function readMessage(node) {
  const from = GATEWAY;
  const direct = children(node, 'enc').filter(e => e.attrs.type !== 'skmsg');
  const targets = [...children(child(node, 'participants'), 'to').map(t => [t.attrs.jid, child(t, 'enc')]), ...direct.map(e => [node.attrs.to, e])];
  const received = {};
  const decode = (lib, data) => lib.proto.Message.toObject(lib.proto.Message.decode(lib.unpadRandomMax16(data)), { bytes: String, longs: String, enums: String });
  for (const [jid, enc] of targets) {
    const { lib, signal } = await device(userOf(jid));
    const message = decode(lib, await signal.decryptMessage({ jid: from, type: enc.attrs.type, ciphertext: enc.content }));
    const item = message.senderKeyDistributionMessage;
    if (item) {
      const raw = { groupId: item.groupId, axolotlSenderKeyDistributionMessage: Buffer.from(item.axolotlSenderKeyDistributionMessage, 'base64') };
      await signal.processSenderKeyDistributionMessage({ item: raw, authorJid: from });
    }
    received[userOf(jid)] = message;
  }
  const shared = children(node, 'enc').find(e => e.attrs.type === 'skmsg');
  if (shared) {
    for (const n of [...group.members.keys()].filter(n => devices.has(n))) {
      const { lib, signal } = await device(n);
      received[n] = decode(lib, await signal.decryptGroupMessage({ group: node.attrs.to, authorJid: from, msg: shared.content }));
    }
  }
  return received;
}

// User 2 writes to the gateway on the Signal session that already exists between them.
// `introduce` also hands over the sender key, which happens once per group.
async function writeMessage({ id, text: conversation, to, introduce }) {
  const { lib, signal } = await device(2);
  const encrypt = async message => {
    const { type, ciphertext } = await signal.encryptMessage({ jid: GATEWAY, data: lib.encodeWAMessage(message) });
    return { tag: 'enc', attrs: { v: '2', type }, content: Buffer.from(ciphertext) };
  };
  const attrs = { id, type: 'text', t: now() };
  if (to !== 'group') return { tag: 'message', attrs: { ...attrs, from: lidOf(2), sender_pn: pnOf(2) }, content: [await encrypt({ conversation })] };
  const groupId = `${GROUP}@g.us`;
  const { ciphertext, senderKeyDistributionMessage } = await signal.encryptGroupMessage({ group: groupId, meId: lidOf(2), data: lib.encodeWAMessage({ conversation }) });
  return { tag: 'message', attrs: { ...attrs, from: groupId, participant: lidOf(2), participant_pn: pnOf(2), addressing_mode: 'lid' }, content: [
    ...(introduce ? [await encrypt({ senderKeyDistributionMessage: { groupId, axolotlSenderKeyDistributionMessage: senderKeyDistributionMessage } })] : []),
    { tag: 'enc', attrs: { v: '2', type: 'skmsg' }, content: Buffer.from(ciphertext) }] };
}

const groupNode = () => ({ tag: 'group', attrs: { id: GROUP, subject: group.subject, s_t: '1760000000', creation: '1760000000', creator: lidOf(1), creator_pn: pnOf(1), addressing_mode: 'lid' }, content: [
  ...(group.description == null ? [] : [{ tag: 'description', attrs: { id: 'DESC', participant: lidOf(1), t: '1760000000' }, content: [{ tag: 'body', attrs: {}, content: Buffer.from(group.description) }] }]),
  ...[...group.members].map(([n, admin]) => ({ tag: 'participant', attrs: { jid: lidOf(n), phone_number: pnOf(n), ...(admin ? { type: admin } : {}) } }))
] });
function answerGroup(node) {
  if (node.attrs.type === 'get') return child(node, 'participating') ? [{ tag: 'groups', attrs: {}, content: [groupNode()] }] : [groupNode()];
  const [action] = node.content;
  const targets = children(action, 'participant').map(p => p.attrs.jid);
  const value = c => c == null ? null : Buffer.from(c).toString();
  log('group-write', { action: action.tag, participants: targets, value: action.tag === 'subject' ? value(action.content) : action.tag === 'description' ? value(child(action, 'body')?.content) : action.attrs.subject });
  if (action.tag === 'create') { group.subject = action.attrs.subject; group.members = new Map([[1, 'admin'], ...targets.map(jid => [userOf(jid), null])]); return [groupNode()]; }
  if (action.tag === 'subject') group.subject = value(action.content);
  if (action.tag === 'description') group.description = value(child(action, 'body')?.content);
  for (const jid of targets) {
    if (action.tag === 'remove') group.members.delete(userOf(jid));
    else group.members.set(userOf(jid), action.tag === 'promote' ? 'admin' : null);
  }
  return [{ tag: action.tag, attrs: {}, content: targets.map(jid => ({ tag: 'participant', attrs: { jid } })) }];
}

const pending = new Map(); // statuses the client has not answered yet; survives a reconnect
let statusesSent = false;
let connections = 0;
let current = null;
process.on('message', async ({ node, write }) => {
  try { current?.push(node ?? await writeMessage(write)); } catch (e) { log('sim-error', { message: e.message }); }
});
process.channel?.unref();

export class WebSocketClient extends EventEmitter {
  constructor(url, config) { super(); this.url = url; this.config = config; this.setMaxListeners(0); this.up = false; }
  get isOpen() { return this.up; }
  get isClosed() { return !this.up; }
  get isClosing() { return false; }
  get isConnecting() { return false; }
  connect() { current = this; setTimeout(() => { this.up = true; this.emit('open'); }, 5); }
  async close() { if (!this.up) return; this.up = false; clearInterval(this.watch); this.emit('close'); }
  send(data, done) { done?.(); setImmediate(() => this.receive(Buffer.from(data)).catch(e => log('sim-error', { message: e.message }))); return true; }
  push(node) { if (this.up) this.emit('message', node); }

  async receive(data) {
    if (!this.hello) { this.hello = true; this.emit('frame', Buffer.from([26, 0])); return; } // an empty serverHello
    if (!this.finish) {
      this.finish = true;
      connections += 1;
      if (scenario.paired) this.push({ tag: 'success', attrs: { t: now(), lid: lidOf(1) } });
      else this.push({ tag: 'iq', attrs: { id: 'PAIR', type: 'set', from: 's.whatsapp.net' }, content: [{ tag: 'pair-device', attrs: {}, content: ['REF1', 'REF2'].map(r => ({ tag: 'ref', attrs: {}, content: Buffer.from(r) })) }] });
      return;
    }
    const node = await decodeBinaryNode(data[0] === 0 || data[0] === 2 ? data : Buffer.concat([Buffer.from([0]), data]));
    if (node.tag === 'iq' && node.attrs.type !== 'result') return this.answer(node);
    if (node.tag === 'message') {
      const { to, id, type, edit } = node.attrs;
      log('sent', { to, id, type, edit, received: await readMessage(node) });
      return this.push({ tag: 'ack', attrs: { class: 'message', id, from: to, t: now() } });
    }
    if (node.tag !== 'ack' && node.tag !== 'receipt') return;
    const { id, type, error } = node.attrs;
    log('reply', { tag: node.tag, class: node.attrs.class, type, error, id });
    // An ack that carries an error, or in strict mode a retry receipt, leaves the status pending.
    if (!error && !(scenario.strict && type === 'retry')) pending.delete(id);
  }

  async answer(node) {
    const { id, xmlns } = node.attrs;
    const [first] = Array.isArray(node.content) ? node.content : [];
    let content = [];
    if (xmlns === 'w:g2') content = answerGroup(node);
    else if (xmlns === 'usync') content = [{ tag: 'usync', attrs: {}, content: [{ tag: 'list', attrs: {}, content: children(child(first, 'list'), 'user').map(user => {
      const n = userOf(user.attrs.jid ?? child(user, 'contact')?.content);
      return { tag: 'user', attrs: { jid: pnOf(n) }, content: [{ tag: 'contact', attrs: { type: 'in' } }, { tag: 'lid', attrs: { val: lidOf(n) } },
        { tag: 'devices', attrs: {}, content: [{ tag: 'device-list', attrs: {}, content: [{ tag: 'device', attrs: { id: '0' } }] }] }] };
    }) }] }];
    else if (first?.tag === 'key') content = [{ tag: 'list', attrs: {}, content: await Promise.all(children(first, 'user').map(u => keyBundle(u.attrs.jid))) }];
    else if (xmlns === 'privacy' && node.attrs.type === 'get') content = [{ tag: 'privacy', attrs: {}, content: [{ tag: 'category', attrs: { name: 'readreceipts', value: 'all' } }] }];
    else if (first?.tag === 'count') content = [{ tag: 'count', attrs: { value: '400' } }];
    else if (first?.tag === 'digest') content = [{ tag: 'digest', attrs: {} }];
    this.push({ tag: 'iq', attrs: { id, type: 'result', from: 's.whatsapp.net' }, content });
    if (first?.tag === 'active') setTimeout(() => this.deliver(), 50);
  }

  deliver() {
    const openedAt = Date.now();
    log('open', { connection: connections, redelivered: [...pending.keys()] });
    const send = ({ id, kind }, offline) => this.push({ tag: 'status', attrs: { id, from: 'status@broadcast', participant: lidOf(9), type: 'text', t: now(), ...(offline ? { offline: '1' } : {}) }, content: body[kind](id) });
    for (const status of [...pending.values()]) send(status, true);
    if (!statusesSent) for (const status of scenario.statuses) { pending.set(status.id, status); send(status, status.offline); }
    statusesSent = true;
    this.push({ tag: 'ib', attrs: {}, content: [{ tag: 'offline', attrs: { count: String(pending.size) } }] });
    this.push({ tag: 'message', attrs: { id: `HELLO${connections}`, from: lidOf(2), sender_pn: pnOf(2), type: 'text', t: now() }, content: text('hello') });
    this.watch = setInterval(() => {
      if (!pending.size || Date.now() - openedAt < scenario.limitMs) return;
      clearInterval(this.watch);
      const [id] = pending.keys();
      log('server-closed', { id, afterMs: Date.now() - openedAt, pending: pending.size });
      this.push({ tag: 'stream:error', attrs: {}, content: [{ tag: 'ack', attrs: { class: 'status', type: 'text', id } }] });
    }, 50);
  }
}
