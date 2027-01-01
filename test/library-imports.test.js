// Libraries somebody solved elsewhere (#577): each a file of its own beside the items, as it came, under a name its bytes give; never mixed
// with the items, counted within the same limit, and nothing outside the folder ever read, written or removed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { packId, packItems } from '../tools/library-pack.js';
import { createLibraryStore, fileBytes } from '../tools/library-store.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { madeUpItem, presetItem } from './helpers/library-item.mjs';

const WINDOWS = process.platform === 'win32';
const root = createOwnedTempDir('library-imports');
let made = 0;
const fresh = () => { made += 1; const base = path.join(root, `s${made}`); fs.mkdirSync(path.join(base, 'outside'), { recursive: true }); const dir = path.join(base, 'library'); return { dir, outside: path.join(base, 'outside'), store: createLibraryStore({ dir }) }; };

const A = presetItem();
const B = presetItem({ board: ['Tc', '8d', '3c'] });
const content = madeUpItem(A);
const PACK = packItems([[A.hash, content], [B.hash, madeUpItem(B)]]);
const OTHER = packItems([[A.hash, madeUpItem(A, { seed: 5 })]]);
const [ID, OTHER_ID] = [PACK, OTHER].map(packId);
const folderOf = (dir) => path.join(dir, 'v1', 'imports');
const fileOf = (dir, id) => path.join(folderOf(dir), `${id}.p8lx`);
const names = (dir) => (fs.existsSync(folderOf(dir)) ? fs.readdirSync(folderOf(dir)).sort() : null);
const aged = (file, minutes) => { const at = new Date(Date.now() - minutes * 60_000); fs.utimesSync(file, at, at); return at.getTime(); };

test('a file is kept as it came, under the name its bytes give; the same file twice is one', () => {
  const { dir, store } = fresh();
  assert.deepEqual([store.imports(), store.readImport(ID), fs.existsSync(dir)], [[], null, false], 'looking makes no folder');
  assert.equal(store.keepImport(PACK), ID);
  assert.deepEqual([names(dir), fs.readFileSync(fileOf(dir, ID)), store.readImport(ID)], [[`${ID}.p8lx`], PACK, PACK]);
  const at = aged(fileOf(dir, ID), 90);
  assert.equal(store.keepImport(PACK), ID);
  assert.deepEqual(store.imports().map(({ stamp: _stamp, ...one }) => one), [{ id: ID, size: PACK.length, at: fs.statSync(fileOf(dir, ID)).mtimeMs }]);
  assert.ok(Math.abs(store.imports()[0].at - at) < 2000, 'and it came when it came first');
  assert.equal(store.keepImport(OTHER), OTHER_ID);
  assert.deepEqual(store.imports().map(({ id }) => id), [OTHER_ID, ID], 'the latest first');
  assert.equal(store.read(A.hash), null, 'what came is no item of this computer');
});

test('they are told the latest first, whatever they are called, and those of one time by their names', () => {
  const { dir, store } = fresh();
  const packs = [1, 2, 3, 4, 5].map((seed) => packItems([[A.hash, madeUpItem(A, { seed })]]));
  const ids = packs.map((bytes) => store.keepImport(bytes)).sort();
  // By their names 0 1 2 3 4; by their times 3, then 0 and 4 at once, then 2, then 1.
  for (const [k, minutes] of [[0, 20], [1, 40], [2, 30], [3, 10], [4, 20]]) { const at = new Date(1.7e12 - minutes * 60_000); fs.utimesSync(fileOf(dir, ids[k]), at, at); }
  assert.deepEqual(store.imports().map(({ id }) => id), [3, 0, 4, 2, 1].map((k) => ids[k]));
  // The list of a folder comes in another order elsewhere: it is told the same.
  const turned = { ...fs, readdirSync: (...given) => fs.readdirSync(...given).reverse() };
  assert.deepEqual(createLibraryStore({ dir, fsApi: turned }).imports(), store.imports());
  // Those of one time, whether their names begin with a digit or a letter.
  const { dir: other, store: named } = fresh();
  fs.mkdirSync(folderOf(other), { recursive: true });
  const at = new Date(1.7e12);
  for (const letter of ['b', '2', 'a', '1']) { fs.writeFileSync(fileOf(other, letter.repeat(64)), 'x'); fs.utimesSync(fileOf(other, letter.repeat(64)), at, at); }
  for (const one of [named, createLibraryStore({ dir: other, fsApi: turned })]) assert.deepEqual(one.imports().map(({ id }) => id[0]), ['1', '2', 'a', 'b']);
});

