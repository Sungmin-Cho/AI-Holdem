// What a solve may take of the machine (tools/solver-resources.js): threads, memory, and whether a game comes first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { gameRunning, solverMemory, solverThreads } from '../tools/solver-resources.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const GIB = 1024 ** 3;

test('threads: the performance cores where the system names them, else half the logical cores less two, at least one', () => {
  assert.equal(solverThreads({ cores: 5, logical: 15 }), 5);
  for (const [logical, threads] of [[1, 1], [4, 1], [6, 1], [8, 2], [9, 2], [16, 6], [32, 14]]) assert.equal(solverThreads({ cores: null, logical }), threads, String(logical));
  const here = solverThreads();
  assert.ok(Number.isSafeInteger(here) && here >= 1 && here <= 1024);
});

test('memory: 40% of the machine, at most 16 GiB', () => {
  for (const [total, limit] of [[2 * GIB, Math.floor(0.8 * GIB)], [8 * GIB, Math.floor(3.2 * GIB)], [40 * GIB, 16 * GIB], [48 * GIB, 16 * GIB]]) assert.equal(solverMemory(total), limit);
  assert.ok(solverMemory() > 0);
});

test('a game is under way as long as its loop holds the lock of the store; what cannot be told is taken for one', () => {
  const store = createOwnedTempDir('solver-resources');
  assert.equal(gameRunning(store), false);
  fs.mkdirSync(path.join(store, 'loop.lock.d'));
  assert.equal(gameRunning(store), true);
  fs.rmdirSync(path.join(store, 'loop.lock.d'));
  assert.equal(gameRunning(store), false);
  for (const code of ['EACCES', 'EPERM', 'EIO', 'ENOTDIR', undefined]) assert.equal(gameRunning(store, { lstat: () => { throw Object.assign(new Error('injected'), { code }); } }), true, String(code));
});
