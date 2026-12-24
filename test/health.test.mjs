import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DisconnectReason, DEFAULT_CONNECTION_CONFIG } from '@whiskeysockets/baileys';
import { disconnectDiagnosis } from '../src/diagnostics.mjs';
import { WhatsAppGateway, compareWaWebVersions, isValidWaWebVersion, shortDisconnectReason } from '../src/whatsapp.mjs';

// Covers the 405 version rejection, the saved-version fallback and the limited in-process reconnects after a 500. Fully offline: no WhatsApp connection, no gateway process.
const logger = { child() { return this; }, info() {}, warn() {}, error() {}, debug() {} };
const BUNDLED = DEFAULT_CONNECTION_CONFIG.version;
const NEWER = [BUNDLED[0], BUNDLED[1], BUNDLED[2] + 1000];
const CLIENT_OUTDATED = 405;
const OLDER = [BUNDLED[0], BUNDLED[1], BUNDLED[2] - 1000];

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-gw-health-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function makeGateway(t, { home = tempHome(t) } = {}) {
  const gateway = new WhatsAppGateway({
    config: { paths: { home, auth: path.join(home, 'state', 'auth') }, mediaMaxBytes: 1024 },
    db: {}, logger
  });
  t.after(() => gateway.stop());
  return { gateway, home };
}

function writeSaved(home, version) {
  fs.mkdirSync(path.join(home, 'state'), { recursive: true });
  fs.writeFileSync(path.join(home, 'state', 'wa-web-version.json'), JSON.stringify({ version, fetchedAt: '2026-01-01T00:00:00.000Z' }));
}

function attachFakeSocket(gateway) {
  const socket = { ev: new EventEmitter(), ws: new EventEmitter(), user: null, async end() {} };
  gateway.socket = socket;
  gateway.attachEvents(socket);
  return socket;
}

function close(socket, code) {
  socket.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { output: { statusCode: code } } } });
}

test('diagnostics: 405 is client_outdated / update_client; other codes unchanged', () => {
  assert.deepEqual(
    (({ connection, recoveryAction }) => ({ connection, recoveryAction }))(disconnectDiagnosis(405, DisconnectReason)),
    { connection: 'client_outdated', recoveryAction: 'update_client' });
  assert.equal(disconnectDiagnosis(DisconnectReason.badSession, DisconnectReason).connection, 'session_error');
  assert.equal(disconnectDiagnosis(DisconnectReason.loggedOut, DisconnectReason).recoveryAction, 'relink');
  assert.equal(disconnectDiagnosis(DisconnectReason.connectionReplaced, DisconnectReason).connection, 'connection_replaced');
  assert.equal(disconnectDiagnosis(428, DisconnectReason), null);
  assert.equal(disconnectDiagnosis(408, DisconnectReason), null);
});

test('version helpers validate and compare', () => {
  assert.equal(isValidWaWebVersion([2, 3000, 1]), true);
  for (const bad of [null, [2, 3000], [2, '3000', 1], [2, 3000, -1], [2, 3000, 1.5], 'x']) assert.equal(isValidWaWebVersion(bad), false);
  assert.equal(compareWaWebVersions(NEWER, BUNDLED), 1);
  assert.equal(compareWaWebVersions(OLDER, BUNDLED), -1);
  assert.equal(compareWaWebVersions(BUNDLED, [...BUNDLED]), 0);
});

test('latest version fetched: returned, cached for 10 minutes and saved to disk', async (t) => {
  const { gateway, home } = makeGateway(t);
  let fetches = 0;
  gateway.fetchWaWebVersion = async () => { fetches += 1; return { version: NEWER, isLatest: true }; };
  assert.deepEqual(await gateway.resolveWaWebVersion(), NEWER);
  assert.deepEqual(await gateway.resolveWaWebVersion(), NEWER);
  assert.equal(fetches, 1, 'second call uses the cache');
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'state', 'wa-web-version.json'), 'utf8'));
  assert.deepEqual(saved.version, NEWER);
  assert.equal(fs.statSync(path.join(home, 'state', 'wa-web-version.json')).mode & 0o777, 0o600);
});

