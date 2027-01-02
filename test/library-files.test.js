// Taking the precomputed library to another computer (#577): an export passes a store's gate and records what it hands out, an import takes a
// file whole or not at all. The gate is the real one, on a store of this test's own; the libraries are in folders of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { labChart, labGate } from '../tools/drill-cli.js';
import { checkFile, exportLibrary, importLibrary, verifyLibrary } from '../tools/library-files.js';
import { PACK_LIMITS, openPack, packId, packItems } from '../tools/library-pack.js';
import { createLibraryStore } from '../tools/library-store.js';
import { faultLine, filesLines, statusLines } from '../tools/solver-library.js';
import { childSpawnOptions } from '../shared/child-spawn-options.js';
import { bundleItems, bundleOf } from '../training/solver/library/grid.js';
import { openRun } from './helpers/lab-flop-worker.mjs';
import { madeUpItem, presetItem } from './helpers/library-item.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const root = createOwnedTempDir('library-files');
const BASE = bundleItems(bundleOf('base'), labChart).slice(0, 2);
const [ICM] = bundleItems(bundleOf('icm-20'), labChart);
// One whose ranges come from other charts than theirs, and from more of them: three.
const FAR = bundleItems(bundleOf('base'), labChart).find(({ spec }) => spec.source.spotKeys.length === 3 && !spec.source.spotKeys.some((key) => [...BASE, ICM].some((item) => item.spec.source.spotKeys.includes(key))));
const CONTENTS = new Map([...BASE, ICM, FAR].map((item, at) => [item.hash, madeUpItem(item, { seed: at + 1 })]));
const errorOf = async (of) => { try { await (typeof of === 'function' ? of() : of); } catch (error) { return error; } throw new Error('nothing was refused'); };
// (A path from one drive to another is no relative one: on Windows the temporary folder may be on another than the tests.)
const inFolder = async (folder, run) => { const was = process.cwd(); process.chdir(folder); try { return await run(); } finally { process.chdir(was); } };

let made = 0;
function setting({ items = [...BASE, ICM] } = {}) {
  made += 1;
  const base = path.join(root, `s${made}`);
  const at = { store: path.join(base, 'store'), dir: path.join(base, 'library'), out: path.join(base, 'out') };
  fs.mkdirSync(path.join(at.store, '.training'), { recursive: true });
  fs.mkdirSync(at.out);
  const library = createLibraryStore({ dir: at.dir });
  for (const { hash } of items) assert.equal(library.write(hash, CONTENTS.get(hash)), true);
  const file = path.join(at.out, 'library.p8lx');
  const views = () => { const log = path.join(at.store, '.training', 'grid-exposure-log.json'); return fs.existsSync(log) ? JSON.parse(fs.readFileSync(log, 'utf8')).rows.map(({ spotKey }) => spotKey).sort() : []; };
  return { ...at, library, file, views, left: () => fs.readdirSync(at.out), measure: (text = JSON.stringify(openRun())) => fs.writeFileSync(path.join(at.store, '.training', 'drill-session.json'), text),
    take: (more = {}) => exportLibrary({ storeDir: at.store, bundle: 'all', file, dir: at.dir, retryMs: 1, ...more }) };
}
const keysOf = (items) => [...new Set(items.flatMap(({ spec }) => spec.source.spotKeys))].sort();

test('what is solved goes into one file, and another computer’s library has it as it was, beside its own', async () => {
  const it = setting();
  // What is on the disk as the gate is asked, and what is on record as the file is made.
  let before = null;
  const said = await it.take({ gate: (store, asked) => { before = [it.left(), it.views()]; return labGate(store, { ...asked, deliver() { before.push(it.left(), it.views()); asked.deliver(); } }); } });
  const bytes = fs.readFileSync(it.file);
  assert.deepEqual([said, it.left()], [{ items: 3, bytes: bytes.length }, ['library.p8lx']]);
  assert.deepEqual(before, [[], [], [], keysOf([...BASE, ICM])], 'nothing of it is on the disk before its charts are on record');
  assert.deepEqual(bytes, packItems([...BASE, ICM].map(({ hash }) => [hash, CONTENTS.get(hash)])), 'the same items are the same bytes');
  assert.deepEqual(it.views(), keysOf([...BASE, ICM]), 'the charts it hands out are on record');
  const other = setting({ items: [] });
  const { id, items } = importLibrary({ file: it.file, store: other.library });
  assert.deepEqual([id, items, other.library.imports().map((one) => one.id)], [packId(bytes), 3, [id]]);
  assert.deepEqual(openPack(other.library.readImport(id)).read(ICM.hash), CONTENTS.get(ICM.hash));
  assert.equal(other.library.read(ICM.hash), null, 'none of it is among what that computer solved');
  assert.deepEqual(other.views(), []);
  assert.deepEqual(importLibrary({ file: it.file, store: other.library }), { id, items: 3 });
  assert.equal(other.library.imports().length, 1);
});

