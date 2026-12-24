// Test only. Loaded with --import: runs the real gateway and the real Baileys stanza handling
// against sim/fake-server.mjs. Only the WebSocket client and the Noise encryption layer are
// replaced, and every connection to a non-loopback address is refused.
import net from 'node:net';
import { registerHooks } from 'node:module';

const fake = new URL('./fake-server.mjs', import.meta.url).href;
const replaced = [
  [/\/baileys\/lib\/Socket\/Client\/websocket\.js$/, 'WebSocketClient'],
  [/\/baileys\/lib\/Utils\/noise-handler\.js$/, 'makeNoiseHandler']
];
registerHooks({
  load(url, context, next) {
    const hit = replaced.find(([pattern]) => pattern.test(url));
    return hit
      ? { format: 'module', shortCircuit: true, source: `export { ${hit[1]} } from ${JSON.stringify(fake)};` }
      : next(url, context);
  }
});

const loopback = new Set(['127.0.0.1', '::1', 'localhost']);
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const options = Array.isArray(args[0]) ? args[0][0] : args[0];
  const host = typeof options === 'object' ? options.host : args[1];
  if (!options?.path && !loopback.has(host ?? 'localhost')) throw new Error('sim: network access refused');
  return connect.apply(this, args);
};
globalThis.fetch = async () => { throw new Error('sim: network access refused'); };
