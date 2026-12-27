// The preflop result cache (#498 PR-B1, DESIGN §11.7): a file per spec hash in the user's solver cache folder, read
// back only when every check holds. A file of this format and version that fails one is removed and is a miss; a file of
// another format or version, one too large to be one, and a read that fails are misses that remove nothing. A write that
// fails throws nothing. Past 24 files the oldest go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  PREFLOP_CACHE, cacheFileOf, readCachedResult, writeCachedResult,
} from '../tools/preflop-cache.js';
import { decodeResult, encodeResult } from '../training/preflop-solver/result.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { jointModel, tableModelIdentity } from '../training/preflop-solver/model.js';
import { labSpecOf, labUtilityOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const root = createOwnedTempDir('preflop-cache');
let made = 0;
const freshDir = () => { made += 1; const dir = path.join(root, `c${made}`); fs.mkdirSync(dir); return dir; };
const pin = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
const PINS = { pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') };

// A real result: a heads-up solve of the committed pair table, 15 big blinds, a few iterations.
const pairBytes = fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url));
const model = jointModel(2, { pair: pairSource(openAllin2(pairBytes, PINS.pair)) }, { pair: PINS.pair });
function solved(stackBb) {
  const { spec, tables, hash } = labSpecOf(preflopLabRequest({ seats: 2, stacksBb: [stackBb, stackBb], anteBbPercent: 0, payouts: null }), { pins: PINS });
  const solver = createPreflopSolver({ ...spec, maxIterations: 25 }, tables, model);
  solver.step(25);
  const result = solver.result();
  return { hash: result.hashes.spec, labHash: hash, bytes: encodeResult(result) };
}
// What the service expects of a two-seat result of the committed pair table.
const EXPECT = { identity: tableModelIdentity({ kind: 'joint2', classes: 169, pins: { pair: PINS.pair } }), seats: 2 };
const A = solved(15);
const B = solved(16);
// (the spec of 25 iterations is another spec than the lab's own: the cache is keyed by the hash the result carries)
assert.notEqual(A.hash, A.labHash);

const HEADER = 80;
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest();
/** A file of this format around `content`, its envelope consistent with it: only the checks inside can refuse it. */
function envelopeOf(hash, content, { magic = 'PF5C', version = 1 } = {}) {
  const out = Buffer.alloc(HEADER + content.length);
  out.write(magic, 0, 'latin1');
  out.writeUInt32LE(version, 4);
  Buffer.from(hash, 'hex').copy(out, 8);
  sha(content).copy(out, 40);
  out.writeUInt32LE(content.length % 2 ** 32, 72);
  out.writeUInt32LE(Math.floor(content.length / 2 ** 32), 76);
  Buffer.from(content).copy(out, HEADER);
  return out;
}
function place(dir, hash, bytes) {
  const file = cacheFileOf(hash, { dir });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}
/** The bytes of a result whose header says its first block holds a billion numbers: nothing is allocated for them. */
function largeBlocks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const length = view.getUint32(8, true);
  const header = JSON.parse(Buffer.from(bytes.subarray(12, 12 + length)).toString('utf8'));
  header.blocks[0][1] = 1e9;
  const json = Buffer.from(JSON.stringify(header), 'utf8');
  const out = Buffer.alloc(12 + json.length + (bytes.length - 12 - length));
  Buffer.from(bytes.subarray(0, 8)).copy(out, 0);
  out.writeUInt32LE(json.length, 8);
  json.copy(out, 12);
  Buffer.from(bytes.subarray(12 + length)).copy(out, 12 + json.length);
  return out;
}
/** The result `A` with its header changed by `change` and encoded again (blocks kept). */
function reencoded(change) {
  const result = decodeResult(A.bytes);
  change(result);
  return encodeResult(result);
}