test('one bundle is only its own, and its charts are the ones on record', async () => {
  const it = setting();
  assert.equal((await it.take({ bundle: 'icm-20' })).items, 1);
  assert.deepEqual([openPack(fs.readFileSync(it.file)).hashes, it.views()], [[ICM.hash], keysOf([ICM])]);
});

test('the charts of every item that is handed out go on record, and of no other', async () => {
  const far = keysOf([FAR]);
  assert.ok(far.length > 0 && !far.some((key) => keysOf([...BASE, ICM]).includes(key)));
  for (const items of [[FAR], [BASE[0], FAR], [BASE[0]]]) {
    const it = setting({ items });
    assert.equal((await it.take()).items, items.length);
    assert.deepEqual(it.views(), keysOf(items));
  }
});

test('with a measurement run open there is no file and no view, whichever way it is open', async () => {
  for (const [text, code] of [[undefined, 'GRID_LOCKED'], ['{', 'STUDY_BUSY']]) {
    const it = setting();
    it.measure(text);
    assert.equal((await errorOf(it.take())).code, code);
    assert.deepEqual([it.left(), it.views()], [[], []], code);
  }
  // One that opens after the items were read, before the file has its name.
  const it = setting();
  assert.equal((await errorOf(it.take({ gate: (...given) => { it.measure(); return labGate(...given); } }))).code, 'GRID_LOCKED');
  assert.deepEqual([it.left(), it.views()], [[], []]);
});

test('the drill lock in other hands is waited for, not for ever', async () => {
  const locked = () => { throw Object.assign(new Error('in use'), { code: 'LOCKED' }); };
  const it = setting();
  let asked = 0;
  await it.take({ lockRetries: 3, gate: (...given) => { asked += 1; return asked < 4 ? locked() : labGate(...given); } });
  assert.deepEqual([asked, it.left()], [4, ['library.p8lx']]);
  const never = setting();
  asked = 0;
  assert.equal((await errorOf(never.take({ lockRetries: 3, gate: () => { asked += 1; return locked(); } }))).code, 'LOCKED');
  assert.deepEqual([asked, never.left(), never.views()], [4, [], []]);
});

test('unless it is told otherwise it asks for the drill lock for three seconds', async (t) => {
  const it = setting();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let asked = 0;
  const end = errorOf(exportLibrary({ storeDir: it.store, bundle: 'all', file: it.file, dir: it.dir, gate: async () => { asked += 1; throw Object.assign(new Error('in use'), { code: 'LOCKED' }); } }));
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  await settle();
  for (let k = 1; k <= 20; k += 1) {
    t.mock.timers.tick(149); await settle(); assert.equal(asked, k);
    t.mock.timers.tick(1); await settle(); assert.equal(asked, k + 1);
  }
  assert.equal((await end).code, 'LOCKED');
});