test('what is there is counted by kind, and all of it by its bytes', () => {
  const { store } = fresh();
  assert.deepEqual(store.used(), { items: 0, imports: 0, bytes: 0 });
  store.keepImport(PACK);
  assert.deepEqual(store.used(), { items: 0, imports: 1, bytes: PACK.length });
  const { store: own } = fresh();
  own.write(A.hash, content);
  assert.deepEqual(own.used(), { items: 1, imports: 0, bytes: fileBytes(content) });
  store.write(A.hash, content); store.write(B.hash, madeUpItem(B)); store.keepImport(OTHER);
  assert.deepEqual(store.used(), { items: 2, imports: 2, bytes: PACK.length + OTHER.length + fileBytes(content) + fileBytes(madeUpItem(B)) });
});

test('one that cannot be put in its place is there all the same when another service has put it there', () => {
  const { dir, store } = fresh();
  const taken = { ...fs, renameSync: (from, to) => { fs.renameSync(from, to); throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); } };
  assert.equal(createLibraryStore({ dir, fsApi: taken }).keepImport(PACK), ID);
  assert.deepEqual(store.readImport(ID), PACK);
});

test('one that is not as it came is not there, and is replaced when it comes again', () => {
  const { dir, store } = fresh();
  store.keepImport(PACK);
  for (const bytes of [PACK.subarray(0, 900), Buffer.concat([PACK, Buffer.alloc(1)]), Buffer.from(PACK).fill(0, 500, 501), OTHER, Buffer.alloc(0)]) {
    fs.writeFileSync(fileOf(dir, ID), bytes);
    assert.equal(store.readImport(ID), null);
    assert.deepEqual(fs.readFileSync(fileOf(dir, ID)), Buffer.from(bytes), 'a read removes nothing');
    assert.equal(store.keepImport(PACK), ID);
    assert.deepEqual(store.readImport(ID), PACK);
  }
  for (const id of ['', '..', `../items/${A.hash}`, ID.toUpperCase(), ID.slice(1), undefined, null, 7]) assert.equal(store.readImport(id), null, String(id));
  // What is no address is not looked for: a file outside the folder is not opened to find that out.
  const opened = [];
  const watched = createLibraryStore({ dir, fsApi: { ...fs, openSync: (at, ...how) => { opened.push(at); return fs.openSync(at, ...how); } } });
  fs.writeFileSync(path.join(dir, 'v1', 'elsewhere.p8lx'), PACK);
  assert.deepEqual([watched.readImport('../elsewhere'), opened], [null, []]);
  assert.deepEqual([watched.readImport(ID), opened], [PACK, [fileOf(dir, ID)]]);
});

test('a file that was written to is told from what it was, though its size and its time are the same', () => {
  const { dir, store } = fresh();
  store.keepImport(PACK);
  const at = new Date(1.7e12);
  fs.utimesSync(fileOf(dir, ID), at, at);
  const before = store.imports()[0];
  assert.deepEqual(store.imports()[0], before, 'and is the same as long as nobody touches it');
  // (A file system that keeps whole milliseconds has to be in the next one.)
  for (const until = Date.now() + 20; Date.now() < until;);
  fs.writeFileSync(fileOf(dir, ID), Buffer.from(PACK).fill(0, 500, 501));
  fs.utimesSync(fileOf(dir, ID), at, at);
  const { stamp, ...rest } = store.imports()[0];
  const { stamp: was, ...same } = before;
  assert.deepEqual(rest, same);
  assert.notEqual(stamp, was);
});

