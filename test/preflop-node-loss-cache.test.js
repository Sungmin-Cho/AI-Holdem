// The files of what each decision of a preflop result loses by itself (#626). How a file of the cache folder is read, written, replaced
// and removed is one module's for every kind (tools/solver-cache-files.js) and held by test/preflop-cache.test.js; this holds what is
// this kind's own: the numbers are of the result whose bytes they name.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto, { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { NODE_LOSS_CACHE, nodeLossFileOf, readCachedNodeLosses, writeCachedNodeLosses } from '../tools/preflop-node-loss-cache.js';
import { PREFLOP_CACHE, writeCachedResult } from '../tools/preflop-cache.js';
import { writeContent } from '../tools/solver-cache-files.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const root = createOwnedTempDir('preflop-node-loss-cache');
const fresh = () => fs.mkdtempSync(path.join(root, 'c-'));
const keyOf = (k) => k.toString(16).padStart(2, '0').repeat(32);
const KEY = keyOf(0xab);
const RESULT = 'd'.repeat(64);
const LOSSES = Float64Array.of(0.25, 0, 1.5e-310, 1 / 3, 61.5);
const OF = { resultSha256: RESULT, nodes: LOSSES.length };
const there = (dir) => fs.readdirSync(dir, { recursive: true }).filter((name) => /\.(bin|tmp)$/.test(name)).map((name) => name.split(path.sep).join('/')).sort();
const kept = (dir) => { assert.equal(writeCachedNodeLosses(KEY, LOSSES, { dir, resultSha256: RESULT }), true); return nodeLossFileOf(KEY, { dir }); };

test('kept under the spec hash in a folder of its own, and read back to the bit for the result they were kept with', () => {
  const dir = fresh();
  assert.equal(kept(dir), path.join(dir, 'preflop', 'node-loss', 'v1', 'ab', `${KEY}.bin`));
  assert.deepEqual(there(dir), [`preflop/node-loss/v1/ab/${KEY}.bin`]);
  const back = readCachedNodeLosses(KEY, { dir, ...OF });
  assert.ok(back instanceof Float64Array);
  assert.deepEqual([...back], [...LOSSES]);
  // the content, byte by byte: the hash of the result's bytes, then a little-endian double a node
  const content = fs.readFileSync(nodeLossFileOf(KEY, { dir })).subarray(80);
  assert.equal(content.length, 32 + 5 * 8);
  assert.equal(content.toString('hex', 0, 32), RESULT);
  assert.equal(content.readDoubleLE(32 + 3 * 8), 1 / 3);
  assert.equal(readCachedNodeLosses(keyOf(0xac), { dir, ...OF }), null, 'another spec');
  for (const key of [undefined, null, '', KEY.toUpperCase(), `../${KEY.slice(3)}`]) {
    assert.deepEqual([nodeLossFileOf(key, { dir }), readCachedNodeLosses(key, { dir, ...OF }), writeCachedNodeLosses(key, LOSSES, { dir, resultSha256: RESULT })], [null, null, false], String(key));
  }
  assert.deepEqual([readCachedNodeLosses(KEY, { dir: null, ...OF }), writeCachedNodeLosses(KEY, LOSSES, { dir: null, resultSha256: RESULT })], [null, false], 'a folder that is no path');
});

test('whole, and not of the bytes or the nodes of the result asked about: none, and the file goes', () => {
  for (const [what, asked] of Object.entries({
    'a result of other bytes': { ...OF, resultSha256: `${'d'.repeat(63)}e` }, 'no hash': { ...OF, resultSha256: undefined }, 'a node more': { ...OF, nodes: 6 }, 'a node less': { ...OF, nodes: 4 }, 'no count': { resultSha256: RESULT },
  })) {
    const dir = fresh();
    const file = kept(dir);
    assert.deepEqual([readCachedNodeLosses(KEY, { dir, ...asked }), fs.existsSync(file)], [null, false], what);
  }
});