test('no file is written over, one that came meanwhile no more than one that was there', async () => {
  const it = setting();
  fs.writeFileSync(it.file, 'mine');
  let asked = 0;
  assert.equal((await errorOf(it.take({ gate: () => { asked += 1; } }))).code, 'LIBRARY_FILE_EXISTS');
  assert.equal(asked, 0);
  fs.rmSync(it.file);
  assert.equal((await errorOf(it.take({ gate: (...given) => { fs.writeFileSync(it.file, 'mine'); return labGate(...given); } }))).code, 'LIBRARY_FILE_EXISTS');
  assert.deepEqual([fs.readFileSync(it.file, 'utf8'), it.left(), it.views()], ['mine', ['library.p8lx'], []]);
  // At the very last: what came stays all the same, and the charts count as seen.
  fs.rmSync(it.file);
  const late = (store, given) => labGate(store, { ...given, deliver() { fs.writeFileSync(it.file, 'mine'); given.deliver(); } });
  assert.equal((await errorOf(it.take({ gate: late }))).code, 'LIBRARY_FILE_EXISTS');
  assert.deepEqual([fs.readFileSync(it.file, 'utf8'), it.left(), it.views()], ['mine', ['library.p8lx'], keysOf([...BASE, ICM])]);
});

test('a file that is cut short as it is written is taken away again, and its views stay on record', async (t) => {
  const it = setting();
  const write = fs.writeFileSync;
  let cut = 0;
  t.mock.method(fs, 'writeFileSync', (at, bytes, ...how) => {
    if (typeof at !== 'number' || !Buffer.isBuffer(bytes) || bytes.toString('latin1', 0, 4) !== 'P8LX') return write(at, bytes, ...how);
    cut += 1;
    write(at, bytes.subarray(0, 900));
    assert.deepEqual(it.left(), ['library.p8lx']);
    throw Object.assign(new Error('no space'), { code: 'ENOSPC' });
  });
  assert.equal((await errorOf(it.take())).code, 'LIBRARY_FILE_NOT_WRITTEN');
  assert.deepEqual([cut, it.left(), it.views()], [1, [], keysOf([...BASE, ICM])]);
});

test('nothing is put into the store, by whatever name it is called', async () => {
  const it = setting();
  const training = path.join(it.store, '.training');
  const places = [path.join(it.store, 'library.p8lx'), path.join(training, 'library.p8lx')];
  fs.mkdirSync(path.join(it.store, 'deep', 'er'), { recursive: true });
  places.push(path.join(it.store, 'deep', 'er', 'library.p8lx'));
  // (Nor into the library's own folder, where the last of these names would be taken for an imported file's.)
  fs.mkdirSync(path.join(it.dir, 'v1', 'imports'));
  places.push(path.join(it.dir, 'mine.p8lx'), path.join(it.dir, 'v1', 'items', ICM.hash.slice(0, 2), 'mine.p8lx'), path.join(it.dir, 'v1', 'imports', `${ICM.hash}.p8lx`));
  if (process.platform !== 'win32') { fs.symlinkSync(training, path.join(it.out, 'link')); fs.symlinkSync(it.store, path.join(it.out, 'side')); places.push(path.join(it.out, 'link', 'library.p8lx'), `${it.out}/link/../library.p8lx`, `${it.out}/side/../library/mine.p8lx`); }
  for (const file of places) assert.equal((await errorOf(it.take({ file }))).code, 'LIBRARY_FILE_IN_STORE', file);
  assert.deepEqual([it.views(), fs.readdirSync(training).filter((name) => /p8lx|session|exposures/.test(name)), fs.existsSync(places[0])], [[], [], false]);
  // Beside it is not in it.
  const beside = `${it.store}.p8lx`;
  assert.equal((await it.take({ file: beside })).items, 3);
  assert.ok(fs.existsSync(beside));
});

test('the path is taken as the system takes it: from the folder the command is in, and up from where a link leads', async () => {
  const it = setting();
  await inFolder(path.dirname(it.out), () => filesLines('export', ['all', path.join(path.basename(it.out), 'library.p8lx'), it.store], { dir: it.dir }));
  await inFolder(it.out, () => it.take({ file: 'here.p8lx' }));
  assert.deepEqual(it.left().sort(), ['here.p8lx', 'library.p8lx']);
  if (process.platform === 'win32') return;
  const far = path.join(root, 'far', 'sub');
  fs.mkdirSync(far, { recursive: true });
  fs.symlinkSync(far, path.join(it.out, 'link'));
  await filesLines('export', ['all', `${it.out}/link/../up.p8lx`, it.store], { dir: it.dir });
  assert.deepEqual([fs.readdirSync(path.join(root, 'far')).sort(), it.left().sort()], [['sub', 'up.p8lx'], ['here.p8lx', 'library.p8lx', 'link']]);
  // (Here a name may have in it what parts folders elsewhere, where a whole path is one that is taken.)
  await it.take({ file: `${it.out}/C:\\far\\one.p8lx` });
  assert.ok(it.left().includes('C:\\far\\one.p8lx'));
});

