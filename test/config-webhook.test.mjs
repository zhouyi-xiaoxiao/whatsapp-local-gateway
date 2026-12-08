import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { assertWebhookUrl, loadConfig } from '../src/config.mjs';

test('webhookUrl may be unset, https, or http to a loopback address', () => {
  for (const ok of [null, undefined, 'https://example.com/hook', 'http://127.0.0.1:9000/hook', 'http://localhost:9000/hook', 'http://[::1]:9000/hook']) {
    assert.doesNotThrow(() => assertWebhookUrl(ok), String(ok));
  }
});

test('webhookUrl refuses plain http to other hosts and values that are not URLs', () => {
  const refused = [
    'http://example.com/hook', 'HTTP://example.com/hook', 'http://127.0.0.1.example.com/hook', 'http://localhost.evil.example/hook', 'http://localhost./hook',
    'http://[::ffff:127.0.0.1]/hook', 'https://user:secret@example.com/hook', 'http://user:secret@127.0.0.1:9000/hook',
    'ftp://example.com', 'not a url', '', 42, {}, ['https://example.com/hook']
  ];
  for (const bad of refused) {
    assert.throws(() => assertWebhookUrl(bad), /webhookUrl must be https:\/\/, or http:\/\/ to a loopback address/, JSON.stringify(bad));
  }
});

test('loadConfig applies the webhookUrl rule at startup', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-config-'));
  const previous = process.env.WHATSAPP_GATEWAY_HOME;
  process.env.WHATSAPP_GATEWAY_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.WHATSAPP_GATEWAY_HOME;
    else process.env.WHATSAPP_GATEWAY_HOME = previous;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const configPath = path.join(home, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ webhookUrl: 'http://example.com/hook' }));
  assert.throws(() => loadConfig(), /webhookUrl must be/);
  fs.writeFileSync(configPath, JSON.stringify({ webhookUrl: 'https://example.com/hook' }));
  assert.equal(loadConfig().webhookUrl, 'https://example.com/hook');
});