test('the address: preflop/v1, the first two characters of the hash, the hash; a hash that is not 64 hex characters has none', () => {
  const dir = freshDir();
  assert.equal(cacheFileOf(A.hash, { dir }), path.join(dir, 'preflop', 'v1', A.hash.slice(0, 2), `${A.hash}.bin`));
  for (const bad of ['../allin3-v1', A.hash.toUpperCase(), A.hash.slice(1), `${A.hash}0`, '', null, 7]) {
    assert.throws(() => cacheFileOf(bad, { dir }), { code: 'PREFLOP_CACHE_HASH' }, String(bad));
    assert.equal(readCachedResult(bad, { dir, expect: EXPECT }), null, String(bad));
    assert.equal(writeCachedResult(bad, A.bytes, { dir }), false, String(bad));
  }
  assert.deepEqual(PREFLOP_CACHE, { version: 1, maxFiles: 24, maxContentBytes: 128 * 1024 ** 2 });
});

test('a result written is read back whole; another hash is a miss', () => {
  const dir = freshDir();
  assert.equal(writeCachedResult(A.hash, A.bytes, { dir }), true);
  const file = cacheFileOf(A.hash, { dir });
  assert.equal(fs.statSync(file).size, HEADER + A.bytes.length);
  const hit = readCachedResult(A.hash, { dir, expect: EXPECT });
  assert.deepEqual(hit, decodeResult(A.bytes));
  assert.equal(readCachedResult(B.hash, { dir, expect: EXPECT }), null);
  // nothing else is left in its folder (the temporary file was renamed)
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [`${A.hash}.bin`]);
});

// (#498 PR-B2b) A heads-up result in prize money: the cache keeps its utility and clipping figures, and only a reader that
// expects that utility has it.
test('an ICM result is read back whole, its utility and clipping figures with it, by a reader that expects its utility; a reader that expects chip EV or other prizes has a miss that removes it, and a chip result is a miss for an ICM reader', () => {
  const request = preflopLabRequest({ seats: 2, stacksBb: [15, 25], anteBbPercent: 0, payouts: [6000, 4000] });
  const utility = labUtilityOf(request.prizes);
  const { spec, tables } = labSpecOf(request, { pins: PINS });
  const icmModel = jointModel(2, { pair: pairSource(openAllin2(pairBytes, PINS.pair)) }, { pair: PINS.pair }, { icm: true });
  const solver = createPreflopSolver({ ...spec, maxIterations: 25 }, tables, icmModel);
  solver.step(25);
  const result = solver.result();
  const hash = result.hashes.spec;
  const bytes = encodeResult(result);
  assert.deepEqual(result.utility, utility);
  const expect = { ...EXPECT, utility };
  const dir = freshDir();
  assert.equal(writeCachedResult(hash, bytes, { dir }), true);
  const hit = readCachedResult(hash, { dir, expect });
  assert.deepEqual(hit, decodeResult(bytes));
  assert.deepEqual(hit.utility, utility);
  assert.deepEqual(hit.icmClip, result.icmClip);
  assert.deepEqual(hit.ev, result.ev);
  for (const [name, other] of [['chip EV', EXPECT], ['other prizes', { ...EXPECT, utility: labUtilityOf([7000, 3000]) }]]) {
    const mine = freshDir();
    assert.equal(writeCachedResult(hash, bytes, { dir: mine }), true, name);
    assert.equal(readCachedResult(hash, { dir: mine, expect: other }), null, name);
    assert.equal(fs.existsSync(cacheFileOf(hash, { dir: mine })), false, `${name}: the file that failed its check goes`);
  }
  const chip = freshDir();
  assert.equal(writeCachedResult(A.hash, A.bytes, { dir: chip }), true);
  assert.equal(readCachedResult(A.hash, { dir: chip, expect: { ...EXPECT, utility } }), null, 'a chip result for an ICM reader');
  // (implementation review r1) the right hash, model and utility, clipping figures that do not hold together (a clipped mass and a
  // correction with no flop mass): a miss that removes the file
  const odd = decodeResult(bytes);
  Object.assign(odd.icmClip, { flopMass: 0, clippedMass: 0.125, clippedShare: null, correction: 0.05 });
  const oddDir = freshDir();
  assert.equal(writeCachedResult(hash, encodeResult(odd), { dir: oddDir }), true);
  assert.equal(readCachedResult(hash, { dir: oddDir, expect }), null, 'clipping figures that do not hold together');
  assert.equal(fs.existsSync(cacheFileOf(hash, { dir: oddDir })), false, 'clipping figures that do not hold together: the file goes');
  assert.notEqual(readCachedResult(hash, { dir, expect }), null, 'the control: still a hit');
});

