import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const file = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
const begin = file.indexOf('/* TEXT-BEGIN */');
const end = file.indexOf('/* TEXT-END */');
assert.ok(begin >= 0 && end > begin, 'TEXT markers are present');
const source = file.slice(begin + '/* TEXT-BEGIN */'.length, end);
const TEXT = new Function(`${source}; return TEXT;`)();

test('English and Chinese text catalogs match and are complete', () => {
  assert.deepEqual(Object.keys(TEXT.en).sort(), Object.keys(TEXT.zh).sort());
  for (const lang of ['en', 'zh']) {
    for (const [key, value] of Object.entries(TEXT[lang])) {
      assert.equal(typeof value, 'string', `${lang}.${key} is a string`);
      assert.ok(value.trim(), `${lang}.${key} is not empty`);
    }
  }
  for (const key of ['starting', 'connecting', 'awaiting_scan', 'pairing', 'connected', 'reconnecting', 'disconnected', 'logged_out', 'error', 'stopped',
    'client_outdated', 'connection_replaced', 'session_error', 'session_incompatible', 'connection_rejected']) {
    assert.ok(file.includes(`'${key}'`), `page lists connection value ${key}`);
    assert.ok(TEXT.en[key], `English connection value ${key}`);
    assert.ok(TEXT.zh[key], `Chinese connection value ${key}`);
  }
});

test('language follows ?lang= first, then the browser language', () => {
  const from = file.indexOf('/* LANG-BEGIN */');
  const to = file.indexOf('/* LANG-END */');
  assert.ok(from >= 0 && to > from, 'LANG markers are present');
  const resolveLang = new Function(`${file.slice(from + '/* LANG-BEGIN */'.length, to)}; return resolveLang;`)();
  assert.equal(resolveLang('zh-CN', 'en-US'), 'zh');
  assert.equal(resolveLang('ZH', 'en-US'), 'zh');
  assert.equal(resolveLang('en', 'zh-CN'), 'en');
  assert.equal(resolveLang('EN-gb', 'zh-CN'), 'en');
  assert.equal(resolveLang(null, 'zh-TW'), 'zh');
  assert.equal(resolveLang('fr', 'zh-TW'), 'zh');
  assert.equal(resolveLang(null, undefined), 'en');
  assert.equal(resolveLang('', 'de-DE'), 'en');
});

test('page text is set as text, never as HTML', () => {
  assert.doesNotMatch(file, /innerHTML|outerHTML|insertAdjacentHTML|document\.write/);
});

test('page is self-contained and has no absolute resource URLs', () => {
  assert.doesNotMatch(file, /https?:\/\//);
  assert.doesNotMatch(file, /<script\s+src=/i);
  assert.doesNotMatch(file, /<link\s/i);
});
