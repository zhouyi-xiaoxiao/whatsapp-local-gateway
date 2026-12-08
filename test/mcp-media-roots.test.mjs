import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mediaRoots, validateMediaPath } from '../src/mcp-server.mjs';

test('mediaRoots uses outbox only by default', () => {
  assert.deepEqual(mediaRoots({ outboxRoot: '/tmp/outbox', mediaRootsEnv: '' }), ['/tmp/outbox']);
});
test('mediaRoots honours existing extra roots', () => {
  assert.deepEqual(mediaRoots({ outboxRoot: '/tmp/outbox', mediaRootsEnv: `/missing${path.delimiter}/tmp/media`, exists: (p) => p === '/tmp/media' }), ['/tmp/outbox', '/tmp/media']);
});
test('media validation refuses paths outside every root', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-media-'));
  const root = path.join(dir, 'outbox'); const outside = path.join(dir, 'outside');
  fs.mkdirSync(root); fs.mkdirSync(outside); const file = path.join(outside, 'x.txt'); fs.writeFileSync(file, 'x');
  assert.throws(() => validateMediaPath(file, { roots: [root] }), /limited to these roots/);
});
test('media validation refuses symlinks', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-media-'));
  const root = path.join(dir, 'outbox'); fs.mkdirSync(root); const target = path.join(root, 'target.txt'); fs.writeFileSync(target, 'x');
  const link = path.join(root, 'link.txt'); fs.symlinkSync(target, link);
  assert.throws(() => validateMediaPath(link, { roots: [root] }), /Symbolic-link/);
});