test('a file of this format that fails a check is removed and is a miss: each check on its own', () => {
  const cases = {
    'truncated': (() => { const good = envelopeOf(A.hash, A.bytes); return good.subarray(0, good.length - 8); })(),
    'trailing bytes': Buffer.concat([envelopeOf(A.hash, A.bytes), Buffer.alloc(8)]),
    'another hash in the header': envelopeOf(B.hash, A.bytes),
    'content not its checksum': (() => { const bytes = envelopeOf(A.hash, A.bytes); bytes[bytes.length - 1] ^= 1; return bytes; })(),
    'content that does not decode': envelopeOf(A.hash, Buffer.from('not a result at all')),
    'the result of another spec': envelopeOf(A.hash, B.bytes),
    'a result whose header names another spec': envelopeOf(A.hash, reencoded((r) => { r.hashes.spec = B.hash; })),
    'a result of a synthetic model': envelopeOf(A.hash, reencoded((r) => { r.hashes.model = { ...r.hashes.model, kind: 'content' }; })),
    'blocks shorter than its nodes': envelopeOf(A.hash, reencoded((r) => { r.nodes = [...r.nodes, { seat: 0, history: 'x', actions: ['f', 'c'] }]; })),
    'a strategy shorter than its actions': envelopeOf(A.hash, reencoded((r) => { r.nodes = r.nodes.map((node, i) => (i === 0 ? { ...node, actions: [...node.actions, 'z'] } : node)); })),
    'a missing block': envelopeOf(A.hash, reencoded((r) => { r.cfMass = new Float64Array(0); })),
    'a value that is not finite': envelopeOf(A.hash, reencoded((r) => { r.classValue[7] = Number.NaN; })),
    'a model of another pair table': envelopeOf(A.hash, reencoded((r) => { r.hashes.model = { ...r.hashes.model, pair: 'f'.repeat(64) }; })),
    'gains of another table size': envelopeOf(A.hash, reencoded((r) => { r.gains = [...r.gains, 0]; })),
    'a small file whose header names large blocks': envelopeOf(A.hash, largeBlocks(A.bytes)),
  };
  for (const [name, bytes] of Object.entries(cases)) {
    const dir = freshDir();
    const file = place(dir, A.hash, bytes);
    assert.equal(readCachedResult(A.hash, { dir, expect: EXPECT }), null, name);
    assert.equal(fs.existsSync(file), false, `${name}: removed`);
  }
  // the control: the same envelope around the right content is a hit; a reader that expects another model, or another
  // table size, misses it (and removes it)
  const dir = freshDir();
  place(dir, A.hash, envelopeOf(A.hash, A.bytes));
  assert.notEqual(readCachedResult(A.hash, { dir, expect: EXPECT }), null);
  assert.equal(readCachedResult(A.hash, { dir, expect: { ...EXPECT, seats: 3 } }), null);
  place(dir, A.hash, envelopeOf(A.hash, A.bytes));
  assert.equal(readCachedResult(A.hash, { dir }), null, 'nothing expected: nothing is a hit');
});

/** A stat as the file system gave it, of another size. */
const sized = (stat, size) => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { size });

