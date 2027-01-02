// The files of the precomputed library (#577): one a hash in a folder of the user's cache, read back only when everything about it
// holds, replaced when it does not, removed when the folder is full, and nothing outside the folder ever read, written or removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { LIBRARY_STORE, createLibraryStore, fileBytes, libraryDir } from '../tools/library-store.js';
import { solverCacheDir } from '../tools/solver-cache-dir.js';
import { LIBRARY_LIMITS, encodeItem } from '../training/solver/library/item.js';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { madeUpItem, presetItem } from './helpers/library-item.mjs';

const WINDOWS = process.platform === 'win32';
const root = createOwnedTempDir('library-store');
let made = 0;
/** A library folder of its own, and beside it one that is no part of it. */
const fresh = () => { made += 1; const base = path.join(root, `s${made}`); fs.mkdirSync(path.join(base, 'outside'), { recursive: true }); return { dir: path.join(base, 'library'), outside: path.join(base, 'outside') }; };

const A = presetItem();
const B = presetItem({ board: ['Tc', '8d', '3c'] });
const C = presetItem({ board: ['Ac', 'Qd', 'Tc'] });
const content = madeUpItem(A);
const other = madeUpItem(A, { seed: 5 });
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest();
/** A file around `text`, its envelope consistent with it: only the checks inside can refuse it. */
const envelope = (hash, text, { magic = 'P8L1', length = text.length } = {}) => {
  const size = Buffer.alloc(4); size.writeUInt32LE(length);
  return Buffer.concat([Buffer.from(magic, 'latin1'), Buffer.from(hash, 'hex'), sha(text), size, Buffer.from(text)]);
};
const GOOD = envelope(A.hash, encodeItem(content));
const fileOf = (dir, hash) => path.join(dir, 'v1', 'items', hash.slice(0, 2), `${hash}.bin`);
const place = (dir, hash, bytes) => { const file = fileOf(dir, hash); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes); return file; };
/** Every name below a folder with what it is and holds: equal before and after means nothing was touched. */
const picture = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true, withFileTypes: true }).map((entry) => {
  const file = path.join(entry.parentPath ?? entry.path, entry.name);
  const stat = fs.lstatSync(file);
  return [path.relative(dir, file), entry.isDirectory() ? 'folder' : stat.isSymbolicLink() ? `link ${fs.readlinkSync(file)}` : stat.isFile() ? `${stat.mtimeMs} ${sha(fs.readFileSync(file)).toString('hex')}` : 'other'];
}).sort(([a], [b]) => (a < b ? -1 : 1)) : null);

test('an item is written under its address and read back; the same content is the same bytes', () => {
  const { dir } = fresh();
  const store = createLibraryStore({ dir });
  assert.equal(store.read(A.hash), null);
  assert.equal(fs.existsSync(dir), false, 'a read makes no folder');
  assert.equal(store.write(A.hash, content), true);
  assert.deepEqual(store.read(A.hash), content);
  assert.deepEqual(fs.readFileSync(fileOf(dir, A.hash)), GOOD);
  assert.deepEqual(picture(dir).filter(([, what]) => what !== 'folder').map(([name]) => name), [path.join('v1', 'items', A.hash.slice(0, 2), `${A.hash}.bin`)], 'and nothing else is left');
  assert.equal(fileBytes(content), GOOD.length);
  assert.equal(store.read(B.hash), null);
});

test('the first item on a computer where the solver has kept nothing yet makes every folder', () => {
  const dir = path.join(fresh().dir, 'cache', 'solver', 'library');
  assert.equal(createLibraryStore({ dir }).write(A.hash, content), true);
  assert.deepEqual(fs.readFileSync(fileOf(dir, A.hash)), GOOD);
});

test('the folder is one for each platform, whatever the environment says', () => {
  const saved = { ...process.env };
  const said = [];
  const home = path.resolve(root, 'home');
  const everywhere = () => ['darwin', 'win32', 'linux'].map((platform) => path.relative(home, libraryDir({ platform, home })).split(path.sep).join('/'));
  try {
    for (const env of [{}, { XDG_CACHE_HOME: path.join(root, 'x'), LOCALAPPDATA: path.join(root, 'l'), HOME: path.join(root, 'h'), USERPROFILE: path.join(root, 'u') }]) {
      for (const key of ['XDG_CACHE_HOME', 'LOCALAPPDATA', 'HOME', 'USERPROFILE']) delete process.env[key];
      Object.assign(process.env, env);
      said.push(libraryDir());
      assert.deepEqual(everywhere(), ['Library/Caches/ai-holdem/solver/library', 'AppData/Local/ai-holdem/solver/library', '.cache/ai-holdem/solver/library']);
    }
  } finally { for (const key of ['XDG_CACHE_HOME', 'LOCALAPPDATA', 'HOME', 'USERPROFILE']) { delete process.env[key]; if (key in saved) process.env[key] = saved[key]; } }
  assert.equal(said[0], said[1]);
  assert.equal(said[0], path.join(solverCacheDir({ env: {}, home: os.userInfo().homedir }), 'library'));
  // An account whose home is no whole path has none: it would be where the service, or the command line, happens to run.
  for (const nowhere of ['', '.', 'home']) assert.throws(() => libraryDir({ home: nowhere }), /home folder/, JSON.stringify(nowhere));
});