test('force bypasses the cache', async (t) => {
  const { gateway } = makeGateway(t);
  let fetches = 0;
  gateway.fetchWaWebVersion = async () => { fetches += 1; return { version: NEWER, isLatest: true }; };
  await gateway.resolveWaWebVersion();
  await gateway.resolveWaWebVersion({ force: true });
  assert.equal(fetches, 2);
});

for (const [branch, fetcher] of [
  ['unavailable (isLatest=false)', async () => ({ version: BUNDLED, isLatest: false, error: new Error('x') })],
  ['fetch failed (throws)', async () => { throw new Error('network down'); }]
]) {
  test(`${branch}: saved version newer than bundled is used`, async (t) => {
    const { gateway, home } = makeGateway(t);
    writeSaved(home, NEWER);
    gateway.fetchWaWebVersion = fetcher;
    assert.deepEqual(await gateway.resolveWaWebVersion(), NEWER);
  });

  test(`${branch}: saved version not newer than bundled falls back to bundled`, async (t) => {
    for (const version of [OLDER, [...BUNDLED]]) {
      const { gateway, home } = makeGateway(t);
      writeSaved(home, version);
      gateway.fetchWaWebVersion = fetcher;
      assert.equal(await gateway.resolveWaWebVersion(), null);
    }
  });

  test(`${branch}: no saved file or corrupt file falls back to bundled`, async (t) => {
    const { gateway } = makeGateway(t);
    gateway.fetchWaWebVersion = fetcher;
    assert.equal(await gateway.resolveWaWebVersion(), null);
    const other = makeGateway(t);
    fs.mkdirSync(path.join(other.home, 'state'), { recursive: true });
    fs.writeFileSync(path.join(other.home, 'state', 'wa-web-version.json'), '{not json');
    other.gateway.fetchWaWebVersion = fetcher;
    assert.equal(await other.gateway.resolveWaWebVersion(), null);
  });
}

test('failed fetch does not overwrite the saved version', async (t) => {
  const { gateway, home } = makeGateway(t);
  writeSaved(home, NEWER);
  gateway.fetchWaWebVersion = async () => ({ version: BUNDLED, isLatest: false });
  await gateway.resolveWaWebVersion();
  const saved = JSON.parse(fs.readFileSync(path.join(home, 'state', 'wa-web-version.json'), 'utf8'));
  assert.deepEqual(saved.version, NEWER);
});

test('405 close: status reports client_outdated and the next connect force-refetches the version', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway } = makeGateway(t);
  const socket = attachFakeSocket(gateway);
  close(socket, 405);
  const status = gateway.publicStatus();
  assert.equal(status.connection, 'client_outdated');
  assert.equal(status.recoveryAction, 'update_client');
  assert.equal(status.lastDisconnectCode, 405);
  assert.equal(gateway.forceWaWebVersionRefresh, true);
  assert.ok(gateway.reconnectTimer, 'keeps reconnecting with backoff');
  assert.equal(status.sessionAutoReconnects, 0, '405 does not use the session retry budget');

  const seen = [];
  gateway.resolveWaWebVersion = async (opts) => { seen.push(opts); gateway.stopping = true; return null; };
  gateway.socket = null;
  await gateway.connect();
  assert.deepEqual(seen, [{ force: true }]);
  assert.equal(gateway.forceWaWebVersionRefresh, false, 'flag consumed once');
  assert.equal(gateway.publicStatus().recoveryAction, 'update_client', 'recoveryAction kept while reconnecting');
});

test('connect without a prior 405 does not force the refetch', async (t) => {
  const { gateway } = makeGateway(t);
  const seen = [];
  gateway.resolveWaWebVersion = async (opts) => { seen.push(opts); gateway.stopping = true; return null; };
  await gateway.connect();
  assert.deepEqual(seen, [{ force: false }]);
});

