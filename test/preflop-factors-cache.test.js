// The files of the preflop solver's factors (#614). How a file of the cache folder is read, written, replaced and removed is one
// module's for both kinds (tools/solver-cache-files.js) and held by test/preflop-cache.test.js; this holds what is this kind's own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FACTORS_CACHE, factorsFileOf, readCachedFactors, writeCachedFactors } from '../tools/preflop-factors-cache.js';
import { writeContent } from '../tools/solver-cache-files.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const root = createOwnedTempDir('preflop-factors-cache');
const fresh = () => fs.mkdtempSync(path.join(root, 'c-'));
const keyOf = (k) => k.toString(16).padStart(2, '0').repeat(32);
const KEY = keyOf(0xab);
const BYTES = Uint8Array.from({ length: 4096 }, (_, i) => (i * 31) % 251);
const there = (dir) => fs.readdirSync(dir, { recursive: true }).filter((name) => /\.(bin|tmp)$/.test(name)).map((name) => name.split(path.sep).join('/')).sort();

test('kept under its key in a folder of its own, and read back as it was; another key, and one that is no key, is a miss', () => {
  const dir = fresh();
  assert.equal(writeCachedFactors(KEY, BYTES, { dir }), true);
  assert.deepEqual(there(dir), [`preflop/factors/v1/ab/${KEY}.bin`]);
  assert.equal(factorsFileOf(KEY, { dir }), path.join(dir, 'preflop', 'factors', 'v1', 'ab', `${KEY}.bin`));
  assert.deepEqual(readCachedFactors(KEY, BYTES.length, { dir }), BYTES);
  assert.equal(readCachedFactors(keyOf(0xac), BYTES.length, { dir }), null);
  for (const key of [undefined, null, '', KEY.toUpperCase(), `${KEY}0`, `../${KEY.slice(3)}`]) {
    assert.deepEqual([factorsFileOf(key, { dir }), readCachedFactors(key, BYTES.length, { dir }), writeCachedFactors(key, BYTES, { dir })], [null, null, false], String(key));
  }
  assert.equal(there(dir).length, 1);
});

test('a file that is broken anywhere, or of another length than asked for, is a miss, and goes', () => {
  const file = (dir) => factorsFileOf(KEY, { dir });
  const broken = { key: 8, 'the content\'s hash': 40, 'the content\'s length': 72, 'the first byte of the content': 80, 'its last byte': 80 + BYTES.length - 1 };
  for (const [what, at] of Object.entries(broken)) {
    const dir = fresh();
    writeCachedFactors(KEY, BYTES, { dir });
    const bytes = fs.readFileSync(file(dir));
    bytes[at] ^= 1;
    fs.writeFileSync(file(dir), bytes);
    assert.deepEqual([readCachedFactors(KEY, BYTES.length, { dir }), fs.existsSync(file(dir))], [null, false], what);
  }
  const dir = fresh();
  writeCachedFactors(KEY, BYTES, { dir });
  fs.truncateSync(file(dir), 2000);
  assert.deepEqual([readCachedFactors(KEY, BYTES.length, { dir }), fs.existsSync(file(dir))], [null, false], 'cut short');
  writeCachedFactors(KEY, BYTES, { dir });
  assert.deepEqual([readCachedFactors(KEY, BYTES.length + 8, { dir }), fs.existsSync(file(dir))], [null, false], 'whole, and not of the length its reader wants');
});

test('a file of another version or kind at the address is neither read, replaced nor removed', () => {
  for (const kind of [{ version: 2, magic: 'PF5F' }, { version: 1, magic: 'PF5C' }]) {
    const dir = fresh();
    writeContent({ ...FACTORS_CACHE, root: 'preflop/factors/v1', ...kind }, KEY, BYTES, { dir });
    const kept = fs.readFileSync(factorsFileOf(KEY, { dir }));
    assert.deepEqual([readCachedFactors(KEY, BYTES.length, { dir }), writeCachedFactors(KEY, BYTES, { dir })], [null, false]);
    assert.ok(fs.readFileSync(factorsFileOf(KEY, { dir })).equals(kept));
  }
});

test('past six files the ones written longest ago go; the results beside them are not counted, nor touched', () => {
  const dir = fresh();
  const result = path.join(dir, 'preflop', 'v1', '00', `${keyOf(0)}.bin`);
  fs.mkdirSync(path.dirname(result), { recursive: true });
  fs.writeFileSync(result, 'a result');
  for (let k = 1; k <= 8; k += 1) {
    assert.equal(writeCachedFactors(keyOf(k), BYTES, { dir }), true);
    fs.utimesSync(factorsFileOf(keyOf(k), { dir }), k, k);
  }
  assert.deepEqual(there(dir), [3, 4, 5, 6, 7, 8].map((k) => `preflop/factors/v1/0${k}/${keyOf(k)}.bin`).concat(`preflop/v1/00/${keyOf(0)}.bin`).sort());
  assert.equal(FACTORS_CACHE.maxFiles, 6);
});

test('a write that fails leaves nothing behind and throws nothing; what is too large is not written', () => {
  const dir = fresh();
  const full = { ...fs, writeSync: () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); } };
  assert.equal(writeCachedFactors(KEY, BYTES, { dir, fsApi: full }), false);
  assert.deepEqual(there(dir), []);
  assert.equal(writeCachedFactors(KEY, { length: 10 }, { dir }), false);
  assert.equal(writeCachedFactors(KEY, new Uint8Array(FACTORS_CACHE.maxContentBytes + 1), { dir }), false);
});
