import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultHome } from '../src/config.mjs';

test('defaultHome uses explicit override', () => {
  assert.equal(defaultHome({ platform: 'linux', env: { WHATSAPP_GATEWAY_HOME: '/custom/home' }, homedir: '/home/test' }), '/custom/home');
});
test('defaultHome selects platform defaults', () => {
  assert.equal(defaultHome({ platform: 'darwin', env: {}, homedir: '/home/test' }), '/home/test/Library/Application Support/WhatsAppLocalGateway');
  assert.equal(defaultHome({ platform: 'win32', env: { LOCALAPPDATA: 'C:/home/test/AppData/Local' }, homedir: '/home/test' }), 'C:/home/test/AppData/Local/WhatsAppLocalGateway');
  assert.equal(defaultHome({ platform: 'win32', env: {}, homedir: '/home/test' }), '/home/test/AppData/Local/WhatsAppLocalGateway');
  assert.equal(defaultHome({ platform: 'linux', env: { XDG_STATE_HOME: '/state' }, homedir: '/home/test' }), '/state/whatsapp-local-gateway');
  assert.equal(defaultHome({ platform: 'linux', env: {}, homedir: '/home/test' }), '/home/test/.local/state/whatsapp-local-gateway');
});