test('500 close: preserved session reconnects in-process after 3 minutes, at most 3 times per rolling 24 hours', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway } = makeGateway(t);
  let connects = 0;
  gateway.connect = () => { connects += 1; };
  const socket = attachFakeSocket(gateway);

  close(socket, DisconnectReason.badSession);
  let status = gateway.publicStatus();
  assert.equal(status.connection, 'session_error');
  assert.equal(status.recoveryAction, 'inspect_session');
  assert.equal(status.sessionAutoReconnects, 1);
  assert.equal(status.sessionAutoReconnectAt, '2026-01-01T00:03:00.000Z');
  t.mock.timers.tick(3 * 60_000 - 1);
  assert.equal(connects, 0, 'not before 3 minutes');
  t.mock.timers.tick(1);
  assert.equal(connects, 1, 'exactly one reconnect');
  assert.equal(gateway.publicStatus().sessionAutoReconnectAt, null);
  t.mock.timers.tick(60 * 60_000);
  assert.equal(connects, 1, 'no further reconnects without a new close');

  for (const expected of [2, 3]) {
    gateway.socket = socket;
    close(socket, DisconnectReason.badSession);
    t.mock.timers.tick(3 * 60_000);
    assert.equal(connects, expected);
  }

  gateway.socket = socket;
  close(socket, DisconnectReason.badSession);
  status = gateway.publicStatus();
  assert.equal(status.connection, 'session_error');
  assert.equal(status.sessionAutoReconnects, 3);
  assert.equal(status.sessionAutoReconnectAt, null);
  assert.equal(gateway.reconnectTimer, null, 'fourth 500 within 24h waits for inspection');
  t.mock.timers.tick(6 * 3600_000);
  assert.equal(connects, 3);

  // Now is 7h09m after 0:00; the three attempts were recorded at 0:00, 1:03 and 1:06. The quota stays used up until 23:59.
  t.mock.timers.tick(Date.parse('2026-01-01T23:59:00Z') - Date.now());
  gateway.socket = socket;
  close(socket, DisconnectReason.badSession);
  assert.equal(gateway.reconnectTimer, null);
  // Once the first attempt is 24 hours old the rolling window frees one slot (the other two are still inside it).
  t.mock.timers.tick(Date.parse('2026-01-02T00:01:00Z') - Date.now());
  gateway.socket = socket;
  close(socket, DisconnectReason.badSession);
  assert.equal(gateway.publicStatus().sessionAutoReconnects, 3);
  assert.ok(gateway.reconnectTimer);
  t.mock.timers.tick(3 * 60_000);
  assert.equal(connects, 4);
});

test('500 retry timer is cancelled by stop()', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway } = makeGateway(t);
  let connects = 0;
  gateway.connect = () => { connects += 1; };
  close(attachFakeSocket(gateway), DisconnectReason.badSession);
  gateway.stop();
  t.mock.timers.tick(10 * 60_000);
  assert.equal(connects, 0);
  assert.equal(gateway.publicStatus().sessionAutoReconnectAt, null);
});

test('connection_replaced and logged_out still do not reconnect; generic close still reconnects', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  for (const [code, connection] of [[DisconnectReason.connectionReplaced, 'connection_replaced'], [DisconnectReason.loggedOut, 'logged_out']]) {
    const { gateway } = makeGateway(t);
    let connects = 0;
    gateway.connect = () => { connects += 1; };
    close(attachFakeSocket(gateway), code);
    assert.equal(gateway.publicStatus().connection, connection);
    assert.equal(gateway.reconnectTimer, null);
    t.mock.timers.tick(25 * 3600_000);
    assert.equal(connects, 0);
    assert.equal(gateway.publicStatus().sessionAutoReconnects, 0);
  }
  const { gateway } = makeGateway(t);
  close(attachFakeSocket(gateway), 428);
  assert.equal(gateway.publicStatus().connection, 'disconnected');
  assert.ok(gateway.reconnectTimer);
});