test('the store is the one the system finds by that name: its gate is asked, its views are recorded, and nothing is put into it', { skip: process.platform === 'win32' }, async () => {
  const it = setting();
  const [near, far] = ['near', 'far-off'].map((name) => path.join(root, name));
  for (const folder of [path.join(near, 'store', '.training'), path.join(far, 'store', '.training'), path.join(far, 'side')]) fs.mkdirSync(folder, { recursive: true });
  fs.symlinkSync(path.join(far, 'side'), path.join(near, 'link'));
  const storeDir = `${near}/link/../store`;
  const run = path.join(far, 'store', '.training', 'drill-session.json');
  fs.writeFileSync(run, JSON.stringify(openRun()));
  assert.equal((await errorOf(it.take({ storeDir }))).code, 'GRID_LOCKED');
  fs.unlinkSync(run);
  assert.equal((await errorOf(it.take({ storeDir, file: path.join(far, 'store', 'library.p8lx') }))).code, 'LIBRARY_FILE_IN_STORE');
  const inside = (store) => fs.readdirSync(path.join(store, 'store', '.training')).filter((name) => name.startsWith('grid-exposure'));
  assert.deepEqual([it.left(), inside(near), inside(far)], [[], [], []]);
  await it.take({ storeDir });
  assert.deepEqual([it.left(), inside(near), inside(far).length > 0], [['library.p8lx'], [], true]);
});

test('a library’s file is called one: what ends otherwise, as a folder does or in a stream of another file, is refused wherever it is', async () => {
  const it = setting();
  // (A colon parts a file from a stream of it on Windows: that name would put the library into the folder `study`, which may be the store.)
  for (const name of ['new', 'new/', 'new\\', 'library.p8lx/', 'library.p8lx\\', 'library.p8lx2', 'library-p8lx', 'drill-session.json', '.p8lx', 'new\\.p8lx', 'study:backup.p8lx', 'study:.p8lx', 'library.p8lx:more']) {
    assert.equal((await errorOf(it.take({ file: `${it.out}/${name}` }))).code, 'LIBRARY_FILE_NAME', name);
  }
  for (const file of ['', '\\\\nas\\backups', 'C:library.p8lx', 'C:\\study:backup.p8lx']) assert.equal((await errorOf(it.take({ file }))).code, 'LIBRARY_FILE_NAME', file);
  assert.deepEqual([it.left(), it.views()], [[], []]);
  for (const name of ['A b.1.P8LX', 'a.p8lx']) await it.take({ file: `${it.out}/${name}` });
  assert.deepEqual(it.left().sort(), ['A b.1.P8LX', 'a.p8lx']);
});

test('a place where no file can be put is said to be that, and nothing is left there', async () => {
  const it = setting();
  const plain = path.join(root, 'plain');
  fs.writeFileSync(plain, 'mine');
  for (const file of [path.join(it.out, 'nothing', 'library.p8lx'), path.join(plain, 'library.p8lx')]) assert.equal((await errorOf(it.take({ file }))).code, 'LIBRARY_FILE_NOT_WRITTEN', file);
  assert.deepEqual([it.left(), it.views(), fs.readFileSync(plain, 'utf8')], [[], [], 'mine']);
  // A folder that goes before the file is made: what it was to hold counts as seen by then.
  const gone = (...given) => { fs.rmdirSync(it.out); return labGate(...given); };
  assert.equal((await errorOf(it.take({ gate: gone }))).code, 'LIBRARY_FILE_NOT_WRITTEN');
  assert.deepEqual([fs.existsSync(it.out), it.views()], [false, keysOf([...BASE, ICM])]);
});

