import test from 'node:test';
import assert from 'node:assert/strict';
import { gatewayBaseUrl } from '../scripts/gateway-cli.mjs';

test('the command-line client defaults to the local gateway port', () => {
  assert.equal(gatewayBaseUrl(undefined), 'http://127.0.0.1:3210');
  assert.equal(gatewayBaseUrl(''), 'http://127.0.0.1:3210');
});

test('the command-line client accepts only loopback http addresses', () => {
  assert.equal(gatewayBaseUrl('http://127.0.0.1:4000'), 'http://127.0.0.1:4000');
  assert.equal(gatewayBaseUrl('http://localhost:4000/'), 'http://localhost:4000');
  assert.equal(gatewayBaseUrl('http://[::1]:4000'), 'http://[::1]:4000');
  for (const bad of ['https://127.0.0.1:4000', 'http://example.com:3210', 'http://127.0.0.1.example.com:3210', 'http://user:secret@127.0.0.1:3210', 'ftp://127.0.0.1', 'not a url']) {
    assert.throws(() => gatewayBaseUrl(bad), /WHATSAPP_GATEWAY_URL must be http/, bad);
  }
});
