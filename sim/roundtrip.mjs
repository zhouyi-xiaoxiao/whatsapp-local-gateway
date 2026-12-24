// Runs different gateway checkouts one after the other on the same data directory and checks that
// each one can continue the conversations the previous one left behind, without a new login.
//   node sim/roundtrip.mjs <old-gateway-dir> <new-gateway-dir>
// Order: old, new, old, new. The login directory is generated on the spot with made-up identities.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startSim } from './run.mjs';

const PERSON = '15550000002@s.whatsapp.net';
const GROUP = '120363000000000001@g.us';

// Receives before it sends, so a decrypted text proves that the stored session was usable.
async function converse(sim, label, { first = false } = {}) {
  let count = 0;
  const receive = async (to, introduce = false) => {
    const text = `${label} incoming ${to}`;
    sim.write({ id: `IN${++count}${label.replace(/\W/g, '')}`, text, to, introduce });
    await sim.waitFor(text, async () => (await sim.call('GET', `/v1/messages?q=${encodeURIComponent(text)}`)).body.data.length === 1);
  };
  const send = async (to, name) => {
    const text = `${label} outgoing ${name}`;
    const { status } = await sim.call('POST', '/v1/messages/text', { to, text }, `roundtrip-${label.replace(/\W/g, '-')}-${++count}`);
    if (status !== 200) throw new Error(`${text}: HTTP ${status}`);
    await sim.waitFor(text, () => sim.of('sent').some(e => e.received[2]?.extendedTextMessage?.text === text));
  };
  await sim.waitFor('the connection', () => sim.of('open').length);
  if (first) await send(PERSON, 'direct'); // the first message ever creates the session
  await receive('direct');
  await receive('group', first);
  await send(PERSON, 'direct again');
  await send(GROUP, 'group');
  if (sim.of('sim-error').length) throw new Error(JSON.stringify(sim.of('sim-error')));
}

// Yields one line per step.
export async function* roundtrip(gateways, server) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-roundtrip-'));
  for (const [index, gateway] of gateways.entries()) {
    const sim = await startSim({ gateway, server, home });
    let version;
    try {
      await converse(sim, `step ${index + 1}`, { first: index === 0 });
      ({ version } = await sim.status());
    } finally { await sim.stop(); }
    yield `step ${index + 1}: ${version}: received and sent, direct and group`;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [oldDir, newDir] = process.argv.slice(2).map(dir => path.resolve(dir));
  for await (const line of roundtrip([oldDir, newDir, oldDir, newDir], newDir)) console.log(line);
}