test('what cannot be handed out is refused before anything is written', async () => {
  const it = setting();
  for (const bundle of ['', 'All', undefined, 'base ']) assert.equal((await errorOf(it.take({ bundle }))).code, 'LIBRARY_NO_BUNDLE', String(bundle));
  const bare = path.join(root, 'no-store');
  fs.mkdirSync(bare);
  const file = path.join(root, 'no-folder');
  fs.mkdirSync(file);
  fs.writeFileSync(path.join(file, '.training'), 'a file of that name');
  for (const storeDir of [bare, file, path.join(bare, 'nothing')]) assert.equal((await errorOf(it.take({ storeDir }))).code, 'LIBRARY_NO_STORE', storeDir);
  const near = await inFolder(path.dirname(it.store), () => errorOf(it.take({ storeDir: path.basename(it.store) })));
  assert.equal(near.code, 'LIBRARY_NO_STORE', 'a store is named by its whole path');
  assert.deepEqual(fs.readdirSync(bare), [], 'a folder that is no store stays as it was');
  assert.equal((await errorOf(it.take({ dir: path.join(it.store, 'library') }))).code, 'LIBRARY_NO_STORE');
  assert.equal((await errorOf(it.take({ bundle: 'standard-20' }))).code, 'LIBRARY_EMPTY');
  assert.deepEqual([it.left(), it.views()], [[], []]);
});

test('an import takes a file whole or not at all, and makes no room for it', async () => {
  const it = setting();
  await it.take();
  const bytes = fs.readFileSync(it.file);
  const into = setting({ items: [ICM] });
  const from = (name, content) => { const file = path.join(into.out, name); fs.writeFileSync(file, content); return file; };
  const refused = async (file, store = into.library) => { const { code, why } = await errorOf(() => importLibrary({ file, store })); return [code, why]; };
  const damaged = Buffer.from(bytes);
  damaged[bytes.length >> 1] ^= 1;
  assert.deepEqual(await refused(from('damaged', damaged)), ['LIBRARY_FILE_INVALID', 'sum']);
  assert.deepEqual(await refused(from('text', 'not one of these at all, though it is long enough to be')), ['LIBRARY_FILE_INVALID', 'form']);
  // One item of a spot this library has not: small enough to be solved in a test, and in no bundle.
  const alien = presetItem();
  const strange = from('alien', packItems([...CONTENTS, [alien.hash, madeUpItem(alien)]]));
  assert.deepEqual(await refused(strange), ['LIBRARY_FILE_INVALID', 'unknown']);
  assert.equal((await errorOf(() => checkFile({ file: strange }))).why, 'unknown', 'and looking at it says so too');
  assert.deepEqual(await refused(path.join(into.out, 'nothing')), ['LIBRARY_FILE_UNREADABLE', undefined]);
  assert.deepEqual(await refused(into.out), ['LIBRARY_FILE_UNREADABLE', undefined]);
  const large = from('large', '');
  fs.truncateSync(large, PACK_LIMITS.bytes + 1);
  assert.deepEqual(await refused(large), ['LIBRARY_FILE_UNREADABLE', undefined]);
  if (process.platform !== 'win32') { fs.symlinkSync(it.file, path.join(into.out, 'link')); assert.deepEqual(await refused(path.join(into.out, 'link')), ['LIBRARY_FILE_UNREADABLE', undefined]); }
  // No room: nothing goes for it, whatever was written longest ago.
  const asked = [];
  assert.deepEqual(await refused(it.file, { ...into.library, makeRoom: (wanted) => { asked.push([wanted.incoming, wanted.keep.has(ICM.hash), wanted.keep.has(undefined)]); return into.library.makeRoom({ ...wanted, maxBytes: bytes.length }); } }), ['LIBRARY_FULL', undefined]);
  assert.deepEqual(asked, [[bytes.length, true, true]]);
  assert.deepEqual(await refused(it.file, { ...into.library, keepImport: () => null }), ['LIBRARY_NOT_WRITTEN', undefined]);
  assert.deepEqual([into.library.imports(), into.library.read(ICM.hash)], [[], CONTENTS.get(ICM.hash)], 'what was there is as it was');
  importLibrary({ file: it.file, store: into.library });
  assert.equal(into.library.imports().length, 1);
  // The same again needs no room, in a library that has none left.
  const full = { ...into.library, makeRoom: (wanted) => into.library.makeRoom({ ...wanted, maxBytes: into.library.used().bytes }) };
  assert.deepEqual(importLibrary({ file: it.file, store: full }), { id: packId(bytes), items: 3 });
});