test('a file of another format or version, one too large to be one, a directory, and a read that fails are misses that remove nothing', () => {
  for (const [name, bytes] of Object.entries({
    'another magic': envelopeOf(A.hash, A.bytes, { magic: 'PF5X' }),
    'another version': envelopeOf(A.hash, A.bytes, { version: 2 }),
    'shorter than a header': Buffer.from('PF5C'),
  })) {
    const dir = freshDir();
    const file = place(dir, A.hash, bytes);
    assert.equal(readCachedResult(A.hash, { dir, expect: EXPECT }), null, name);
    assert.equal(fs.existsSync(file), true, `${name}: kept`);
  }
  // too large: not read at all
  const dir = freshDir();
  const file = place(dir, A.hash, envelopeOf(A.hash, A.bytes));
  let opened = 0;
  const big = { ...fs, lstatSync: (p) => sized(fs.lstatSync(p), HEADER + PREFLOP_CACHE.maxContentBytes + 1), openSync: (...args) => { opened += 1; return fs.openSync(...args); } };
  assert.equal(readCachedResult(A.hash, { dir, fsApi: big, expect: EXPECT }), null);
  assert.equal(opened, 0);
  assert.equal(fs.existsSync(file), true);
  // a read that fails
  const failing = { ...fs, readSync: () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); } };
  assert.equal(readCachedResult(A.hash, { dir, fsApi: failing, expect: EXPECT }), null);
  assert.equal(fs.existsSync(file), true);
  // the control of both: the same file through the same reader, nothing changed, is a hit
  assert.notEqual(readCachedResult(A.hash, { dir, fsApi: { ...fs }, expect: EXPECT }), null);
  // a directory where the file would be
  const other = freshDir();
  fs.mkdirSync(cacheFileOf(A.hash, { dir: other }), { recursive: true });
  assert.equal(readCachedResult(A.hash, { dir: other, expect: EXPECT }), null);
  assert.equal(fs.statSync(cacheFileOf(A.hash, { dir: other })).isDirectory(), true);
});

test('a file that changes once it was looked at is read by its open descriptor and no further: grown past the limit, grown, or shrunk, it is a miss that removes nothing', () => {
  const content = envelopeOf(A.hash, A.bytes);
  const most = HEADER + PREFLOP_CACHE.maxContentBytes;
  // (`said` is the size the open descriptor says: what the file is by the time it is opened)
  for (const [name, said] of [['grown past the limit', most + 1], ['grown after the descriptor was read', content.length - 10], ['shrunk after the descriptor was read', content.length + 5]]) {
    const dir = freshDir();
    const file = place(dir, A.hash, content);
    let asked = 0;
    let reads = 0;
    const changed = {
      ...fs,
      fstatSync: (fd) => sized(fs.fstatSync(fd), said),
      readSync: (fd, buffer, offset, length, position) => { reads += 1; asked = Math.max(asked, offset + length); return fs.readSync(fd, buffer, offset, length, position); },
    };
    assert.equal(readCachedResult(A.hash, { dir, fsApi: changed, expect: EXPECT }), null, name);
    if (said > most) assert.equal(reads, 0, `${name}: not read`);
    else assert.ok(asked <= said + 1, `${name}: read no further than a byte past what the descriptor said (${asked})`);
    assert.deepEqual(fs.readFileSync(file), content, `${name}: kept`);
  }
});

test('a file that fails a check is removed only while it is the one that was read: a result another service put at the address meanwhile stays, and is a hit', () => {
  const dir = freshDir();
  const file = place(dir, A.hash, envelopeOf(A.hash, B.bytes));   // (the result of another spec: it fails a check)
  let wrote = null;
  const racing = {
    ...fs,
    closeSync: (fd) => {
      fs.closeSync(fd);
      // once the damaged file was read and its descriptor closed, another study service commits the same spec: its rename
      // takes the address. (On Windows a file that is open cannot be renamed over: the window is after the close.)
      if (wrote === null) wrote = writeCachedResult(A.hash, A.bytes, { dir });
    },
  };
  assert.equal(readCachedResult(A.hash, { dir, fsApi: racing, expect: EXPECT }), null, 'what was read failed its check');
  assert.equal(wrote, true, 'the other service wrote');
  assert.notEqual(readCachedResult(A.hash, { dir, expect: EXPECT }), null, 'the result put there meanwhile stays: a hit');
  // the control: the same damaged file, nothing put there meanwhile, is removed
  place(dir, A.hash, envelopeOf(A.hash, B.bytes));
  assert.equal(readCachedResult(A.hash, { dir, expect: EXPECT }), null);
  assert.equal(fs.existsSync(file), false);
});