test('a file that is damaged in any way is no item, is left as it is, and is whole again once the item is written', () => {
  const { dir } = fresh();
  const store = createLibraryStore({ dir });
  const text = encodeItem(content);
  const nested = Buffer.from('['.repeat(400_000) + ']'.repeat(400_000));
  const json = (change) => { const copy = structuredClone(content); change(copy); return encodeItem(copy); };
  assert.deepEqual(envelope(A.hash, json(() => {})), GOOD, 'without a change it is the item');
  const cases = {
    empty: Buffer.alloc(0), 'the magic alone': GOOD.subarray(0, 4), 'cut in the envelope': GOOD.subarray(0, 71), 'the envelope alone': GOOD.subarray(0, 72), 'cut short': GOOD.subarray(0, GOOD.length - 1), 'one byte more': Buffer.concat([GOOD, Buffer.from(' ')]),
    'another magic': envelope(A.hash, text, { magic: 'P8L2' }), 'another address': envelope(B.hash, text), 'a length that is not so': envelope(A.hash, text, { length: text.length + 1 }), 'a length of nothing': envelope(A.hash, text, { length: 0 }), 'the largest length': envelope(A.hash, text, { length: 0xffffffff }),
    'too large': Buffer.concat([GOOD, Buffer.alloc(LIBRARY_LIMITS.contentBytes)]), 'another item of the library': envelope(A.hash, encodeItem(madeUpItem(B))), nested: envelope(A.hash, nested), 'no JSON': envelope(A.hash, Buffer.from('{')),
    'a solve that had not ended': envelope(A.hash, json((c) => { c.end = { gapShare: 3001, iterations: 40 }; })),
    'decisions that do not follow from each other': envelope(A.hash, json((c) => { c.nodes[1][0] += 100; c.nodes[3][0] -= 100; })),
  };
  let reads = 0;
  let open = 0;
  let opened = 0;
  const watched = createLibraryStore({ dir, fsApi: { ...fs, readSync: (...args) => { reads += 1; return fs.readSync(...args); }, openSync: (...args) => { const fd = fs.openSync(...args); open += 1; opened += 1; return fd; }, closeSync: (fd) => { open -= 1; fs.closeSync(fd); } } });
  for (const [name, bytes] of Object.entries(cases)) {
    place(dir, A.hash, bytes);
    const before = picture(dir);
    reads = 0;
    opened = 0;
    assert.equal(watched.read(A.hash), null, name);
    assert.equal(open, 0, `${name}: closed again`);
    if (name === 'too large') assert.deepEqual([opened, reads], [0, 0], 'its size alone refuses it');
    assert.equal(store.read(A.hash), null, name);
    assert.deepEqual(picture(dir), before, `${name}: a read removes and changes nothing`);
    assert.equal(store.write(A.hash, content), true, name);
    assert.deepEqual(fs.readFileSync(fileOf(dir, A.hash)), GOOD, name);
  }
});

test('one bit changed anywhere in a file is noticed', () => {
  // (Read through one descriptor's worth of a file system in memory: tens of thousands of files need not be written.)
  const { dir } = fresh();
  const file = place(dir, A.hash, GOOD);
  let bytes = GOOD;
  const fsApi = { ...fs, readSync: (fd, into, offset, length, position) => bytes.copy(into, offset, position, position + length) };
  const store = createLibraryStore({ dir, fsApi });
  assert.notEqual(store.read(A.hash), null, 'the file itself');
  for (let at = 0; at < GOOD.length; at += 1) for (const bit of at < 80 ? [0, 1, 2, 3, 4, 5, 6, 7] : [at % 8]) {
    bytes = Buffer.from(GOOD);
    bytes[at] ^= 1 << bit;
    assert.equal(store.read(A.hash), null, `byte ${at} bit ${bit}`);
  }
  assert.deepEqual(fs.readFileSync(file), GOOD);
});