test('only what is so named, and is a plain file, is an imported one', () => {
  const { dir, outside, store } = fresh();
  store.keepImport(PACK);
  for (const name of ['note.txt', 'note.p8lx', `${ID}.bin`, `${OTHER_ID}.p8la`, `${OTHER_ID}.p8lz`, `.${ID}.0011223344556677.tmp`, `${OTHER_ID}.p8lx.bak`, OTHER_ID]) fs.writeFileSync(path.join(folderOf(dir), name), 'x');
  fs.mkdirSync(fileOf(dir, 'b'.repeat(64)));
  if (!WINDOWS) { fs.writeFileSync(path.join(outside, 'real'), OTHER); fs.symlinkSync(path.join(outside, 'real'), fileOf(dir, OTHER_ID)); }
  assert.deepEqual(store.imports().map(({ id }) => id), [ID]);
  assert.equal(store.readImport(OTHER_ID), null);
  assert.equal(store.keepImport(OTHER), OTHER_ID, 'a link is replaced, not followed');
  assert.equal(fs.lstatSync(fileOf(dir, OTHER_ID)).isFile(), true);
  assert.deepEqual(store.imports().map(({ id }) => id).sort(), [ID, OTHER_ID].sort(), 'once each, whatever else is called nearly so');
  // One that is taken away as they are listed hides no other.
  const gone = { ...fs, lstatSync: (at, ...options) => { if (at === fileOf(dir, OTHER_ID)) throw Object.assign(new Error('gone'), { code: 'ENOENT' }); return fs.lstatSync(at, ...options); } };
  assert.deepEqual(createLibraryStore({ dir, fsApi: gone }).imports().map(({ id }) => id), [ID]);
});

test('a folder that is a link is neither read, written nor emptied', { skip: WINDOWS }, () => {
  for (const level of ['imports', 'v1', '.']) {
    const { dir, outside } = fresh();
    const real = createLibraryStore({ dir: path.join(outside, 'library') });
    real.keepImport(PACK);
    const at = path.resolve(dir, level === 'imports' ? 'v1/imports' : level);
    fs.mkdirSync(path.dirname(at), { recursive: true });
    fs.symlinkSync(path.join(outside, 'library', level === 'imports' ? 'v1/imports' : level), at, 'dir');
    const store = createLibraryStore({ dir });
    assert.deepEqual([store.imports(), store.readImport(ID), store.keepImport(OTHER)], [[], null, null], level);
    store.makeRoom({ keep: new Set(), incoming: 0, maxBytes: 1 });
    assert.deepEqual([real.imports().map(({ id }) => id), real.readImport(ID)], [[ID], PACK], level);
  }
});

test('a disk that refuses leaves nothing behind', () => {
  const { dir } = fresh();
  const no = (what) => () => { throw Object.assign(new Error(`no ${what}`), { code: 'EACCES' }); };
  for (const change of [{ writeSync: no('write') }, { renameSync: no('rename') }, { mkdirSync: no('folder') }]) {
    assert.equal(createLibraryStore({ dir, fsApi: { ...fs, ...change } }).keepImport(PACK), null);
    assert.deepEqual(names(dir) ?? [], []);
  }
  // Half of what was written: it is looked at before it takes its name.
  const half = { ...fs, writeSync: (fd, bytes, from, length) => { if (length > 1000) fs.writeSync(fd, Buffer.alloc(length), 0, length); else fs.writeSync(fd, bytes, from, length); return length; } };
  assert.equal(createLibraryStore({ dir, fsApi: half }).keepImport(PACK), null);
  assert.deepEqual(names(dir), []);
  const blind = createLibraryStore({ dir, fsApi: { ...fs, readdirSync: no('list') } });
  assert.deepEqual([blind.imports(), blind.used()], [[], { items: 0, imports: 0, bytes: 0 }]);
});

