import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULTS = Object.freeze({
  host: '127.0.0.1',
  port: 3210,
  historySync: true,
  autoDownloadLiveMedia: true,
  autoDownloadHistoryMedia: false,
  mediaMaxBytes: 50 * 1024 * 1024,
  sendRateLimitPerMinute: 20,
  webhookUrl: null,
  webhookSecret: null,
  logLevel: 'info'
});

function atomicWrite(filePath, data) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tempPath, data, { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tempPath, filePath);
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function secureEqualHash(value, expectedHex) {
  if (!value || !expectedHex) return false;
  const actual = Buffer.from(sha256(value), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

// Message content is posted to webhookUrl, so plain http is accepted only for this computer.
export function assertWebhookUrl(value) {
  if (value === null || value === undefined) return;
  let url = null;
  if (typeof value === 'string') {
    try { url = new URL(value); } catch { /* reported below */ }
  }
  const loopback = url !== null && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url === null || url.username || url.password || !(url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) {
    throw new Error('webhookUrl must be https://, or http:// to a loopback address, with no user name or password in it.');
  }
}

export function defaultHome({ platform = process.platform, env = process.env, homedir = os.homedir() } = {}) {
  if (env.WHATSAPP_GATEWAY_HOME) return env.WHATSAPP_GATEWAY_HOME;
  if (platform === 'darwin') return path.join(homedir, 'Library', 'Application Support', 'WhatsAppLocalGateway');
  if (platform === 'win32') return path.join(env.LOCALAPPDATA || path.join(homedir, 'AppData', 'Local'), 'WhatsAppLocalGateway');
  return path.join(env.XDG_STATE_HOME || path.join(homedir, '.local', 'state'), 'whatsapp-local-gateway');
}

export function loadConfig() {
  const runtimeHome = path.resolve(defaultHome());

  const paths = {
    home: runtimeHome,
    auth: path.join(runtimeHome, 'state', 'auth'),
    db: path.join(runtimeHome, 'state', 'gateway.sqlite'),
    media: path.join(runtimeHome, 'state', 'media'),
    imports: path.join(runtimeHome, 'imports'),
    snapshots: path.join(runtimeHome, 'snapshots'),
    logs: path.join(runtimeHome, 'logs'),
    config: path.join(runtimeHome, 'config.json'),
    apiKey: path.join(runtimeHome, 'api-key.txt'),
    pid: path.join(runtimeHome, 'gateway.pid'),
    runtimeInfo: path.join(runtimeHome, 'runtime-info.json')
  };

  for (const directory of [
    paths.home,
    paths.auth,
    paths.media,
    paths.imports,
    paths.snapshots,
    paths.logs
  ]) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  }

  let diskConfig = {};
  if (fs.existsSync(paths.config)) {
    diskConfig = JSON.parse(fs.readFileSync(paths.config, 'utf8'));
  }

  let apiKey;
  if (fs.existsSync(paths.apiKey)) {
    apiKey = fs.readFileSync(paths.apiKey, 'utf8').trim();
  }
  if (!apiKey || apiKey.length < 32) {
    apiKey = crypto.randomBytes(32).toString('base64url');
    atomicWrite(paths.apiKey, `${apiKey}\n`);
  }

  const config = {
    ...DEFAULTS,
    ...diskConfig,
    apiKeyHash: sha256(apiKey),
    paths
  };

  if (config.host !== '127.0.0.1' && config.host !== '::1') {
    throw new Error('Refusing to start: host must remain loopback-only (127.0.0.1 or ::1).');
  }
  if (!Number.isInteger(config.port) || config.port < 1024 || config.port > 65535) {
    throw new Error('Invalid local gateway port.');
  }
  assertWebhookUrl(config.webhookUrl);

  const persisted = Object.fromEntries(
    Object.entries(config).filter(([key]) => key !== 'paths')
  );
  atomicWrite(paths.config, `${JSON.stringify(persisted, null, 2)}\n`);
  atomicWrite(
    paths.runtimeInfo,
    `${JSON.stringify({ host: config.host, port: config.port, home: paths.home }, null, 2)}\n`
  );

  return config;
}