test('bytes made up to do harm inside a true envelope: no item or one of the right shape, soon, and nothing outside is touched', () => {
  const { dir, outside } = fresh();
  fs.writeFileSync(path.join(outside, 'own.txt'), 'own');
  const before = picture(outside);
  const store = createLibraryStore({ dir });
  const text = encodeItem(content).toString === undefined ? '' : Buffer.from(encodeItem(content)).toString();
  const many = `[${'0,'.repeat(LIBRARY_LIMITS.contentBytes / 2 - 2)}0]`;
  const bad = ['['.repeat(LIBRARY_LIMITS.contentBytes / 2) + ']'.repeat(LIBRARY_LIMITS.contentBytes / 2), many, '1e999', text.replace(/"nodes":\[\[\d+/, '"nodes":[[1e999'), '{"__proto__":{"end":1,"nodes":[],"spec":1}}', text.replace('"raise":[]', '"raise":[0.3,0.6,0.9]'),
    text.replace('"stack":2.5', '"stack":1000'), text.replace(/"nodes":\[\[\d+,\[\d+/, '"nodes":[[1000000,[10001')];
  const started = performance.now();
  for (const made of bad) { assert.notEqual(made, text); place(dir, A.hash, envelope(A.hash, Buffer.from(made))); assert.equal(store.read(A.hash), null, made.slice(0, 60)); }
  // Values at the ends of their range, and none at all: an item like any other.
  for (const value of [1_000_000_000, null]) {
    const ends = structuredClone(content);
    for (const [, , classes] of ends.nodes) for (const row of classes) { row[2] = value; row[4] = row[4].map(() => value); }
    place(dir, A.hash, envelope(A.hash, encodeItem(ends)));
    assert.deepEqual(store.read(A.hash), ends);
  }
  assert.ok(performance.now() - started < 10_000);
  assert.deepEqual(picture(outside), before);
});

test('a read writes nothing: a file with a second name elsewhere is read, and both keep their time', () => {
  const { dir, outside } = fresh();
  const file = place(dir, A.hash, GOOD);
  fs.utimesSync(file, 1000, 1000);
  fs.linkSync(file, path.join(outside, 'backup.bin'));
  const before = [picture(dir), picture(outside)];
  // (All it is given of the file system are the calls that look and read.)
  const { lstatSync, openSync, fstatSync, readSync, closeSync } = fs;
  assert.deepEqual(createLibraryStore({ dir, fsApi: { lstatSync, openSync, fstatSync, readSync, closeSync } }).read(A.hash), content);
  assert.deepEqual([picture(dir), picture(outside)], before);
});

test('what stands at the address but is no plain file is no item, and what it leads to is not touched', { skip: WINDOWS && 'no FIFO and no link without a right on Windows' }, () => {
  const { dir, outside } = fresh();
  const store = createLibraryStore({ dir });
  const real = path.join(outside, 'real.bin');
  fs.writeFileSync(real, GOOD);
  fs.utimesSync(real, 1000, 1000);
  const before = picture(outside);
  const file = fileOf(dir, A.hash);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // A link to a whole item elsewhere.
  fs.symlinkSync(real, file);
  assert.equal(store.read(A.hash), null);
  assert.equal(store.write(A.hash, content), true, 'the link itself is replaced');
  assert.equal(fs.lstatSync(file).isFile(), true);
  assert.deepEqual(picture(outside), before);
  // A second name of a damaged file elsewhere: the name is given another file, and that one stays as it is.
  fs.unlinkSync(file);
  const damaged = path.join(outside, 'damaged.bin');
  fs.writeFileSync(damaged, GOOD.subarray(0, 200));
  fs.linkSync(damaged, file);
  assert.equal(store.read(A.hash), null);
  assert.equal(store.write(A.hash, content), true);
  assert.deepEqual([fs.readFileSync(damaged), fs.readFileSync(file)], [GOOD.subarray(0, 200), GOOD]);
  // A FIFO: opening one waits for a writer.
  fs.unlinkSync(file);
  assert.equal(spawnSync('mkfifo', [file], childSpawnOptions()).status, 0);
  assert.equal(store.read(A.hash), null);
  assert.equal(store.write(A.hash, content), true);
  assert.deepEqual(store.read(A.hash), content);
  // A folder: nothing can be put in its place.
  fs.unlinkSync(file);
  fs.mkdirSync(file);
  assert.equal(store.read(A.hash), null);
  assert.equal(store.write(A.hash, content), false);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)], 'and the temporary file is gone');
});

test('a file that became a link between the look and the open is no item, whatever numbers the two files have', () => {
  const { dir, outside } = fresh();
  const file = place(dir, A.hash, GOOD);
  const real = path.join(outside, 'real.bin');
  fs.writeFileSync(real, GOOD);
  const did = [];
  // Opening gives the other file, as it does where a link cannot be refused, with the first one's inode (another volume may have
  // the same number); the path is a link from the moment it is opened.
  const inode = fs.lstatSync(file, { bigint: true }).ino;
  const as = (stat, change) => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, change);
  const fsApi = { ...fs,
    lstatSync: (at, options) => { const stat = fs.lstatSync(at, options); if (at !== file) return stat; const link = did.includes('open'); did.push('look'); return link ? Object.assign(as(stat), { isFile: () => false, isSymbolicLink: () => true }) : stat; },
    openSync: (at, ...rest) => { did.push('open'); return fs.openSync(at === file ? real : at, ...rest); },
    fstatSync: (fd, options) => as(fs.fstatSync(fd, options), { ino: inode }),
    readSync: (...args) => { did.push('read'); return fs.readSync(...args); } };
  assert.equal(createLibraryStore({ dir, fsApi }).read(A.hash), null);
  assert.deepEqual(did, ['look', 'open', 'look'], 'nothing of it was read');
});

test('a file whose path and whose descriptor give another device is an item (Windows may say so); another inode is not', () => {
  const { dir } = fresh();
  place(dir, A.hash, GOOD);
  const as = (stat, change) => Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, change);
  const store = (change) => createLibraryStore({ dir, fsApi: { ...fs, fstatSync: (fd, options) => { const stat = fs.fstatSync(fd, options); return as(stat, change(stat)); } } });
  assert.deepEqual(store((stat) => ({ dev: stat.dev + 1n })).read(A.hash), content);
  assert.equal(store((stat) => ({ ino: stat.ino + 1n })).read(A.hash), null);
  // Replaced before it was opened, or after: whichever of the three has the larger number.
  for (const [before, opened, after] of [[7n, 8n, 8n], [8n, 7n, 7n], [8n, 8n, 7n], [7n, 7n, 8n], [7n, 8n, 7n], [8n, 7n, 8n], [7n, 7n, 7n]]) {
    const inodes = [before, after];
    const fsApi = { ...fs, lstatSync: (at, options) => { const stat = fs.lstatSync(at, options); return at === fileOf(dir, A.hash) ? as(stat, { ino: inodes.shift() }) : stat; }, fstatSync: (fd, options) => as(fs.fstatSync(fd, options), { ino: opened }) };
    assert.deepEqual(createLibraryStore({ dir, fsApi }).read(A.hash), before === opened && opened === after ? content : null, `${before} ${opened} ${after}`);
    assert.equal(inodes.length, 0);
  }
});