test('a file that comes again takes no room but what it lacks, and one put there as room is made is not the old one', () => {
  const { dir, store } = fresh();
  store.keepImport(PACK);
  store.write(B.hash, madeUpItem(B));
  const all = { has: () => true };
  const full = store.used().bytes;
  assert.equal(store.makeRoom({ keep: all, hash: ID, incoming: PACK.length, maxBytes: full }), true, 'it is there already');
  assert.equal(store.makeRoom({ keep: all, hash: ID, incoming: PACK.length, maxBytes: full - 1 }), false);
  assert.equal(store.makeRoom({ keep: all, hash: OTHER_ID, incoming: OTHER.length, maxBytes: full }), false, 'another is not');
  // The oldest is a damaged one, and comes again after the files were listed: what is there then is the newest, and another goes.
  for (const [what, file, put, there] of [
    ['a file', fileOf(dir, ID), () => store.keepImport(PACK), () => store.readImport(ID) !== null],
    ['an item', path.join(dir, 'v1', 'items', B.hash.slice(0, 2), `${B.hash}.bin`), () => store.write(B.hash, madeUpItem(B)), () => store.read(B.hash) !== null]]) {
    store.keepImport(OTHER);
    aged(fileOf(dir, OTHER_ID), 30);
    fs.writeFileSync(file, 'damaged');
    aged(file, 60);
    let listed = false;
    // (Both folders are listed when the last of them is.)
    const meanwhile = { ...fs, readdirSync: (at, ...how) => fs.readdirSync(at, ...how), lstatSync: (at, ...how) => { const stat = fs.lstatSync(at, ...how); if (!listed && at === fileOf(dir, [ID, OTHER_ID].sort()[1])) { listed = true; put(); } return stat; } };
    createLibraryStore({ dir, fsApi: meanwhile }).makeRoom({ keep: new Set(), incoming: 1, maxBytes: 1 + store.used().bytes - 1 });
    assert.deepEqual([listed, there(), store.readImport(OTHER_ID)], [true, true, null], what);
  }
});

test('imported files count within the limit and go by age like items, whole; those of a set never do', () => {
  const sizes = { pack: PACK.length, item: fileBytes(content) };
  const setup = () => {
    const at = fresh();
    at.store.keepImport(PACK); at.store.write(A.hash, content);
    aged(fileOf(at.dir, ID), 60);
    aged(path.join(at.dir, 'v1', 'items', A.hash.slice(0, 2), `${A.hash}.bin`), 30);
    return at;
  };
  const left = ({ store }) => [store.readImport(ID) !== null, store.read(A.hash) !== null];
  const all = setup();
  assert.equal(all.store.makeRoom({ keep: new Set(), incoming: 10, maxBytes: sizes.pack + sizes.item + 10 }), true);
  assert.deepEqual(left(all), [true, true], 'to the byte');
  assert.equal(all.store.makeRoom({ keep: new Set(), incoming: 11, maxBytes: sizes.pack + sizes.item + 10 }), true);
  assert.deepEqual(left(all), [false, true], 'the older one');
  const newer = setup();
  aged(fileOf(newer.dir, ID), 5);
  assert.equal(newer.store.makeRoom({ keep: new Set(), incoming: 0, maxBytes: sizes.pack }), true);
  assert.deepEqual(left(newer), [true, false]);
  const kept = setup();
  aged(fileOf(kept.dir, ID), 5);
  assert.equal(kept.store.makeRoom({ keep: new Set([A.hash]), incoming: 0, maxBytes: sizes.item }), true);
  assert.deepEqual(left(kept), [false, true]);
});