// Checks the order in which /v1/status states are decided: version rejected first, then awaiting scan, then manual inspection.
function watchdogVerdict(st) {
  const action = String(st.recoveryAction || '');
  if (st.connection === 'client_outdated' || action === 'update_client') return 'update_client';
  if (st.qrAvailable === true || ['awaiting_scan', 'pairing', 'logged_out'].includes(st.connection) || /relink|re-link|logged.?out/i.test(action)) return 'relink';
  if ((action && action !== 'reconnect') || ['logged_out', 'connection_replaced', 'session_error', 'session_incompatible', 'connection_rejected'].includes(st.connection)) return 'inspect';
  return null;
}

async function showQr(gateway, socket) {
  const shown = new Promise(resolve => gateway.once('status', resolve));
  socket.ev.emit('connection.update', { qr: 'fixture-pairing-payload' });
  await shown;
}

test('405 then QR: recoveryAction becomes relink so the watchdog asks for a scan, not a gateway update', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { gateway } = makeGateway(t);
  close(attachFakeSocket(gateway), 405);
  assert.equal(watchdogVerdict(gateway.publicStatus()), 'update_client', 'before the QR: still a client update');

  // Reconnect with the new version; the new connection shows a QR code
  const socket = attachFakeSocket(gateway);
  await showQr(gateway, socket);
  let st = gateway.publicStatus();
  assert.equal(st.connection, 'awaiting_scan');
  assert.equal(st.qrAvailable, true);
  assert.equal(st.recoveryAction, 'relink');
  assert.equal(watchdogVerdict(st), 'relink');

  // QR timeout (408, an ordinary drop): no update_client is left behind and the gateway reconnects by itself
  close(socket, 408);
  st = gateway.publicStatus();
  assert.equal(st.connection, 'disconnected');
  assert.equal(st.recoveryAction, null);
  assert.notEqual(watchdogVerdict(st), 'update_client');
  assert.ok(gateway.reconnectTimer);
});

test('QR without a prior 405 also reports relink; a fresh 405 after the QR is update_client again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { gateway } = makeGateway(t);
  const socket = attachFakeSocket(gateway);
  await showQr(gateway, socket);
  assert.equal(gateway.publicStatus().recoveryAction, 'relink');
  close(socket, 405);
  assert.equal(watchdogVerdict(gateway.publicStatus()), 'update_client');
});

test('500 then an ordinary close (428) clears inspect_session; 500 alone keeps it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway } = makeGateway(t);
  close(attachFakeSocket(gateway), DisconnectReason.badSession);
  assert.equal(gateway.publicStatus().recoveryAction, 'inspect_session');
  assert.equal(watchdogVerdict(gateway.publicStatus()), 'inspect');

  close(attachFakeSocket(gateway), 428);
  const st = gateway.publicStatus();
  assert.equal(st.connection, 'disconnected');
  assert.equal(st.recoveryAction, null);
  assert.equal(watchdogVerdict(st), null, 'gateway is backing off on its own; watchdog may restart');
  assert.ok(gateway.reconnectTimer);
});

test('status reports the WhatsApp Web version the connect used (fetched/saved, else bundled)', async (t) => {
  const { gateway } = makeGateway(t);
  assert.equal(gateway.publicStatus().waWebVersion, null, 'unknown before any connect');
  gateway.resolveWaWebVersion = async () => { gateway.stopping = true; return NEWER; };
  await gateway.connect();
  assert.deepEqual(gateway.publicStatus().waWebVersion, NEWER);

  const { gateway: g2 } = makeGateway(t);
  g2.resolveWaWebVersion = async () => { g2.stopping = true; return null; };
  await g2.connect();
  assert.deepEqual(g2.publicStatus().waWebVersion, BUNDLED);
  g2.publicStatus().waWebVersion.push(0);
  assert.deepEqual(g2.publicStatus().waWebVersion, BUNDLED, 'status returns a copy');
});

// ---- The reason label recorded for a 500; a 500 after 30 stable minutes takes the uncounted 20-second reconnect ----
// All test data is made up.
const FAKE_JID = '445550000008@s.whatsapp.net';