test('a file is opened so that neither a link is followed nor a FIFO waited for, where the system can', () => {
  const { dir } = fresh();
  place(dir, A.hash, GOOD);
  const flags = [];
  assert.notEqual(createLibraryStore({ dir, fsApi: { ...fs, openSync: (at, how, ...rest) => { flags.push(how); return fs.openSync(at, how, ...rest); } } }).read(A.hash), null);
  const { O_NOFOLLOW = 0, O_NONBLOCK = 0, O_RDONLY } = fs.constants;
  assert.deepEqual(flags, [O_RDONLY | O_NOFOLLOW | O_NONBLOCK]);
});

test('a file that grows while it is read is no item; one that cannot be closed is', () => {
  const { dir } = fresh();
  const file = place(dir, A.hash, GOOD);
  let grown = false;
  assert.equal(createLibraryStore({ dir, fsApi: { ...fs, readSync: (...args) => { if (!grown) { grown = true; fs.appendFileSync(file, ' '); } return fs.readSync(...args); } } }).read(A.hash), null);
  fs.writeFileSync(file, GOOD);
  assert.deepEqual(createLibraryStore({ dir, fsApi: { ...fs, closeSync: (fd) => { fs.closeSync(fd); throw Object.assign(new Error('EIO'), { code: 'EIO' }); } } }).read(A.hash), content);
});

test('a file that is too large by the time it is open is not read, whatever its path said before and after', (t) => {
  const { dir } = fresh();
  place(dir, A.hash, GOOD);
  const reads = [];
  const store = (size) => createLibraryStore({ dir, fsApi: { ...fs, fstatSync: (...args) => Object.assign(fs.fstatSync(...args), size === null ? {} : { size }), readSync: (...args) => { reads.push(args[3]); return fs.readSync(...args); } } });
  const alloc = t.mock.method(Buffer, 'alloc');
  assert.equal(store(2n ** 21n).read(A.hash), null);
  assert.deepEqual([reads, alloc.mock.calls.filter(({ arguments: [size] }) => size >= 2 ** 21).length], [[], 0], 'nor is memory taken for it');
  alloc.mock.restore();
  assert.deepEqual(store(null).read(A.hash), content);
  assert.ok(reads.length > 0);
});

test('a folder of the library that is a link is neither read, written nor cleared', () => {
  for (const depth of [0, 1, 2, 3]) {
    const { dir, outside } = fresh();
    const levels = [dir, path.join(dir, 'v1'), path.join(dir, 'v1', 'items'), path.join(dir, 'v1', 'items', A.hash.slice(0, 2))];
    // The rest of the way, whole, in the folder outside.
    const rest = path.relative(levels[depth], fileOf(dir, A.hash));
    fs.mkdirSync(path.dirname(path.join(outside, rest)), { recursive: true });
    fs.writeFileSync(path.join(outside, rest), GOOD);
    fs.utimesSync(path.join(outside, rest), 1000, 1000);
    fs.mkdirSync(path.dirname(levels[depth]), { recursive: true });
    fs.symlinkSync(outside, levels[depth], WINDOWS ? 'junction' : 'dir'); // (a junction needs no right)
    const before = picture(outside);
    const store = createLibraryStore({ dir });
    assert.equal(store.read(A.hash), null, `level ${depth}`);
    assert.equal(store.write(A.hash, content), false, `level ${depth}`);
    assert.equal(store.makeRoom({ keep: new Set(), hash: B.hash, incoming: 10, maxBytes: 10 }), true, `level ${depth}`);
    assert.deepEqual(picture(outside), before, `level ${depth}`);
  }
});

test('nor is anything made past it, when what it leads to is empty', () => {
  for (const depth of [0, 1, 2, 3]) {
    const { dir, outside } = fresh();
    const levels = [dir, path.join(dir, 'v1'), path.join(dir, 'v1', 'items'), path.join(dir, 'v1', 'items', A.hash.slice(0, 2))];
    fs.mkdirSync(path.dirname(levels[depth]), { recursive: true });
    fs.symlinkSync(outside, levels[depth], WINDOWS ? 'junction' : 'dir'); // (a junction needs no right)
    const store = createLibraryStore({ dir });
    assert.deepEqual([store.write(A.hash, content), store.read(A.hash), fs.readdirSync(outside)], [false, null, []], `level ${depth}`);
  }
});

test('the user\'s cache folder may itself be a link', { skip: WINDOWS && 'links need a right on Windows' }, () => {
  const { dir, outside } = fresh();
  fs.symlinkSync(outside, path.join(path.dirname(dir), 'cache'));
  const store = createLibraryStore({ dir: path.join(path.dirname(dir), 'cache', 'library') });
  assert.equal(store.write(A.hash, content), true);
  assert.deepEqual(store.read(A.hash), content);
});