test('which file was read and which is there before a removal are told by the same record, an open descriptor\'s, with the exact inode: a file put there meanwhile stays where inodes as numbers are alike, the file read goes where a path\'s record gives another device, and a file with its inode on another device stays', () => {
  // (as numbers, inodes past 2 ** 53 — Windows file ids — may be alike for different files)
  const alike = (stat) => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: 2 ** 60 });
  const dir = freshDir();
  place(dir, A.hash, envelopeOf(A.hash, B.bytes));
  let wrote = null;
  const rounding = {
    ...fs,
    lstatSync: (p, options) => (options?.bigint ? fs.lstatSync(p, options) : alike(fs.lstatSync(p))),
    fstatSync: (fd, options) => (options?.bigint ? fs.fstatSync(fd, options) : alike(fs.fstatSync(fd))),
    closeSync: (fd) => { fs.closeSync(fd); if (wrote === null) wrote = writeCachedResult(A.hash, A.bytes, { dir }); },
  };
  assert.equal(readCachedResult(A.hash, { dir, fsApi: rounding, expect: EXPECT }), null);
  assert.equal(wrote, true);
  assert.notEqual(readCachedResult(A.hash, { dir, expect: EXPECT }), null, 'the file put there meanwhile stays: a hit');
  // a path's record that gives another device than a descriptor's (as on Windows it may): the file read still goes
  const other = freshDir();
  const file = place(other, A.hash, envelopeOf(A.hash, B.bytes));
  const pathDevice = {
    ...fs,
    lstatSync: (p, options) => {
      const stat = fs.lstatSync(p, options);
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: typeof stat.dev === 'bigint' ? stat.dev + 1n : stat.dev + 1 });
    },
  };
  assert.equal(readCachedResult(A.hash, { dir: other, fsApi: pathDevice, expect: EXPECT }), null);
  assert.equal(fs.existsSync(file), false, 'the file read is removed');
  // the same inode on another device by the time of the removal (the folder mounted anew meanwhile): not the file read
  const third = freshDir();
  const kept = place(third, A.hash, envelopeOf(A.hash, B.bytes));
  let looks = 0;
  const otherDevice = {
    ...fs,
    fstatSync: (fd, options) => {
      const stat = fs.fstatSync(fd, options);
      looks += 1;
      if (looks !== 2) return stat;
      return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { dev: typeof stat.dev === 'bigint' ? stat.dev + 1n : stat.dev + 1 });
    },
  };
  assert.equal(readCachedResult(A.hash, { dir: third, fsApi: otherDevice, expect: EXPECT }), null);
  assert.equal(looks, 2, 'looked at by its descriptor twice: the read, the removal');
  assert.equal(fs.existsSync(kept), true, 'a file on another device stays');
});

