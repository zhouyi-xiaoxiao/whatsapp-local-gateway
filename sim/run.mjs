// Starts a gateway checkout against the fake server.
//   node sim/run.mjs <gateway-dir> [seconds] [strict]
// prints what happened when contact statuses were delivered. <gateway-dir> can be another checkout
// with its own node_modules, for example release 1.0.0. Nothing leaves the computer.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const STATUSES = [{ id: 'STPLAIN', kind: 'plain' }, { id: 'STENC', kind: 'undecryptable' },
  { id: 'STEMPTY', kind: 'empty' }, { id: 'STOFFLINE', kind: 'plain', offline: true }];

const baileysOf = gateway => path.join(gateway, 'node_modules', '@whiskeysockets', 'baileys');
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function writeFakeLogin(gateway, auth) {
  const { initAuthCreds, BufferJSON } = await import(pathToFileURL(path.join(baileysOf(gateway), 'lib', 'index.js')).href);
  const creds = { ...initAuthCreds(), registered: true, me: { id: '15550000001:5@s.whatsapp.net', lid: '100000000000001:5@lid', name: 'sim' },
    account: { details: Buffer.alloc(8), accountSignatureKey: Buffer.alloc(32), accountSignature: Buffer.alloc(64), deviceSignature: Buffer.alloc(64) } };
  fs.mkdirSync(auth, { recursive: true });
  fs.writeFileSync(path.join(auth, 'creds.json'), JSON.stringify(creds, BufferJSON.replacer));
}

// `server` is the checkout whose Baileys plays the server and the recipients; by default the gateway's own.
export async function startSim({ gateway, server = gateway, home = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-sim-')), scenario = {} }) {
  const auth = path.join(home, 'state', 'auth');
  if (scenario.paired !== false && !fs.existsSync(path.join(auth, 'creds.json'))) await writeFakeLogin(gateway, auth);
  const port = await new Promise(resolve => { const s = net.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); });
  fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ port }));
  const child = spawn(process.execPath, ['--import', pathToFileURL(path.join(here, 'preload.mjs')).href, path.join(gateway, 'src', 'server.mjs')], {
    cwd: gateway, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT, HOME: home, USERPROFILE: home, LOCALAPPDATA: home, TMPDIR: os.tmpdir(),
      WHATSAPP_GATEWAY_HOME: home, SIM_BAILEYS: baileysOf(server), SIM_PEERS: path.join(home, 'sim-peers'), SIM_SCENARIO: JSON.stringify(scenario) }
  });
  const events = [];
  let output = '';
  child.on('message', event => events.push(event));
  child.stdout.on('data', data => { output += data; });
  child.stderr.on('data', data => { output += data; });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const call = async (method, route, body, key) => {
    const apiKey = fs.readFileSync(path.join(home, 'api-key.txt'), 'utf8').trim();
    const response = await fetch(`http://127.0.0.1:${port}${route}`, { method, body: body && JSON.stringify(body),
      headers: { 'X-API-Key': apiKey, ...(body ? { 'Content-Type': 'application/json' } : {}), ...(key ? { 'Idempotency-Key': key } : {}) } });
    return { status: response.status, body: await response.json() };
  };
  const sim = {
    home, events, call,
    of: name => events.filter(e => e.event === name),
    push: node => child.send({ node }), // deliver a stanza as it is
    write: message => child.send({ write: message }), // user 2 sends an encrypted message
    output: () => output,
    status: async () => (await call('GET', '/v1/status')).body,
    log: () => fs.readFileSync(path.join(home, 'logs', 'gateway.log'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line)),
    async waitFor(what, check, ms = 120_000) {
      for (const end = Date.now() + ms; Date.now() < end; await pause(25)) {
        const value = await Promise.resolve().then(check).catch(() => null);
        if (value) return value;
      }
      throw new Error(`sim: timed out waiting for ${what}; ${JSON.stringify(sim.of('sim-error'))}`);
    },
    async stop() { if (child.exitCode == null) child.kill('SIGTERM'); await exited; }
  };
  return sim;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [gateway, seconds = '6', strict] = process.argv.slice(2);
  const sim = await startSim({ gateway: path.resolve(gateway), scenario: { statuses: STATUSES, strict: strict === 'strict' } });
  await sim.waitFor('the first connection', () => sim.of('open').length);
  await pause(Number(seconds) * 1000);
  const { version, connection, recoveryAction, lastDisconnectReason } = await sim.status();
  await sim.stop();
  console.log(JSON.stringify({ version, connection, recoveryAction, lastDisconnectReason,
    connections: sim.of('open').length, closedByServer: sim.of('server-closed').length,
    statusesAnswered: [...new Set(sim.of('reply').map(r => r.id).filter(id => id.startsWith('ST')))],
    simErrors: sim.of('sim-error'), warnings: sim.log().filter(l => l.level >= 40).map(({ time, app, component, ...rest }) => rest) }, null, 2));
}