test('an address that is none reads nothing and writes nothing', () => {
  const { dir } = fresh();
  const touched = [];
  const seen = (name) => (...args) => { touched.push([name, args[0]]); return fs[name](...args); };
  const store = createLibraryStore({ dir, fsApi: { ...fs, openSync: seen('openSync'), mkdirSync: seen('mkdirSync'), lstatSync: seen('lstatSync'), unlinkSync: seen('unlinkSync') } });
  for (const hash of ['', '../../outside', `${A.hash}/x`, A.hash.toUpperCase(), A.hash.slice(1), `${A.hash}0`, null, 7]) {
    assert.equal(store.read(hash), null);
    assert.equal(store.write(hash, content), false);
    assert.deepEqual(touched, [], 'nothing is even looked at');
  }
  assert.equal(store.write(B.hash, content), false, 'the content of another address');
  assert.equal(store.write(A.hash, { ...content, end: { iterations: 40, gapShare: 9000 } }), false, 'a solve that had not ended');
  assert.equal(store.write(A.hash, { ...content, nodes: undefined }), false);
  assert.equal(picture(dir)?.some(([, what]) => what !== 'folder') ?? false, false, 'no file is left');
  assert.equal(store.write(A.hash, content), true, 'the same store takes the item at its own address');
  assert.deepEqual(store.read(A.hash), content);
});

test('a whole item is not written again', () => {
  const { dir } = fresh();
  const file = place(dir, A.hash, GOOD);
  fs.utimesSync(file, 1000, 1000);
  const opened = [];
  const store = createLibraryStore({ dir, fsApi: { ...fs, openSync: (at, flags) => { opened.push(flags); return fs.openSync(at, flags); } } });
  assert.equal(store.write(A.hash, content), true);
  assert.equal(store.write(A.hash, other), true, 'whole is whole: what is there stays');
  assert.deepEqual([opened.length, opened.includes('wx')], [2, false], 'it was read, and no file made');
  assert.deepEqual([fs.readFileSync(file), fs.statSync(file).mtimeMs], [GOOD, 1_000_000]);
});

test('every file that is opened is closed, whatever became of it', () => {
  const { dir } = fresh();
  const open = new Set();
  let opens = 0;
  const counting = { ...fs, openSync: (...args) => { const fd = fs.openSync(...args); open.add(fd); opens += 1; return fd; }, closeSync: (fd) => { fs.closeSync(fd); open.delete(fd); } };
  const store = createLibraryStore({ dir, fsApi: counting });
  assert.equal(store.write(A.hash, content), true);
  assert.deepEqual(store.read(A.hash), content);
  fs.writeFileSync(fileOf(dir, A.hash), GOOD.subarray(0, 200));
  assert.equal(store.read(A.hash), null);
  const full = createLibraryStore({ dir, fsApi: { ...counting, writeSync: () => { throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }); } } });
  assert.equal(full.write(A.hash, content), false);
  assert.deepEqual([opens, open.size], [7, 0]);
});

test('a write that fails leaves what was there, and no temporary file of its own; one that lost its file tries once more', () => {
  const failing = (name, error, { times = Infinity, before = () => {} } = {}) => { let left = times; return { ...fs, [name]: (...args) => { if (left > 0) { left -= 1; before(...args); throw Object.assign(new Error(error), { code: error }); } return fs[name](...args); } }; };
  const damaged = GOOD.subarray(0, 200);
  for (const [name, error] of [['writeSync', 'ENOSPC'], ['renameSync', 'EPERM'], ['closeSync', 'EIO']]) {
    const { dir } = fresh();
    const file = place(dir, A.hash, damaged);
    const refusing = failing(name, error, name === 'closeSync' ? { before: (fd) => fs.closeSync(fd) } : {});
    let tried = 0;
    const fsApi = { ...refusing, openSync: (at, flags) => { tried += flags === 'wx' ? 1 : 0; return fs.openSync(at, flags); } };
    assert.equal(createLibraryStore({ dir, fsApi }).write(A.hash, content), false, name);
    assert.equal(tried, 1, `${name}: a disk that refuses is not asked again`);
    assert.deepEqual(fs.readFileSync(file), damaged, name);
    assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)], name);
  }
  // One that lets go of nothing either is asked no more often.
  {
    const { dir } = fresh();
    const no = (name) => () => { throw Object.assign(new Error(`EPERM ${name}`), { code: 'EPERM' }); };
    let tried = 0;
    const fsApi = { ...fs, renameSync: no('rename'), unlinkSync: no('unlink'), openSync: (at, flags) => { tried += flags === 'wx' ? 1 : 0; return fs.openSync(at, flags); } };
    assert.deepEqual([createLibraryStore({ dir, fsApi }).write(A.hash, content), tried], [false, 1]);
  }
  // Another service reads or put the same item there meanwhile: the rename is refused, and a whole item is in place.
  const { dir } = fresh();
  assert.equal(createLibraryStore({ dir, fsApi: failing('renameSync', 'EPERM', { before: () => { fs.writeFileSync(fileOf(dir, A.hash), GOOD); } }) }).write(A.hash, content), true);
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir, A.hash))), [`${A.hash}.bin`]);
  // The temporary file was cleared away (the user emptied the folder): written once more, and only once.
  for (const [times, wrote] of [[1, true], [2, false]]) {
    const place2 = fresh().dir;
    const vanish = failing('renameSync', 'ENOENT', { times, before: (from) => { fs.unlinkSync(from); } });
    assert.equal(createLibraryStore({ dir: place2, fsApi: vanish }).write(A.hash, content), wrote);
    assert.deepEqual(fs.readdirSync(path.dirname(fileOf(place2, A.hash))), wrote ? [`${A.hash}.bin`] : []);
  }
});