test('verify says what is whole and what is not, of the items and of every imported file, and changes nothing', async () => {
  const it = setting();
  await it.take();
  const { id } = importLibrary({ file: it.file, store: it.library });
  assert.deepEqual(verifyLibrary({ store: it.library }), { items: 3, whole: 3, imports: [{ id, items: 3, whole: true, same: 3, other: 0 }] });
  const itemFile = path.join(it.dir, 'v1', 'items', ICM.hash.slice(0, 2), `${ICM.hash}.bin`);
  const packFile = path.join(it.dir, 'v1', 'imports', `${id}.p8lx`);
  for (const file of [itemFile, packFile]) { const bytes = fs.readFileSync(file); bytes[200] ^= 1; fs.writeFileSync(file, bytes); }
  // One that is whole by its name and sum, and that no import would have taken.
  const alien = presetItem();
  const other = it.library.keepImport(packItems([[alien.hash, madeUpItem(alien)]]));
  const said = verifyLibrary({ store: it.library });
  assert.deepEqual([said.items, said.whole, new Map(said.imports.map((one) => [one.id, one]))], [3, 2, new Map([id, other].map((one) => [one, { id: one, whole: false, items: 0, same: 0, other: 0 }]))]);
  assert.deepEqual([fs.existsSync(itemFile), fs.existsSync(packFile)], [true, true]);
  assert.equal(checkFile({ file: it.file }), 3);
  assert.equal((await errorOf(() => checkFile({ file: itemFile }))).code, 'LIBRARY_FILE_INVALID');
  assert.equal((await errorOf(() => checkFile({ file: it.out }))).code, 'LIBRARY_FILE_UNREADABLE');
});

test('verify holds an imported file to what this machine solved itself, number for number', async () => {
  const it = setting({ items: [BASE[0], ICM] });
  // Another machine's: one item the same, one with other numbers, one this machine has not solved.
  const theirs = [[BASE[0].hash, CONTENTS.get(BASE[0].hash)], [BASE[1].hash, CONTENTS.get(BASE[1].hash)], [ICM.hash, madeUpItem(ICM, { seed: 99 })]];
  const id = it.library.keepImport(packItems(theirs));
  assert.deepEqual((verifyLibrary({ store: it.library })).imports, [{ id, items: 3, whole: true, same: 1, other: 1 }]);
  // And the two the other way round.
  const turned = setting({ items: [] });
  turned.library.write(ICM.hash, theirs[2][1]);
  const back = turned.library.keepImport(packItems([[ICM.hash, CONTENTS.get(ICM.hash)]]));
  assert.deepEqual(verifyLibrary({ store: turned.library }).imports, [{ id: back, items: 1, whole: true, same: 0, other: 1 }]);
  // The same mixes and values, and only how the solve ended is another.
  for (const end of [{ gapShare: 0.0027 }, { iterations: 140 }]) {
    const one = setting({ items: [ICM] });
    const other = madeUpItem(ICM, { seed: 3, ...end });
    assert.deepEqual(other.nodes, CONTENTS.get(ICM.hash).nodes);
    one.library.keepImport(packItems([[ICM.hash, other]]));
    assert.deepEqual(verifyLibrary({ store: one.library }).imports.map(({ same, other: odd }) => [same, odd]), [[0, 1]], JSON.stringify(end));
  }
  const said = async () => (await filesLines('verify', [], { dir: it.dir }))[1];
  assert.equal(await said(), `가져온 파일 ${id.slice(0, 12)}: 항목 3개가 모두 온전합니다. 이 컴퓨터도 푼 2개 가운데 1개의 값이 같습니다. 다른 1개는 어느 쪽인가 틀렸습니다.`);
  // An item of its own that is broken is nothing to hold it to.
  for (const { hash } of [BASE[0], ICM]) fs.writeFileSync(path.join(it.dir, 'v1', 'items', hash.slice(0, 2), `${hash}.bin`), 'x');
  assert.equal(await said(), `가져온 파일 ${id.slice(0, 12)}: 항목 3개가 모두 온전합니다. 이 컴퓨터도 푼 항목이 없어 값을 견주지 못했습니다.`);
});