test('numbers that are no losses are neither written nor read back; nor a file broken anywhere or cut short', () => {
  for (const bad of [Float64Array.of(1, NaN), Float64Array.of(1, -1e-300), Float64Array.of(Infinity), Float32Array.of(1), [1, 2], null, undefined]) {
    const dir = fresh();
    assert.equal(writeCachedNodeLosses(KEY, bad, { dir, resultSha256: RESULT }), false, String(bad));
    assert.deepEqual(there(dir), []);
  }
  for (const sha of [undefined, null, 'd'.repeat(63), 'D'.repeat(64), `${RESULT}00`, `00${RESULT}`, `${'d'.repeat(63)}g`]) {
    const dir = fresh();
    assert.equal(writeCachedNodeLosses(KEY, LOSSES, { dir, resultSha256: sha }), false, String(sha));
    assert.deepEqual(there(dir), []);
  }
  assert.equal(writeCachedNodeLosses(KEY, LOSSES), false, 'nothing said of the result');
  // what is too large is not written; nor what cannot be put into bytes, and nothing is thrown
  assert.equal(NODE_LOSS_CACHE.maxContentBytes, 4_194_304);
  const most = (4_194_304 - 32) / 8;
  const large = fresh();
  assert.equal(writeCachedNodeLosses(KEY, new Float64Array(most + 1), { dir: large, resultSha256: RESULT }), false);
  const odd = Object.assign(Float64Array.of(1), { forEach: () => { throw new RangeError('Array buffer allocation failed'); } });
  assert.equal(writeCachedNodeLosses(KEY, odd, { dir: large, resultSha256: RESULT }), false);
  const gone = Float64Array.of(1);
  structuredClone(gone.buffer, { transfer: [gone.buffer] });
  assert.equal(writeCachedNodeLosses(KEY, gone, { dir: large, resultSha256: RESULT }), false, 'an array whose memory was given away');
  assert.deepEqual(there(large), []);
  assert.equal(writeCachedNodeLosses(KEY, new Float64Array(most), { dir: large, resultSha256: RESULT }), true);
  // a file whose envelope is whole and whose numbers are not losses
  for (const bad of [NaN, -1, Infinity]) {
    const dir = fresh();
    const content = Buffer.alloc(32 + LOSSES.length * 8);
    content.write(RESULT, 0, 'hex');
    content.writeDoubleLE(bad, 32 + 2 * 8);
    writeContent({ ...NODE_LOSS_CACHE, root: 'preflop/node-loss/v1', magic: 'PF5L' }, KEY, content, { dir });
    assert.deepEqual([readCachedNodeLosses(KEY, { dir, ...OF }), there(dir)], [null, []], String(bad));
  }
  for (const at of [8, 40, 72, 80, 80 + 32, 80 + 32 + 5 * 8 - 1]) {
    const dir = fresh();
    const file = kept(dir);
    const bytes = fs.readFileSync(file);
    bytes[at] ^= 1;
    fs.writeFileSync(file, bytes);
    assert.equal(readCachedNodeLosses(KEY, { dir, ...OF }), null, `byte ${at}`);
  }
  const dir = fresh();
  fs.truncateSync(kept(dir), 100);
  assert.equal(readCachedNodeLosses(KEY, { dir, ...OF }), null, 'cut short');
});

test('a write or a read that the file system refuses, or that fails before or after it, throws nothing and leaves nothing half done', (t) => {
  const refused = () => { throw Object.assign(new Error('refused'), { code: 'EACCES' }); };
  for (const step of ['mkdirSync', 'openSync', 'writeSync', 'renameSync']) {
    const dir = fresh();
    assert.equal(writeCachedNodeLosses(KEY, LOSSES, { dir, resultSha256: RESULT, fsApi: { ...fs, [step]: refused } }), false, step);
    assert.deepEqual(there(dir), [], step);
  }
  const dir = fresh();
  kept(dir);
  for (const step of ['lstatSync', 'openSync', 'fstatSync', 'readSync']) assert.equal(readCachedNodeLosses(KEY, { dir, ...OF, fsApi: { ...fs, [step]: refused } }), null, step);
  assert.deepEqual([...readCachedNodeLosses(KEY, { dir, ...OF })], [...LOSSES], 'the file is still there');
  // what the writing and the reading of every kind do outside their own guard: the name of the temporary file, the hash of what was read
  const empty = fresh();
  for (const name of ['randomBytes', 'createHash']) {
    const broken = t.mock.method(crypto, name, refused);
    assert.equal(writeCachedNodeLosses(KEY, LOSSES, { dir: empty, resultSha256: RESULT }), false, name);
    if (name === 'createHash') assert.equal(readCachedNodeLosses(KEY, { dir, ...OF }), null, name);
    assert.ok(broken.mock.callCount() > 0, name);
    broken.mock.restore();
  }
  assert.deepEqual(there(empty), []);
  assert.deepEqual([...readCachedNodeLosses(KEY, { dir, ...OF })], [...LOSSES]);
});

test('as many are kept as results, the ones written longest ago go first; the results beside them are neither counted nor touched', () => {
  assert.equal(NODE_LOSS_CACHE.maxFiles, PREFLOP_CACHE.maxFiles);
  const dir = fresh();
  const seen = {};
  assert.equal(writeCachedResult(keyOf(0), Uint8Array.of(1, 2, 3), { dir, seen }), true);
  assert.equal(seen.sha256, createHash('sha256').update(Uint8Array.of(1, 2, 3)).digest('hex'), 'a write tells the hash of what it wrote');
  for (let k = 1; k <= 26; k += 1) {
    writeCachedNodeLosses(keyOf(k), LOSSES, { dir, resultSha256: RESULT });
    fs.utimesSync(nodeLossFileOf(keyOf(k), { dir }), k, k);
  }
  assert.deepEqual(there(dir), [...Array.from({ length: 24 }, (_, i) => keyOf(i + 3)).map((key) => `preflop/node-loss/v1/${key.slice(0, 2)}/${key}.bin`), `preflop/v1/00/${keyOf(0)}.bin`].sort());
  const told = {};
  assert.equal(writeCachedResult(keyOf(1), Uint8Array.of(1), { dir, seen: told, fsApi: { ...fs, renameSync: () => { throw new Error('refused'); } } }), false);
  assert.deepEqual(told, {}, 'nothing is told of a file that is not in place');
});
