import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSim, STATUSES } from '../sim/run.mjs';
import { disconnectDetail } from '../src/diagnostics.mjs';

// The fake server closes a connection that leaves a contact status unanswered, as described in
// Baileys issue #2858. The real limit is 50 minutes; here it is a few seconds.
const gateway = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('contact statuses are answered, so the server does not close the connection', async (t) => {
  const sim = await startSim({ gateway, scenario: { statuses: STATUSES, limitMs: 5000 } });
  t.after(() => sim.stop());
  await sim.waitFor('an answer to every status', () => STATUSES.every(({ id }) => sim.of('reply').some(r => r.id === id && !r.error)));
  await sim.waitFor('the ordinary message', async () => (await sim.call('GET', '/v1/messages?q=hello')).body.data.length === 1);
  await pause(6000); // longer than the limit
  assert.equal(sim.of('server-closed').length, 0);
  assert.equal(sim.of('open').length, 1);
  assert.equal((await sim.status()).connection, 'connected');
  assert.deepEqual(sim.of('sim-error'), []);
});

test('if the server still misses an answer, the gateway reconnects by itself and logs which kind', async (t) => {
  const sim = await startSim({ gateway, scenario: { statuses: STATUSES, limitMs: 500, strict: true } });
  t.after(() => sim.stop());
  await sim.waitFor('a second connection', () => sim.of('open').length >= 2);
  assert.ok(sim.of('server-closed').length >= 1);
  const drop = await sim.waitFor('the log line', () => sim.log().find(line => line.missingAckClass));
  assert.equal(drop.missingAckClass, 'status');
  assert.equal(drop.reason, 'Stream Errored (ack)');
  assert.ok(drop.connectedForMs >= 400);
  const log = JSON.stringify(sim.log());
  for (const secret of ['STENC', '10000000000000', '15550000002', 'hello']) assert.ok(!log.includes(secret), `the log must not contain ${secret}`);
});

test('disconnectDetail only returns values from fixed lists', () => {
  const ack = (attrs) => ({ message: 'Stream Errored (ack)', data: { tag: 'ack', attrs } });
  assert.deepEqual(disconnectDetail(ack({ class: 'status', id: 'SECRET', from: '15550000001@s.whatsapp.net' })),
    { reason: 'Stream Errored (ack)', missingAckClass: 'status' });
  assert.deepEqual(disconnectDetail(ack({ class: 'secretword' })), { reason: 'Stream Errored (ack)' });
  assert.deepEqual(disconnectDetail({ message: 'Connection Failure', data: { reason: '401', location: 'x' } }), { reason: 'Connection Failure' });
  assert.deepEqual(disconnectDetail({ message: 'WebSocket Error (connect ECONNREFUSED 192.0.2.1:443)' }), { reason: 'WebSocket Error' });
  for (const inner of ['15550000001', 'ack 15550000001', 'ack)\n(x', 'message id 3A20']) {
    assert.deepEqual(disconnectDetail({ message: `Stream Errored (${inner})` }), { reason: 'Stream Errored (other)' });
  }
  assert.deepEqual(disconnectDetail({ message: 'failed for 15550000001: hello' }), { reason: 'other' });
  assert.deepEqual(disconnectDetail(undefined), { reason: null });
});