test('of several imported files each is told by itself', async () => {
  const it = setting({ items: [...BASE, ICM] });
  const own = (item) => [item.hash, CONTENTS.get(item.hash)];
  const odd = (item) => [item.hash, madeUpItem(item, { seed: 99 })];
  const files = [[own(BASE[0]), own(BASE[1]), odd(ICM)], [own(FAR)], [own(BASE[0])], [odd(BASE[0]), odd(BASE[1])], [own(ICM)]].map((items) => it.library.keepImport(packItems(items)));
  const place = (id) => path.join(it.dir, 'v1', 'imports', `${id}.p8lx`);
  fs.writeFileSync(place(files[4]), 'x');
  // (The latest comes first.)
  files.forEach((id, k) => fs.utimesSync(place(id), 1000 - k, 1000 - k));
  assert.deepEqual(verifyLibrary({ store: it.library }).imports, [[3, 2, 1], [1, 0, 0], [1, 1, 0], [2, 0, 2], null].map((of, k) => (of === null ? { id: files[k], whole: false, items: 0, same: 0, other: 0 } : { id: files[k], whole: true, items: of[0], same: of[1], other: of[2] })));
  assert.deepEqual((await filesLines('verify', [], { dir: it.dir })).slice(1), [
    '항목 3개가 모두 온전합니다. 이 컴퓨터도 푼 3개 가운데 2개의 값이 같습니다. 다른 1개는 어느 쪽인가 틀렸습니다.',
    '항목 1개가 모두 온전합니다. 이 컴퓨터도 푼 항목이 없어 값을 견주지 못했습니다.',
    '항목 1개가 모두 온전합니다. 이 컴퓨터도 푼 1개 가운데 1개의 값이 같습니다.',
    '항목 2개가 모두 온전합니다. 이 컴퓨터도 푼 2개 가운데 0개의 값이 같습니다. 다른 2개는 어느 쪽인가 틀렸습니다.',
    '온전하지 않아 쓰지 않습니다.'].map((said, k) => `가져온 파일 ${files[k].slice(0, 12)}: ${said}`));
});