test('a FIFO put at the address before the read opens it, or before a removal, or there before a write, is opened without waiting for a writer: a miss or no write, at once, and it stays', { skip: process.platform === 'win32' && 'no FIFO on Windows' }, () => {
  // Each case swaps the file at the address for a FIFO at that moment. In a child with a time limit: an open that waits
  // for a writer would wait for ever.
  const before = freshDir();
  place(before, A.hash, envelopeOf(A.hash, A.bytes));
  const removal = freshDir();
  const damaged = envelopeOf(A.hash, A.bytes);
  damaged[damaged.length - 1] ^= 1;   // (its content no longer has its SHA-256: the read removes it)
  place(removal, A.hash, damaged);
  const child = `
    import fs from 'node:fs';
    import { execFileSync } from 'node:child_process';
    const { url, before, removal, write, hash } = JSON.parse(process.env.PREFLOP_FIFO_CASE);
    const { readCachedResult, writeCachedResult, cacheFileOf } = await import(url);
    const swap = (file) => { fs.unlinkSync(file); execFileSync('mkfifo', [file]); };
    // Before a removal, the file read is kept under another name: removed, its inode could be given to the FIFO at once (as
    // Linux's file systems do), which would then be taken for it (tools/preflop-cache.js, removeIfSame).
    const swapKeeping = (file) => { fs.renameSync(file, file + '.read'); execFileSync('mkfifo', [file]); };
    const out = {};
    {
      const file = cacheFileOf(hash, { dir: before });
      let done = false;
      const fsApi = { ...fs, lstatSync: (p, options) => { const stat = fs.lstatSync(p, options); if (!done && p === file) { done = true; swap(file); } return stat; } };
      out.before = readCachedResult(hash, { dir: before, fsApi, expect: {} });
      out.beforeSwapped = done;
      out.beforeStays = fs.lstatSync(file).isFIFO();
    }
    {
      const file = cacheFileOf(hash, { dir: removal });
      let done = false;
      const fsApi = { ...fs, closeSync: (fd) => { fs.closeSync(fd); if (!done) { done = true; swapKeeping(file); } } };
      out.removal = readCachedResult(hash, { dir: removal, fsApi, expect: {} });
      out.removalSwapped = done;
      out.removalStays = fs.lstatSync(file).isFIFO();
    }
    {
      // a FIFO at the address of a write: not of this format, it is not replaced, at once
      const file = cacheFileOf(hash, { dir: write });
      fs.mkdirSync(file.slice(0, file.lastIndexOf('/')), { recursive: true });
      execFileSync('mkfifo', [file]);
      out.write = writeCachedResult(hash, new Uint8Array([1, 2, 3]), { dir: write });
      out.writeStays = fs.lstatSync(file).isFIFO();
    }
    process.stdout.write(JSON.stringify(out));
  `;
  const url = new URL('../tools/preflop-cache.js', import.meta.url).href;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', child], {
    encoding: 'utf8', timeout: 20_000, env: { ...process.env, PREFLOP_FIFO_CASE: JSON.stringify({ url, before, removal, write: freshDir(), hash: A.hash }) },
  });
  assert.equal(run.signal, null, `the child was not stopped for its time: it waited (${run.stderr})`);
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), { before: null, beforeSwapped: true, beforeStays: true, removal: null, removalSwapped: true, removalStays: true, write: false, writeStays: true });
});

test('a file of another format or version at the address is not replaced by a write, nor counted or removed by the pruning', () => {
  const dir = freshDir();
  const foreign = envelopeOf(A.hash, A.bytes, { version: 2 });
  const file = place(dir, A.hash, foreign);
  // the miss, the solve again, the write: the file stays as it was
  assert.equal(readCachedResult(A.hash, { dir, expect: EXPECT }), null);
  assert.equal(writeCachedResult(A.hash, A.bytes, { dir }), false);
  assert.deepEqual(fs.readFileSync(file), foreign);
  // past 24 files of this format: the foreign one, the oldest of all, is neither removed nor counted; nor is a temporary
  // file of another service
  fs.utimesSync(file, 1, 1);
  const temporary = path.join(path.dirname(file), `${A.hash}.0011223344556677.tmp`);
  fs.writeFileSync(temporary, 'x');
  fs.utimesSync(temporary, 1, 1);
  const hashes = Array.from({ length: PREFLOP_CACHE.maxFiles + 1 }, (_, i) => crypto.createHash('sha256').update(`f${i}`).digest('hex'));
  const t0 = Date.now() / 1000 - 10_000;
  hashes.slice(0, -1).forEach((hash, i) => fs.utimesSync(place(dir, hash, envelopeOf(hash, Buffer.from('x'))), t0 + i, t0 + i));
  assert.equal(writeCachedResult(hashes.at(-1), B.bytes, { dir }), true);
  assert.deepEqual(hashes.filter((hash) => fs.existsSync(cacheFileOf(hash, { dir }))), hashes.slice(1));
  assert.deepEqual(fs.readFileSync(file), foreign);
  assert.equal(fs.existsSync(temporary), true);
  // the control: a file of this format at the address is replaced
  const mine = freshDir();
  place(mine, A.hash, envelopeOf(A.hash, B.bytes));
  assert.equal(writeCachedResult(A.hash, A.bytes, { dir: mine }), true);
  assert.deepEqual(readCachedResult(A.hash, { dir: mine, expect: EXPECT }), decodeResult(A.bytes));
});