function makeObservedGateway(t) {
  const home = tempHome(t);
  const warns = [];
  const capture = { child() { return this; }, info() {}, error() {}, debug() {}, warn(obj, msg) { warns.push({ obj, msg }); } };
  const gateway = new WhatsAppGateway({
    config: { paths: { home, auth: path.join(home, 'state', 'auth') }, mediaMaxBytes: 1024 },
    db: { setMeta() {} }, logger: capture
  });
  t.after(() => gateway.stop());
  let connects = 0;
  gateway.connect = () => { connects += 1; };
  return { gateway, warns, connects: () => connects };
}

function openSocket(gateway) {
  const socket = attachFakeSocket(gateway);
  socket.ev.emit('connection.update', { connection: 'open' });
  return socket;
}

function closeWith(socket, code, message) {
  socket.ev.emit('connection.update', { connection: 'close', lastDisconnect: { error: { message, output: { statusCode: code } } } });
}

test('shortDisconnectReason keeps the stream-error tag and drops JIDs, long digit runs and other characters', () => {
  assert.equal(shortDisconnectReason({ message: 'Stream Errored (xml-not-well-formed)' }), 'Stream Errored (xml-not-well-formed)');
  assert.equal(shortDisconnectReason({ message: 'Stream Errored (unknown)' }), 'Stream Errored (unknown)');
  assert.equal(shortDisconnectReason({ message: `Stream Errored (ack) from ${FAKE_JID}` }), 'Stream Errored (ack) from');
  assert.equal(shortDisconnectReason({ message: 'Connection Failure 445550000008 tag:x' }), 'Connection Failure tag:x');
  assert.equal(shortDisconnectReason({ message: 'a.b/c "d" é <e> 12345' }), 'abc d e 12345');
  const long = shortDisconnectReason({ message: `Stream Errored (${'x'.repeat(200)})` });
  assert.equal(long.length, 80);
  assert.match(long, /^Stream Errored \(x+$/);
  for (const bad of [undefined, null, {}, { message: 42 }, { message: '@@@ ...' }]) assert.equal(shortDisconnectReason(bad), null);
});

test('close: the short reason goes into /v1/status, the log only gets a known reason, never the JID; open clears it', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway, warns } = makeObservedGateway(t);
  const socket = openSocket(gateway);
  closeWith(socket, DisconnectReason.badSession, `Stream Errored (fixture-tag) ${FAKE_JID}`);
  const st = gateway.publicStatus();
  assert.equal(st.lastDisconnectCode, 500);
  assert.equal(st.lastDisconnectReason, 'Stream Errored (fixture-tag)');
  const entry = warns.find(w => w.msg === 'WhatsApp linked-device connection needs attention');
  assert.ok(entry);
  assert.equal(entry.obj.reason, 'other', 'a text that is not on the fixed list is not logged');
  assert.equal(entry.obj.code, 500);
  assert.ok(!JSON.stringify(warns).includes('445550000008'), 'no JID or number in any log entry');
  assert.ok(!JSON.stringify(st).includes('445550000008'));

  openSocket(gateway);
  assert.equal(gateway.publicStatus().lastDisconnectReason, null);
  assert.equal(gateway.publicStatus().lastDisconnectCode, null);
  // A drop without a message is recorded as null
  closeWith(attachFakeSocket(gateway), 428, undefined);
  assert.equal(gateway.publicStatus().lastDisconnectReason, null);
});