test('what is put in place was read back first: bytes the disk did not keep never replace anything', () => {
  const { dir } = fresh();
  const file = place(dir, A.hash, GOOD.subarray(0, 200));
  // A disk that drops the end of what it was given, and says it did not.
  const fsApi = { ...fs, writeSync: (fd, bytes, at, length) => { fs.writeSync(fd, bytes, at, Math.max(1, length - 10)); return length; } };
  assert.equal(createLibraryStore({ dir, fsApi }).write(A.hash, content), false);
  assert.deepEqual(fs.readFileSync(file), GOOD.subarray(0, 200));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [path.basename(file)]);
  assert.equal(createLibraryStore({ dir }).write(A.hash, content), true, 'a disk that keeps what it was given');
  assert.deepEqual(fs.readFileSync(file), GOOD);
});

test('a disk that gives a few bytes at a time is read to the end', () => {
  const { dir } = fresh();
  place(dir, A.hash, GOOD);
  let reads = 0;
  const fsApi = { ...fs, readSync: (fd, bytes, at, length, position) => { reads += 1; return fs.readSync(fd, bytes, at, Math.min(length, 1000), position); } };
  assert.deepEqual(createLibraryStore({ dir, fsApi }).read(A.hash), content);
  assert.equal(reads, Math.ceil(GOOD.length / 1000) + 1);
});

test('a disk that takes a few bytes at a time is given all of them', () => {
  const { dir } = fresh();
  let writes = 0;
  const fsApi = { ...fs, writeSync: (fd, bytes, at, length) => { writes += 1; return fs.writeSync(fd, bytes, at, Math.min(length, 1000)); } };
  assert.equal(createLibraryStore({ dir, fsApi }).write(A.hash, content), true);
  assert.equal(writes, Math.ceil(GOOD.length / 1000));
  assert.deepEqual(fs.readFileSync(fileOf(dir, A.hash)), GOOD);
});

test('a write is done once its file is in place, whatever becomes of it then', () => {
  const { dir } = fresh();
  const fsApi = { ...fs, renameSync: (from, to) => { fs.renameSync(from, to); fs.unlinkSync(to); } };
  const store = createLibraryStore({ dir, fsApi });
  assert.equal(store.write(A.hash, content), true, 'another service cleared it to make room');
  assert.equal(store.read(A.hash), null);
});

test('another file put in its place while it is read: what was opened is read, and nothing of the other one', { skip: WINDOWS && 'an open file is not renamed there' }, () => {
  const { dir, outside } = fresh();
  const other = path.join(outside, 'other.bin');
  fs.writeFileSync(other, 'own');
  fs.utimesSync(other, 1000, 1000);
  for (const put of [(file) => fs.symlinkSync(other, file), (file) => fs.linkSync(other, file)]) {
    const file = place(dir, A.hash, GOOD);
    fs.utimesSync(file, 1000, 1000);
    let done = false;
    const fsApi = { ...fs, readSync: (...args) => { if (!done) { done = true; fs.renameSync(file, path.join(outside, 'moved.bin')); put(file); } return fs.readSync(...args); } };
    assert.deepEqual(createLibraryStore({ dir, fsApi }).read(A.hash), content);
    assert.equal(done, true);
    assert.deepEqual([fs.statSync(other), fs.statSync(path.join(outside, 'moved.bin'))].map(({ mtimeMs }) => mtimeMs), [1_000_000, 1_000_000]);
    fs.unlinkSync(file);
  }
});

test('an item removed while it is read is whole or none', () => {
  const { dir } = fresh();
  for (const when of ['openSync', 'readSync']) {
    const file = place(dir, A.hash, GOOD);
    let done = false;
    const fsApi = { ...fs, [when]: (...args) => { if (!done) { done = true; try { fs.unlinkSync(file); } catch { /* Windows keeps an open one */ } } return fs[when](...args); } };
    const read = createLibraryStore({ dir, fsApi }).read(A.hash);
    assert.equal(done, true, 'it was removed as it was read');
    if (read !== null) assert.deepEqual(read, content);
    if (when === 'openSync') assert.equal(read, null);
  }
});

