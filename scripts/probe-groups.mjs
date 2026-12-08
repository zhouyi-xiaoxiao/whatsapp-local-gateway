// Offline probe of the group code paths in this repository.
// Never loads config, credentials or WhatsAppGateway and never opens an upstream socket.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
const sourceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { GatewayDatabase } = await import(pathToFileURL(path.join(sourceRoot, 'src/db.mjs')));
const { GatewayHttpServer } = await import(pathToFileURL(path.join(sourceRoot, 'src/http.mjs')));
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-group-probe-'));
const db = new GatewayDatabase(path.join(directory, 'test.sqlite'));
const key = 'offline-test-key-00000000000000000000';
fs.writeFileSync(path.join(directory, 'api-key.txt'), key, { mode: 0o600 });
const preload = path.join(directory, 'stub-fetch.mjs');
fs.writeFileSync(preload, `globalThis.fetch = async (url, options) => {
  const u = new URL(url);
  if (u.hostname !== '127.0.0.1') throw new Error('Offline probe refused network');
  const data = options.body ? JSON.parse(options.body) : {};
  return new Response(JSON.stringify({ok:true, offlineStub:true, path:u.pathname, method:options.method, body:data, hasKey:Boolean(options.headers['idempotency-key']), connection:'offline-stub'}), {status:200,headers:{'content-type':'application/json'}});
};\n`);
const config = { host: '127.0.0.1', port: 0, apiKeyHash: crypto.createHash('sha256').update(key).digest('hex'), sendRateLimitPerMinute: 10 };
const gateway = new EventEmitter(); let mutations = 0;
gateway.ensureConnected = () => {};
gateway.socket = { user: { id: '441111111111:1@s.whatsapp.net' }, groupCreate: () => { mutations++; throw new Error('Unexpected side effect'); }, onWhatsApp: () => { mutations++; throw new Error('Unexpected lookup'); } };
const logger = { child() { return this; }, info() {}, error() {}, warn() {} };
const server = new GatewayHttpServer({ config, db, whatsapp: gateway, logger });
const client = new Client({ name: 'offline-group-probe', version: '1.0.0' });
const report = { offline: true };
try {
  await server.start(); config.port = server.server.address().port;
  const request = { subject: 'Offline probe', participants: ['442222222222@s.whatsapp.net'], expectedSelfJid: '441111111111@s.whatsapp.net' };
  const response = await fetch(`http://127.0.0.1:${config.port}/v1/groups/preview`, { method: 'POST', headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: JSON.stringify(request) });
  report.httpPreviewStatus = response.status; report.httpPreview = await response.json();
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ['--import', preload, path.join(sourceRoot, 'src/mcp-server.mjs')], cwd: sourceRoot,
    env: { ...process.env, WHATSAPP_GATEWAY_HOME: directory }, stderr: 'pipe' }));
  const listing = await client.listTools();
  const names = ['whatsapp_preview_group', 'whatsapp_create_group'];
  const tools = listing.tools.filter((tool) => names.includes(tool.name));
  report.mcpTools = tools.map((tool) => ({ name: tool.name, required: tool.inputSchema.required, annotations: tool.annotations }));
  report.mcpToolCount = tools.length;
  if (tools.length === 2) {
    const preview = await client.callTool({ name: names[0], arguments: request });
    assert.equal(preview.structuredContent.path, '/v1/groups/preview');
    const create = await client.callTool({ name: names[1], arguments: { ...request, confirm: true, idempotencyKey: 'offline-test-key' } });
    assert.equal(create.structuredContent.path, '/v1/groups'); assert.equal(create.structuredContent.hasKey, true);
    assert.equal(create.structuredContent.body.confirm, true); assert.equal('idempotencyKey' in create.structuredContent.body, false);
    report.mcpHandlersStubVerified = true;
    const tool = tools.find((t) => t.name === names[1]);
    assert.equal(tool.inputSchema.properties.confirm.const, true);
    assert.ok(tool.inputSchema.required.includes('idempotencyKey'));
    report.mcpSchemaVerified = true;
  }
  report.externalOperations = mutations;
  report.pass = response.status === 200 && report.httpPreview.created === false && report.httpPreview.dryRun === true && tools.length === 2 && mutations === 0;
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (!report.pass) process.exitCode = 1;
} finally {
  await client.close(); await server.stop(); db.close(); fs.rmSync(directory, { recursive: true, force: true });
}