test('a stream error without a code (408) reconnects, and /v1/status and the log show no JID or number', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway, connects, warns } = makeObservedGateway(t);
  const text = `${FAKE_JID} hello`;
  const error = { message: `Stream Errored (fixture-tag) ${FAKE_JID}`, name: text, data: { tag: text, attrs: { class: text, id: text } }, cause: { name: text, code: 445550000008 },
    output: { statusCode: DisconnectReason.connectionLost, payload: { error: text, reason: text, message: text } } };
  openSocket(gateway).ev.emit('connection.update', { connection: 'close', lastDisconnect: { error } });
  const st = gateway.publicStatus();
  assert.equal(st.connection, 'disconnected');
  assert.equal(st.recoveryAction, null);
  assert.equal(st.lastError, 'Stream Errored (fixture-tag)');
  assert.ok(!/445550000008|hello/.test(JSON.stringify([st, warns])));
  const { obj } = warns.find(w => w.msg === 'WhatsApp connection closed; reconnect scheduled');
  assert.deepEqual(obj, { code: 408, reason: 'other', connectedForMs: 0 }, 'nothing else about the error is logged');
  assert.equal(connects(), 0);
  t.mock.timers.tick(5 * 60_000);
  assert.equal(connects(), 1);
});

test('500 after a connection stable for >= 30 minutes: reconnect in 20 s, not counted toward the 3-per-24h limit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway, connects } = makeObservedGateway(t);
  // A 500 after 50 stable minutes: none of 20 such drops is counted, and each reconnects after 20 seconds.
  for (let i = 1; i <= 20; i += 1) {
    const socket = openSocket(gateway);
    t.mock.timers.tick(50 * 60_000);
    closeWith(socket, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
    const st = gateway.publicStatus();
    assert.equal(st.connection, 'session_error');
    assert.equal(st.recoveryAction, 'inspect_session');
    assert.equal(st.sessionAutoReconnects, 0, 'not counted');
    assert.equal(st.sessionStableReconnects, i);
    assert.equal(st.sessionStableReconnectsTotal, i);
    assert.equal(st.sessionAutoReconnectAt, new Date(Date.now() + 20_000).toISOString());
    t.mock.timers.tick(20_000 - 1);
    assert.equal(connects(), i - 1, 'not before 20 s');
    t.mock.timers.tick(1);
    assert.equal(connects(), i, 'exactly one reconnect');
  }
  // Rolling 24-hour window: when the first entry leaves it the window count drops; the running total does not
  t.mock.timers.tick(24 * 3600_000 + 50 * 60_000 - 20 * (50 * 60_000 + 20_000));
  assert.equal(gateway.publicStatus().sessionStableReconnects, 19);
  assert.equal(gateway.publicStatus().sessionStableReconnectsTotal, 20);
});

test('30-minute boundary: exactly 30 min counts as stable, 1 ms less is the counted 3-minute path', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway, connects } = makeObservedGateway(t);
  let socket = openSocket(gateway);
  t.mock.timers.tick(30 * 60_000 - 1);
  closeWith(socket, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  assert.equal(gateway.publicStatus().sessionAutoReconnects, 1);
  assert.equal(gateway.publicStatus().sessionStableReconnects, 0);
  t.mock.timers.tick(20_000);
  assert.equal(connects(), 0, 'short connection waits 3 minutes');
  t.mock.timers.tick(3 * 60_000 - 20_000);
  assert.equal(connects(), 1);

  socket = openSocket(gateway);
  t.mock.timers.tick(30 * 60_000);
  closeWith(socket, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  assert.equal(gateway.publicStatus().sessionAutoReconnects, 1);
  assert.equal(gateway.publicStatus().sessionStableReconnects, 1);
  t.mock.timers.tick(20_000);
  assert.equal(connects(), 2);
});