test('past the limit the ones written longest ago go, whichever were read since, never one of the bundle being solved', () => {
  const { dir } = fresh();
  const store = createLibraryStore({ dir });
  const hashes = ['1', '2', '3', '4'].map((digit) => digit.repeat(64));
  // (Counted and removed by name alone: a damaged file of the library is the library's as well.)
  hashes.forEach((hash, k) => { const file = place(dir, hash, Buffer.alloc(100)); const at = new Date(1e12 + [3, 1, 2, 0][k] * 1000); fs.utimesSync(file, at, at); });
  const left = () => hashes.filter((hash) => fs.existsSync(fileOf(dir, hash))).map((hash) => hash[0]).join('');
  store.read(hashes[3]);
  const room = (options) => store.makeRoom({ keep: new Set(), hash: A.hash, incoming: 0, maxBytes: 400, ...options });
  assert.equal(room({}), true);
  assert.equal(left(), '1234', 'exactly the limit is within it');
  assert.equal(room({ incoming: 1 }), true);
  assert.equal(left(), '123', 'the oldest one went');
  assert.equal(room({ incoming: 200, keep: new Set([hashes[1]]) }), true);
  assert.equal(left(), '12', 'the oldest that may go');
  assert.equal(room({ incoming: 201, keep: new Set([hashes[1]]) }), true);
  assert.equal(left(), '2');
  assert.equal(room({ incoming: 301, keep: new Set([hashes[1]]) }), false, 'the bundle alone is past it');
  assert.equal(left(), '2');
  // The file at the address that is about to be written is replaced: it is not counted, and not removed either.
  assert.equal(room({ hash: hashes[1], incoming: 400 }), true);
  assert.equal(room({ hash: hashes[1], incoming: 401 }), false);
  assert.equal(left(), '2');
  assert.equal(LIBRARY_STORE.maxBytes, 20e9);
});

test('files of different sizes go by age alone, each making the room it took', () => {
  const [size, age] = [[300, 50, 200, 10], [2, 1, 4, 3]];
  for (const [incoming, maxBytes, stay] of [[0, 560, '1234'], [20, 540, '134'], [0, 260, '34'], [0, 205, '3'], [0, 199, '']]) {
    const { dir } = fresh();
    const hashes = ['1', '2', '3', '4'].map((digit) => digit.repeat(64));
    hashes.forEach((hash, k) => { const file = place(dir, hash, Buffer.alloc(size[k])); const at = new Date(1e12 + age[k] * 1000); fs.utimesSync(file, at, at); });
    assert.equal(createLibraryStore({ dir }).makeRoom({ keep: new Set(), hash: A.hash, incoming, maxBytes }), true);
    assert.equal(hashes.filter((hash) => fs.existsSync(fileOf(dir, hash))).map((hash) => hash[0]).join(''), stay, `${incoming} into ${maxBytes}`);
  }
});

test('the limit is twenty gigabytes when none is named', () => {
  const { dir } = fresh();
  const file = place(dir, A.hash, GOOD);
  const huge = { ...fs, lstatSync: (at, ...rest) => { const stat = fs.lstatSync(at, ...rest); if (at === file) stat.size = 20e9 - 1; return stat; } };
  const room = (incoming) => createLibraryStore({ dir, fsApi: huge }).makeRoom({ keep: new Set(), hash: B.hash, incoming });
  assert.deepEqual([room(1), fs.existsSync(file)], [true, true]);
  assert.deepEqual([room(2), fs.existsSync(file)], [true, false]);
});

test('what is not named as an item is neither counted nor removed', () => {
  const { dir } = fresh();
  const store = createLibraryStore({ dir });
  const old = new Date(1e12);
  const put = (...names) => { const file = path.join(dir, ...names); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, Buffer.alloc(1000)); fs.utimesSync(file, old, old); };
  put('v1', 'items', '11', `.${'1'.repeat(64)}.abcdef.tmp`);
  put('v1', 'items', '11', 'notes.txt');
  put('v1', 'items', 'ab', 'abc.bin');
  put('v1', 'items', '22', `${'1'.repeat(64)}.bin`);
  put('v1', 'items', `${'1'.repeat(64)}.bin`);
  put('v1', 'items', 'zz', `${'1'.repeat(64)}.bin`);
  put('v2', 'items', '11', `${'1'.repeat(64)}.bin`);
  fs.mkdirSync(path.join(dir, 'v1', 'items', '33', `${'3'.repeat(64)}.bin`), { recursive: true });
  const before = picture(dir);
  assert.equal(store.makeRoom({ keep: new Set(), hash: A.hash, incoming: 10, maxBytes: 10 }), true);
  assert.deepEqual(picture(dir), before);
  // Beside the item itself the others are still not it: it is counted once.
  put('v1', 'items', '11', `${'1'.repeat(64)}.bin`);
  put('v1', 'items', '11', `${'1'.repeat(64)}.txt`);
  put('v1', 'items', '11', `${'1'.repeat(64)}.bak`);
  assert.equal(store.makeRoom({ keep: new Set(['1'.repeat(64)]), incoming: 0, maxBytes: 1000 }), true);
  assert.equal(store.makeRoom({ keep: new Set(['1'.repeat(64)]), incoming: 0, maxBytes: 999 }), false);
});

test('every folder an address can be in is counted, and cleared', () => {
  const { dir } = fresh();
  const hashes = Array.from({ length: 256 }, (_, first) => first.toString(16).padStart(2, '0') + '0'.repeat(62));
  for (const hash of hashes) place(dir, hash, Buffer.alloc(1));
  const store = createLibraryStore({ dir });
  const room = (keep, maxBytes) => store.makeRoom({ keep: new Set(keep), hash: A.hash, incoming: 0, maxBytes });
  assert.deepEqual([room(hashes, 256), room(hashes, 255), hashes.filter((hash) => !fs.existsSync(fileOf(dir, hash)))], [true, false, []]);
  assert.deepEqual([room([], 0), hashes.filter((hash) => fs.existsSync(fileOf(dir, hash)))], [true, []]);
});