test('a write that fails throws nothing, leaves no temporary file and no result', () => {
  for (const step of ['openSync', 'writeSync', 'renameSync']) {
    const dir = freshDir();
    const injected = () => { throw Object.assign(new Error(`injected ${step}`), { code: 'EIO' }); };
    // (the open of the temporary file only: the look at what is at the address opens too)
    const failing = { ...fs, [step]: step === 'openSync' ? (file, flags, ...rest) => (flags === 'wx' ? injected() : fs.openSync(file, flags, ...rest)) : injected };
    assert.equal(writeCachedResult(A.hash, A.bytes, { dir, fsApi: failing }), false, step);
    const folder = path.dirname(cacheFileOf(A.hash, { dir }));
    assert.deepEqual(fs.existsSync(folder) ? fs.readdirSync(folder) : [], [], step);
  }
});

test('past 24 files the ones written longest ago go, whatever folder of the cache they are in', () => {
  const dir = freshDir();
  const hashes = [];
  for (let i = 0; hashes.length < PREFLOP_CACHE.maxFiles + 2; i += 1) {
    const hash = crypto.createHash('sha256').update(`h${i}`).digest('hex');
    hashes.push(hash);
  }
  const t0 = Date.now() / 1000 - 10_000;
  hashes.forEach((hash, i) => {
    const file = place(dir, hash, envelopeOf(hash, Buffer.from('x')));
    fs.utimesSync(file, t0 + i, t0 + i);
  });
  // the write of one more makes the count 27: the three oldest go
  assert.equal(writeCachedResult(A.hash, A.bytes, { dir }), true);
  const left = hashes.filter((hash) => fs.existsSync(cacheFileOf(hash, { dir })));
  assert.deepEqual(left, hashes.slice(3));
  assert.equal(fs.existsSync(cacheFileOf(A.hash, { dir })), true);
  assert.ok(new Set(hashes.map((hash) => hash.slice(0, 2))).size > 1, 'the files are in more than one folder');
});

test('the pruning removes only the file it looked at: a result another service put at the address of the oldest meanwhile stays', () => {
  const dir = freshDir();
  const hashes = Array.from({ length: PREFLOP_CACHE.maxFiles }, (_, i) => crypto.createHash('sha256').update(`p${i}`).digest('hex'));
  const t0 = Date.now() / 1000 - 10_000;
  hashes.forEach((hash, i) => fs.utimesSync(place(dir, hash, envelopeOf(hash, Buffer.from('x'))), t0 + i, t0 + i));
  const oldest = cacheFileOf(hashes[0], { dir });
  const newer = envelopeOf(hashes[0], Buffer.from('newer'));
  let looks = 0;
  const racing = {
    ...fs,
    openSync: (file, flags, ...rest) => {
      // the second look at the oldest is the one before its removal: by then another service has renamed its result there
      if (file === oldest && (looks += 1) === 2) {
        fs.writeFileSync(`${oldest}.other.tmp`, newer);
        fs.renameSync(`${oldest}.other.tmp`, oldest);
      }
      return fs.openSync(file, flags, ...rest);
    },
  };
  // the write of one more makes the count 25: the oldest was to go
  assert.equal(writeCachedResult(A.hash, A.bytes, { dir, fsApi: racing }), true);
  assert.equal(looks, 2, 'looked at by the scan, then before the removal');
  assert.deepEqual(fs.readFileSync(oldest), newer, 'the result put there meanwhile stays');
  // the control: the same write with nothing put there meanwhile removes the oldest
  const control = freshDir();
  hashes.forEach((hash, i) => fs.utimesSync(place(control, hash, envelopeOf(hash, Buffer.from('x'))), t0 + i, t0 + i));
  assert.equal(writeCachedResult(A.hash, A.bytes, { dir: control }), true);
  assert.equal(fs.existsSync(cacheFileOf(hashes[0], { dir: control })), false);
});