test('short connections still use up the 3 counted retries and stop at inspect_session; a socket that never opened is not "stable"', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway, connects } = makeObservedGateway(t);
  // A stable connection first, then reconnects that hit 500 before ever opening: the old connectedAt must not count as stable.
  const stable = openSocket(gateway);
  t.mock.timers.tick(50 * 60_000);
  closeWith(stable, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  t.mock.timers.tick(20_000);
  assert.equal(connects(), 1);
  for (const expected of [1, 2, 3]) {
    closeWith(attachFakeSocket(gateway), DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
    assert.equal(gateway.publicStatus().sessionAutoReconnects, expected);
    t.mock.timers.tick(3 * 60_000);
    assert.equal(connects(), 1 + expected);
  }
  // Up for 10 minutes, then 500 again: counted as usual; the attempts are used up, so it stays at inspect_session
  const short = openSocket(gateway);
  t.mock.timers.tick(10 * 60_000);
  closeWith(short, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  const st = gateway.publicStatus();
  assert.equal(st.connection, 'session_error');
  assert.equal(st.recoveryAction, 'inspect_session');
  assert.equal(st.sessionAutoReconnects, 3);
  assert.equal(st.sessionStableReconnects, 1);
  assert.equal(gateway.reconnectTimer, null);
  t.mock.timers.tick(6 * 3600_000);
  assert.equal(connects(), 4);
});

test('stable 500 reuses the single reconnect timer: no second connection from repeat closes, open or stop', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway, connects } = makeObservedGateway(t);
  const socket = openSocket(gateway);
  t.mock.timers.tick(45 * 60_000);
  closeWith(socket, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  const first = gateway.reconnectTimer;
  assert.ok(first);
  // The same socket reports close again: it no longer counts as having been open, so it takes the counted path, but there is still only one timer
  closeWith(socket, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  assert.notEqual(gateway.reconnectTimer, first);
  t.mock.timers.tick(10 * 60_000);
  assert.equal(connects(), 1, 'only one reconnect fired');

  // A connection opened elsewhere while the timer was waiting: the timer is void
  const s2 = openSocket(gateway);
  t.mock.timers.tick(31 * 60_000);
  closeWith(s2, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  openSocket(gateway);
  assert.equal(gateway.reconnectTimer, null);
  t.mock.timers.tick(60_000);
  assert.equal(connects(), 1);

  // stop() cancels the pending 20-second reconnect
  const s3 = gateway.socket;
  t.mock.timers.tick(31 * 60_000);
  closeWith(s3, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  gateway.stop();
  t.mock.timers.tick(60_000);
  assert.equal(connects(), 1);
  assert.equal(gateway.publicStatus().sessionAutoReconnectAt, null);
});

test('stable-connection constants can be overridden per instance', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  const { gateway, connects } = makeObservedGateway(t);
  gateway.sessionStableMinMs = 5_000;
  gateway.sessionStableRetryDelayMs = 1_000;
  const socket = openSocket(gateway);
  t.mock.timers.tick(5_000);
  closeWith(socket, DisconnectReason.badSession, 'Stream Errored (fixture-tag)');
  assert.equal(gateway.publicStatus().sessionStableReconnects, 1);
  t.mock.timers.tick(1_000);
  assert.equal(connects(), 1);
});

test('after a long stable connection, logged_out / connection_replaced still stop and 405 keeps its own path', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-01-01T00:00:00Z') });
  for (const [code, connection] of [[DisconnectReason.connectionReplaced, 'connection_replaced'], [DisconnectReason.loggedOut, 'logged_out']]) {
    const { gateway, connects } = makeObservedGateway(t);
    const socket = openSocket(gateway);
    t.mock.timers.tick(2 * 3600_000);
    closeWith(socket, code, 'Stream Errored (conflict)');
    const st = gateway.publicStatus();
    assert.equal(st.connection, connection);
    assert.equal(gateway.reconnectTimer, null);
    t.mock.timers.tick(25 * 3600_000);
    assert.equal(connects(), 0);
    assert.equal(gateway.publicStatus().sessionStableReconnects, 0);
    assert.equal(gateway.publicStatus().sessionAutoReconnects, 0);
  }
  const { gateway } = makeObservedGateway(t);
  const socket = openSocket(gateway);
  t.mock.timers.tick(2 * 3600_000);
  closeWith(socket, CLIENT_OUTDATED, 'Connection Failure');
  const st = gateway.publicStatus();
  assert.equal(st.connection, 'client_outdated');
  assert.equal(st.recoveryAction, 'update_client');
  assert.equal(st.sessionStableReconnects, 0);
  assert.equal(gateway.forceWaWebVersionRefresh, true);
  assert.ok(gateway.reconnectTimer);
});