test('a library that is not there yet has room, and looking makes no folder', () => {
  const { dir } = fresh();
  for (const levels of [[], ['v1'], ['v1', 'items']]) {
    if (levels.length > 0) fs.mkdirSync(path.join(dir, ...levels), { recursive: true });
    const before = [fs.existsSync(dir), picture(dir)];
    assert.equal(createLibraryStore({ dir }).makeRoom({ keep: new Set(), incoming: 0 }), true, levels.join('/'));
    assert.deepEqual([fs.existsSync(dir), picture(dir)], before);
  }
});

test('a file that cannot be removed still counts; one that is gone already does not', () => {
  const { dir } = fresh();
  const [first, second] = ['1', '2'].map((digit) => digit.repeat(64));
  for (const [hash, at] of [[first, 1e12], [second, 2e12]]) { const file = place(dir, hash, Buffer.alloc(100)); fs.utimesSync(file, new Date(at), new Date(at)); }
  const stuck = { ...fs, unlinkSync: (file) => { if (file.includes(first)) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return fs.unlinkSync(file); } };
  assert.equal(createLibraryStore({ dir, fsApi: stuck }).makeRoom({ keep: new Set(), hash: A.hash, incoming: 100, maxBytes: 200 }), true);
  assert.deepEqual([first, second].map((hash) => fs.existsSync(fileOf(dir, hash))), [true, false], 'the next one goes instead');
  assert.equal(createLibraryStore({ dir, fsApi: stuck }).makeRoom({ keep: new Set(), hash: A.hash, incoming: 101, maxBytes: 200 }), false);
  const gone = { ...fs, unlinkSync: (file) => { fs.unlinkSync(file); throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); } };
  assert.equal(createLibraryStore({ dir, fsApi: gone }).makeRoom({ keep: new Set(), hash: A.hash, incoming: 101, maxBytes: 200 }), true);
  const unread = { ...fs, readdirSync: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } };
  assert.equal(createLibraryStore({ dir, fsApi: unread }).makeRoom({ keep: new Set(), hash: A.hash, incoming: 0, maxBytes: 200 }), false, 'what cannot be counted is not within a limit');
  // One folder that cannot be listed: it matters when items may be in it.
  for (const [name, roomy] of [['backup', true], ['1', true], ['111', true], ['AB', true], ['11', false], ['ff', false]]) {
    fs.mkdirSync(path.join(dir, 'v1', 'items', name), { recursive: true });
    const closed = { ...fs, readdirSync: (at) => { if (path.basename(at) === name) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return fs.readdirSync(at); } };
    assert.equal(createLibraryStore({ dir, fsApi: closed }).makeRoom({ keep: new Set(), hash: A.hash, incoming: 0, maxBytes: 200 }), roomy, name);
  }
});

test('two processes that write the same item at once leave one whole file', async () => {
  const { dir } = fresh();
  const script = `
    import { createLibraryStore } from ${JSON.stringify(new URL('../tools/library-store.js', import.meta.url).href)};
    import { madeUpItem, presetItem } from ${JSON.stringify(new URL('./helpers/library-item.mjs', import.meta.url).href)};
    const item = presetItem(); const content = madeUpItem(item);
    const store = createLibraryStore({ dir: ${JSON.stringify(dir)} });
    process.stdout.write('ready');
    await new Promise((resolve) => { process.stdin.once('data', resolve); });
    let wrong = 0;
    for (let k = 0; k < 200; k += 1) { if (!store.write(item.hash, content)) wrong += 1; if (k % 5 === 0) store.makeRoom({ keep: new Set(), hash: '0'.repeat(64), incoming: 1, maxBytes: 1 }); }
    process.stdout.write(String(wrong)); process.exit(0);`;
  const { spawn } = await import('node:child_process');
  const children = [0, 1].map(() => spawn(process.execPath, ['--input-type=module', '-e', script], childSpawnOptions({ stdio: ['pipe', 'pipe', 'inherit'], timeout: 60_000 })));
  const said = children.map((child) => { let text = ''; child.stdout.setEncoding('utf8'); child.stdout.on('data', (part) => { text += part; child.emit('said'); }); return () => text; });
  await Promise.all(children.map((child, k) => new Promise((resolve) => { const look = () => { if (said[k]().startsWith('ready')) resolve(); }; child.on('said', look); child.once('exit', resolve); look(); })));
  const ends = children.map((child) => new Promise((resolve) => { child.once('close', (code) => resolve(code)); }));
  for (const child of children) child.stdin.write('go');
  assert.deepEqual(await Promise.all(ends), [0, 0]);
  // (On Windows a rename onto a file the other has open may be refused: such a write fails and is told, and harms nothing.)
  if (!WINDOWS) assert.deepEqual(said.map((text) => text()), ['ready0', 'ready0']);
  // What they left, before anything is written again. (Each wrote after it had last emptied the folder.)
  if (!WINDOWS || fs.existsSync(fileOf(dir, A.hash))) assert.deepEqual(fs.readFileSync(fileOf(dir, A.hash)), GOOD);
  const store = createLibraryStore({ dir });
  assert.equal(store.write(A.hash, content), true);
  assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir, A.hash))), [`${A.hash}.bin`]);
  assert.deepEqual(fs.readFileSync(fileOf(dir, A.hash)), GOOD);
});