test('the command line in words: what was handed out and taken, what is whole, and every refusal', async () => {
  const it = setting();
  const lines = async (...args) => (await filesLines(args[0], args.slice(1), { dir: it.dir })).join('\n');
  assert.match(await lines('export', 'all', it.file, it.store), /^항목 3개를 내보냈습니다\(0\.\dMB\).*차트를 본 것으로 기록했습니다\.$/);
  assert.equal(await lines('verify', it.file), '항목 3개가 모두 온전합니다. 값이 맞는지는 다시 풀어 보아야 압니다.');
  assert.match(await lines('import', it.file), /^항목 3개가 든 파일을 가져왔습니다.*섞지 않습니다\.\n형식과 해시만 확인했습니다/);
  const id = packId(fs.readFileSync(it.file));
  assert.equal(await lines('verify'), `푼 항목: 파일 3개 가운데 3개가 온전합니다.\n가져온 파일 ${id.slice(0, 12)}: 항목 3개가 모두 온전합니다. 이 컴퓨터도 푼 3개 가운데 3개의 값이 같습니다.`);
  assert.match((await statusLines({ dir: it.dir }))[1], /푼 항목 3개, 가져온 파일 1개/);
  fs.writeFileSync(path.join(it.dir, 'v1', 'items', ICM.hash.slice(0, 2), `${ICM.hash}.bin`), 'x');
  fs.writeFileSync(path.join(it.dir, 'v1', 'imports', `${id}.p8lx`), 'x');
  assert.equal(await lines('verify'), `푼 항목: 파일 3개 가운데 2개가 온전합니다. 1개는 손상되었거나 다른 버전의 것이라 쓰지 않습니다.\n가져온 파일 ${id.slice(0, 12)}: 온전하지 않아 쓰지 않습니다.`);
  // (A relative path is where the command is given.)
  const text = path.join(it.out, 'text');
  fs.writeFileSync(text, 'x'.repeat(100));
  const said = [];
  const second = path.join(it.out, 'second.p8lx');
  for (const args of [['export', 'all', it.file, it.store], ['export', 'none', second, it.store], ['export', 'all', second, it.out], ['export', 'standard-20', second, it.store], ['import', it.out], ['import', text], ['verify', text]]) said.push(faultLine(await errorOf(lines(...args))));
  assert.match(said[0], /이미 있습니다/); assert.match(said[1], /그런 묶음이 없습니다/); assert.match(said[2], /절대 경로/); assert.match(said[3], /푼 것이 없습니다/); assert.match(said[4], /읽을 수 없습니다/);
  assert.equal(said[5], '받지 않았습니다: 이 프로그램의 라이브러리 파일이 아닙니다.');
  assert.equal(said[6], said[5]);
  assert.equal(faultLine(Object.assign(new Error(''), { code: 'LIBRARY_FILE_INVALID', why: 'content', item: 7 })), '받지 않았습니다: 7번째 항목 — 항목이 온전하지 않습니다.');
  assert.match(faultLine(await errorOf(lines('export', 'all', path.join(it.out, 'nothing', 'library.p8lx'), it.store))), /그 자리에 파일을 쓰지 못했습니다/);
  const codes = ['LIBRARY_FULL', 'LIBRARY_NOT_WRITTEN', 'LIBRARY_FILE_NOT_WRITTEN', 'LIBRARY_FILE_IN_STORE', 'LIBRARY_FILE_NAME', 'GRID_LOCKED', 'STUDY_BUSY', 'LOCKED'].map((code) => faultLine(Object.assign(new Error(''), { code })));
  assert.equal(new Set(codes).size, 8);
  for (const odd of [new TypeError('a fault of the program'), Object.assign(new Error('no'), { code: 'toString' })]) assert.throws(() => faultLine(odd), odd);
});

test('the command as it is run: what it says is its output, and a refusal goes where errors do, with an end of its own', async () => {
  const it = setting();
  await it.take();
  const text = path.join(it.out, 'text');
  fs.writeFileSync(text, 'x'.repeat(100));
  // (Its account lives in a folder of this test: nothing here comes near the library of whoever runs it.)
  const home = `import os from 'node:os'; os.userInfo = () => (${JSON.stringify({ homedir: path.join(it.out, 'home') })});`;
  const run = (...args) => { const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', `data:text/javascript;base64,${Buffer.from(home).toString('base64')}`, fileURLToPath(new URL('../tools/solver-library.js', import.meta.url)), ...args], childSpawnOptions({ encoding: 'utf8', timeout: 60_000 })); return [status, stdout, stderr]; };
  assert.deepEqual(run('verify', it.file), [0, '항목 3개가 모두 온전합니다. 값이 맞는지는 다시 풀어 보아야 압니다.\n', '']);
  assert.deepEqual(run('verify', text), [1, '', '받지 않았습니다: 이 프로그램의 라이브러리 파일이 아닙니다.\n']);
  // (Each with as few words as it takes.)
  assert.deepEqual(run('verify'), [0, '푼 항목: 파일 0개 가운데 0개가 온전합니다.\n', '']);
  assert.deepEqual(run('import', text), [1, '', '받지 않았습니다: 이 프로그램의 라이브러리 파일이 아닙니다.\n']);
  const [end, out, said] = run('export', 'none', path.join(it.out, 'new'), it.store);
  assert.deepEqual([end, out], [1, '']);
  assert.match(said, /^그런 묶음이 없습니다/);
  assert.equal(run('import', it.file)[0], 0);
  assert.match(run('verify')[1], /0개 가운데 0개가 온전합니다\.\n가져온 파일 [0-9a-f]{12}: 항목 3개가 모두 온전합니다/);
  const [status, , usage] = run('verify', text, text);
  assert.equal(status, 2);
  for (const command of ['plan', 'status', 'verify [<file>]', 'flop-sets', "export <bundle | all> <file>.p8lx '/abs/store'", 'import <file>']) assert.ok(usage.includes(command), command);
});
