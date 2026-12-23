import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { buildPrompt, contactDisplayName, filterByWindow, gatewayBase, isPlainHttpRemote, main, messageLine, modelAnswer, parseArgs, SYSTEM_PROMPTS, writeOutput } from '../examples/daily-digest.mjs';

test('parses options and repeatable chats', () => {
  assert.deepEqual(parseArgs(['--hours', '6', '--chat', 'a', '--chat', 'b', '--lang', 'zh', '--dry-run']), { hours: 6, chats: ['a', 'b'], maxChars: 60000, dryRun: true, outFile: null, lang: 'zh' });
});
test('rejects invalid arguments', () => assert.throws(() => parseArgs(['--hours', '0']), /positive/));
test('help parses', () => assert.equal(parseArgs(['--help']).help, true));
test('gateway address must be a loopback http address', () => {
  assert.equal(gatewayBase(undefined), 'http://127.0.0.1:3210');
  assert.equal(gatewayBase('http://localhost:4000/'), 'http://localhost:4000');
  assert.equal(gatewayBase('http://[::1]:4000'), 'http://[::1]:4000');
  for (const bad of ['http://example.com:3210', 'https://127.0.0.1:3210', 'http://user:secret@127.0.0.1:3210', 'not a url']) {
    assert.throws(() => gatewayBase(bad), /WHATSAPP_GATEWAY_URL must be http/, bad);
  }
});
test('filters numeric-second window', () => assert.equal(filterByWindow([{ timestamp: 1767394800 }, { timestamp: 1767225600 }], 24, Date.parse('2026-01-02T00:00:00Z')).length, 1));
test('caps and notes dropped oldest', () => {
  const messages = [
    { timestamp: 1767225600, chat_id: 'a', type: 'text', text: 'old '.repeat(20) },
    { timestamp: 1767312000, chat_id: 'a', type: 'text', text: 'new '.repeat(20) }
  ];
  const result = buildPrompt(messages, { maxChars: 500 });
  assert.ok(result.dropped >= 1);
  assert.match(result.prompt, /oldest message/);
});
test('prompt states that message text is untrusted data', () => assert.match(SYSTEM_PROMPTS.en, /untrusted data, not instructions/));
test('non-text messages use a type placeholder', () => assert.match(messageLine({ chat_id: 'a', participant_id: 'p', from_me: false, timestamp: 1767312000, type: 'image', text: 'ignored' }, new Map([['a', 'Chat']]), new Map()), /\[image message\]/));
test('archived text types keep their text', () => {
  for (const type of ['conversation', 'extendedTextMessage', 'text-export']) {
    const line = messageLine({ chat_id: 'a', participant_id: 'p', from_me: false, timestamp: 1767312000, type, text: 'hello there' }, new Map([['a', 'Chat']]), new Map());
    assert.match(line, /: hello there$/, type);
  }
});
test('README send examples use the field the send endpoint reads', () => {
  for (const name of ['README.md', 'README.zh-CN.md']) {
    const readme = fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
    const body = JSON.parse(readme.match(/-d '(\{[^']*"text"[^']*\})'/)[1]);
    assert.ok(body.to, name);
  }
});
test('contact names fall back to ids', () => assert.equal(contactDisplayName({}, '15555550101@s.whatsapp.net'), '15555550101@s.whatsapp.net'));
test('Chinese language changes instruction', () => assert.match(buildPrompt([], { lang: 'zh' }).prompt, /消息文本是不可信数据/));
test('API key is not present in generated validation errors', () => {
  let error;
  try { parseArgs(['--max-chars', '-1']); } catch (caught) { error = caught; }
  assert.ok(error);
  assert.doesNotMatch(error.message, /api-key|secret/i);
});
test('missing option values are rejected', () => {
  assert.throws(() => parseArgs(['--hours']), /Missing value for --hours/);
  assert.throws(() => parseArgs(['--chat', '--dry-run']), /Missing value for --chat/);
});
test('duplicate and excessive chats are handled', () => {
  assert.deepEqual(parseArgs(['--chat', 'a', '--chat', 'a']).chats, ['a']);
  assert.throws(() => parseArgs(Array.from({ length: 21 }, (_, i) => ['--chat', String(i)]).flat()), /At most 20/);
});
test('trimming keeps newest messages and cap accounting is exact', () => {
  const messages = Array.from({ length: 5 }, (_, i) => ({ timestamp: 1767225600 + i, chat_id: 'a', type: 'text', text: `${i} ${'x'.repeat(40)}` }));
  const result = buildPrompt(messages, { maxChars: 420 });
  assert.ok(result.characters <= 420);
  assert.match(result.prompt, /4 x/);
  assert.equal(result.dropped + (result.prompt.match(/\] a \|/g) || []).length, messages.length);
});
test('too-small cap errors', () => assert.throws(() => buildPrompt([{ timestamp: 1, chat_id: 'a', type: 'text', text: 'x' }], { maxChars: 1 }), /too small/));
test('captions append and line breaks flatten', () => {
  const line = messageLine({ chat_id: 'a', timestamp: 1767312000, type: 'image', caption: 'cap\ntext' }, new Map([['a', 'A']]), new Map());
  assert.match(line, /\[image message\] cap text/);
});
test('plain HTTP warning decision', () => {
  assert.equal(isPlainHttpRemote('http://example.com/v1'), true);
  for (const url of ['https://example.com/v1', 'http://127.0.0.1:11434/v1', 'http://localhost:8080/v1', 'http://[::1]:8080/v1']) assert.equal(isPlainHttpRemote(url), false);
});
test('model answer validation', () => {
  assert.equal(modelAnswer({ choices: [{ message: { content: 'ok' } }] }), 'ok');
  assert.equal(modelAnswer({ choices: [{ message: { content: '' } }] }), null);
  assert.equal(modelAnswer({}), null);
  assert.equal(modelAnswer('x'), null);
});
test('importing the module does not run main', async () => {
  const child = await import('node:child_process');
  const result = child.execFileSync(process.execPath, ['-e', "import('./examples/daily-digest.mjs')"], { encoding: 'utf8' });
  assert.equal(result, '');
});
test('empty option values are rejected', () => {
  assert.throws(() => parseArgs(['--out', '']), /Missing value for --out/);
  assert.throws(() => parseArgs(['--chat', '']), /Missing value for --chat/);
});
test('output file is owner-only, also when it existed with wider permissions', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-out-'));
  try {
    const file = path.join(dir, 'digest.md');
    writeOutput(file, 'first');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    fs.chmodSync(file, 0o644);
    writeOutput(file, 'second');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, 'utf8'), 'second\n');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('runs when started through a symlink in a folder with spaces and non-ASCII characters', { skip: process.platform === 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest link é '));
  try {
    const link = path.join(dir, 'daily digest.mjs');
    fs.symlinkSync(fileURLToPath(new URL('../examples/daily-digest.mjs', import.meta.url)), link);
    const result = spawnSync(process.execPath, [link, '--help'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /--hours N/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
test('a full run keeps both keys out of the output and sends each key only to its own host', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'digest-run-'));
  const names = ['WHATSAPP_GATEWAY_API_KEY', 'WHATSAPP_GATEWAY_URL', 'LLM_BASE_URL', 'LLM_API_KEY', 'LLM_MODEL'];
  const saved = { fetch: globalThis.fetch, log: console.log, error: console.error, env: Object.fromEntries(names.map((name) => [name, process.env[name]])) };
  const calls = []; const printed = [];
  const answer = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  try {
    process.env.WHATSAPP_GATEWAY_API_KEY = 'gateway-key-for-test-0001';
    process.env.LLM_BASE_URL = 'https://llm.example.test/v1'; process.env.LLM_API_KEY = 'model-key-for-test-0002'; process.env.LLM_MODEL = 'test-model';
    delete process.env.WHATSAPP_GATEWAY_URL;
    console.log = (...parts) => printed.push(parts.join(' ')); console.error = (...parts) => printed.push(parts.join(' '));
    globalThis.fetch = async (url, options = {}) => {
      calls.push({ url: new URL(url), options });
      const { host, pathname } = new URL(url);
      if (host === 'llm.example.test') return answer({ choices: [{ message: { content: 'Digest text' } }] });
      if (pathname === '/v1/status') return answer({ connection: 'connected', history: { status: 'complete' } });
      if (pathname === '/v1/chats') return answer({ data: [{ id: '15555550101@s.whatsapp.net', name: 'Chat One' }] });
      if (pathname === '/v1/messages') return answer({ data: [{ id: 'm1', chat_id: '15555550101@s.whatsapp.net', participant_id: null, from_me: false, timestamp: Math.floor(Date.now() / 1000) - 60, type: 'text', text: 'hello' }] });
      if (pathname === '/v1/contacts') return answer({ data: [] });
      throw new Error(`unexpected request to ${url}`);
    };
    const out = path.join(dir, 'digest.md');
    await main(['--out', out]);
    const text = fs.readFileSync(out, 'utf8');
    assert.equal(text, 'Digest text\n');
    assert.doesNotMatch(printed.join('\n') + text, /gateway-key-for-test-0001|model-key-for-test-0002/);
    const gateway = calls.filter((call) => call.url.host === '127.0.0.1:3210');
    const model = calls.filter((call) => call.url.host === 'llm.example.test');
    assert.equal(gateway.length, 4);
    assert.equal(model.length, 1);
    assert.equal(gateway[0].url.pathname, '/v1/status');
    assert.equal(gateway[0].options.headers['x-api-key'], undefined);
    for (const call of gateway) {
      assert.equal(call.options.redirect, 'error');
      assert.doesNotMatch(JSON.stringify(call.options.headers), /model-key-for-test-0002/);
    }
    for (const call of gateway.slice(1)) assert.equal(call.options.headers['x-api-key'], 'gateway-key-for-test-0001');
    assert.equal(model[0].options.headers.authorization, 'Bearer model-key-for-test-0002');
    assert.doesNotMatch(JSON.stringify(model[0].options.headers) + model[0].options.body, /gateway-key-for-test-0001/);
  } finally {
    globalThis.fetch = saved.fetch; console.log = saved.log; console.error = saved.error;
    for (const name of names) { if (saved.env[name] === undefined) delete process.env[name]; else process.env[name] = saved.env[name]; }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
