// What the solver lab does with the precomputed library (#577): what it says there is, the one batch, and what it reads for a report.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { labChart } from '../tools/drill-cli.js';
import { createLibraryLab } from '../tools/library-lab.js';
import { packId, packItems } from '../tools/library-pack.js';
import { createLibraryStore } from '../tools/library-store.js';
import { FLOP_SETS } from '../training/solver/library/flop-sets.js';
import { BUNDLES, CONFIGS, bundleItems, bundleOf, bundleReference, configOf, configSpot } from '../training/solver/library/grid.js';
import { encodeItem, flopLines, itemHash, itemSpec } from '../training/solver/library/item.js';
import { nodeValue, saidValue, valueWidths } from '../training/solver/library/report.js';
import { presetSpot } from '../training/solver/presets.js';
import { HAND_CLASS_INDEX } from '../shared/poker-eval.js';
import { madeUpItem, packFile } from './helpers/library-item.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const ICM = bundleItems(bundleOf('icm-20'), labChart); // 49 items of one configuration
const CONFIG = 'btn-bb-srp-20-light-icm';
const RUNNING = { state: 'running', code: null, waiting: null, done: 0, solved: 0, total: 9, skipped: [], failed: 0, leftMs: 5, basis: 'reference', solving: true };

/** A lab on a folder of its own, with a batch that does what the test says. */
function lab(t, options = {}) {
  const dir = path.join(createOwnedTempDir('library-lab'), 'library');
  const store = { ...createLibraryStore({ dir }), blind: null }; // `blind`: an item whose content cannot be read any more
  const at = { now: 0, same: true, begun: [], reads: 0, status: { ...RUNNING }, told: [] };
  const counted = { ...store, read: (hash) => { at.reads += 1; return hash === store.blind ? null : store.read(hash); } };
  const made = createLibraryLab({ store: counted, place: 'the place', playing: 'playing', measuring: 'measuring', codeSame: () => at.same, chartOf: labChart, now: () => at.now,
    start: (given) => { at.begun.push(given); return { status: () => at.status, wanted: () => at.told.push('wanted'), stop: async () => { at.told.push('stop'); } }; }, ...options });
  t.after(() => made.close());
  at.files = counted;
  return { at, store, lab: made, fileOf: (hash) => path.join(dir, 'v1', 'items', hash.slice(0, 2), `${hash}.bin`), packOf: (id) => path.join(dir, 'v1', 'imports', `${id}.p8lx`), put: (items) => { for (const item of items) assert.ok(store.write(item.hash, madeUpItem(item))); } };
}
const settled = async (one) => { for (let i = 0; i < 5000; i += 1) { const said = one.overview(); if (!said.checking) return said; await new Promise(setImmediate); } throw new Error('it never settles'); };
const of = (said, list, id) => said[list].find((one) => one.id === id);
const near = (value, wanted, slack) => assert.ok(Math.abs(value - wanted) <= slack, `${value} is not ${wanted}`);

test('what there is: the items that were read and are whole, by bundle and by set', async (t) => {
  const { lab: one, put, at } = lab(t);
  assert.deepEqual([of(one.overview(), 'bundles', 'icm-20').have, one.overview().checking, at.reads], [0, false, 0], 'nothing there, nothing to read');
  put(ICM.slice(0, 26));
  const first = one.overview();
  assert.equal(first.checking, true, 'said to be there only once it was read');
  assert.equal(of(first, 'bundles', 'icm-20').have, 0);
  const said = await settled(one);
  assert.deepEqual([of(said, 'bundles', 'icm-20').have, of(said, 'bundles', 'icm-20').total, of(said, 'bundles', 'base').have], [26, 49, 0]);
  assert.deepEqual(of(said, 'configs', CONFIG).have, { 25: 25, 49: 26, 95: 26 });
  assert.deepEqual(said.bundles.map(({ id }) => id), BUNDLES.map(({ id }) => id));
  assert.equal(said.run, null);
  const reads = at.reads;
  one.overview();
  await new Promise(setImmediate);
  assert.equal(at.reads, reads, 'a file is read once');
});

test('each bundle and each configuration goes by its own name, there and where something of it is read', (t) => {
  const { lab: one, put } = lab(t);
  const { bundles, configs } = one.overview();
  assert.deepEqual(bundles.map(({ name, after, hours, total }) => ({ name, after, hours, total })), BUNDLES.map((bundle) => ({ name: bundle.name, after: bundle.after, hours: bundleReference(bundle).hours, total: bundleItems(bundle, labChart).length })));
  assert.deepEqual(configs.map(({ id, name, depth }) => ({ id, name, depth })), CONFIGS.map(({ id, name, depth }) => ({ id, name, depth })));
  const items = [ICM[0], ...bundleItems(bundleOf('base'), labChart).filter(({ config }, at, all) => all.findIndex((other) => other.config === config) === at).slice(0, 3)];
  put(items);
  for (const item of items) {
    const { config } = one.flop(item.config, item.flop);
    const { id, name, depth, tree, icm } = configOf(item.config);
    assert.deepEqual([config.id, config.name, config.depth, config.tree, config.icm, config.pot], [id, name, depth, tree, icm !== null, item.spec.spot.pot]);
  }
});

test('every address is counted before anything is said, with a turn for others after each configuration and each bundle', async (t) => {
  let asked = 0;
  const steps = [];
  const { lab: one } = lab(t, { chartOf: (...given) => { asked += 1; return labChart(...given); }, yieldTurn: async () => { steps.push(asked); asked = 0; } });
  await one.prepare();
  assert.equal(steps.length, CONFIGS.length + BUNDLES.length);
  assert.ok(Math.max(...steps) < steps.reduce((sum, count) => sum + count, 0) / 2, steps.join());
  one.overview();
  assert.equal(asked, 0, 'nothing is counted twice');
});

test('a file that changed is read again, and one that is broken is not there', async (t) => {
  const { lab: one, put, fileOf } = lab(t);
  put(ICM.slice(0, 3));
  assert.equal(of(await settled(one), 'bundles', 'icm-20').have, 3);
  const [broken, linked] = ICM.map(({ hash }) => fileOf(hash));
  const bytes = fs.readFileSync(broken);
  bytes[bytes.length - 1] ^= 1;
  fs.writeFileSync(broken, bytes);
  assert.equal(one.overview().checking, true);
  assert.equal(of(await settled(one), 'bundles', 'icm-20').have, 2);
  // A second name for it, elsewhere, as a backup may make one: it is what it was.
  fs.linkSync(linked, path.join(path.dirname(path.dirname(path.dirname(path.dirname(linked)))), 'other.bin'));
  assert.equal(of(await settled(one), 'bundles', 'icm-20').have, 2);
  fs.unlinkSync(fileOf(ICM[2].hash));
  assert.deepEqual([of(one.overview(), 'bundles', 'icm-20').have, one.overview().checking], [1, false], 'one that is gone is not looked for');
  // (Whatever its records say now: a file that was put back may be older.)
  for (const [was, is] of [['b', 'a'], ['a', 'b']]) {
    const file = { stamp: was, content: madeUpItem(ICM[0]) };
    const mine = (hash) => hash === ICM[0].hash;
    const files = createLibraryStore({ dir: path.join(createOwnedTempDir('library-lab-stamp'), 'library') });
    const { lab: two } = lab(t, { store: { ...files, read: (hash) => (mine(hash) ? file.content : null), stamp: (hash) => (mine(hash) ? file.stamp : null) } });
    assert.equal(of(await settled(two), 'bundles', 'icm-20').have, 1);
    Object.assign(file, { stamp: is, content: null });
    assert.deepEqual([two.overview().checking, of(await settled(two), 'bundles', 'icm-20').have], [true, 0], `${was} then ${is}`);
  }
});

test('a file another service replaces just as it was read is read again, whatever was found', async (t) => {
  for (const [first, then] of [[null, madeUpItem(ICM[0])], [madeUpItem(ICM[0]), null]]) {
    const file = { stamp: 'as it was', content: first };
    const files = createLibraryStore({ dir: path.join(createOwnedTempDir('library-lab-replaced'), 'library') });
    const read = () => { const { content } = file; Object.assign(file, { stamp: 'replaced', content: then }); return content; };
    const mine = (hash) => hash === ICM[0].hash;
    const { lab: one } = lab(t, { store: { ...files, read: (hash) => (mine(hash) ? read() : null), stamp: (hash) => (mine(hash) ? file.stamp : null) } });
    assert.equal(of(await settled(one), 'bundles', 'icm-20').have, then === null ? 0 : 1);
  }
});

test('nothing is asked of the system below a folder of the library that is no folder', () => {
  const dir = path.join(createOwnedTempDir('library-stamp-link'), 'library');
  const [{ hash }] = ICM;
  assert.ok(createLibraryStore({ dir }).write(hash, madeUpItem(ICM[0])));
  const levels = [dir, path.join(dir, 'v1'), path.join(dir, 'v1', 'items'), path.join(dir, 'v1', 'items', hash.slice(0, 2))];
  for (const link of levels) {
    const asked = [];
    const fsApi = { ...fs, lstatSync: (file, ...more) => { asked.push(file); return file === link ? { isDirectory: () => false, isSymbolicLink: () => true } : fs.lstatSync(file, ...more); } };
    assert.equal(createLibraryStore({ dir, fsApi }).stamp(hash), null, link);
    assert.deepEqual([asked.includes(link), asked.filter((file) => file.startsWith(link + path.sep))], [true, []]);
  }
});

test('a file is another by any one record of it, and there is none of what is no address', () => {
  const dir = path.join(createOwnedTempDir('library-stamp'), 'library');
  const files = createLibraryStore({ dir });
  const [{ hash }] = ICM;
  assert.equal(files.stamp(hash), null);
  assert.ok(files.write(hash, madeUpItem(ICM[0])));
  const now = files.stamp(hash);
  assert.equal(typeof now, 'string');
  assert.equal(files.stamp(hash), now);
  for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
    const fsApi = { ...fs, lstatSync: (...args) => { const stat = fs.lstatSync(...args); stat[field] += 1n; return stat; } };
    assert.notEqual(createLibraryStore({ dir, fsApi }).stamp(hash), now, field);
  }
  for (const bad of [null, undefined, '', hash.toUpperCase(), `${hash}0`, `../${hash}`]) assert.equal(files.stamp(bad), null, String(bad));
});

test('what a report found broken is not said to be there, though the file looks as it did', async (t) => {
  const { lab: one, put, store } = lab(t);
  put(ICM);
  assert.equal(of(await settled(one), 'configs', CONFIG).have[49], 49);
  store.blind = ICM[30].hash;
  assert.equal((await one.report(CONFIG)).report.set, 'fs1-25');
  assert.equal(of(await settled(one), 'configs', CONFIG).have[49], 48);
});

test('the batch: one at a time, of the code the service started with, by what the lab gives it', async (t) => {
  const { lab: one, at } = lab(t);
  assert.throws(() => one.ready('nothing'), { code: 'LAB_SPEC_INVALID' });
  assert.equal(one.ready('icm-20'), null);
  const run = one.begin('icm-20');
  assert.deepEqual(run, { bundle: 'icm-20', state: 'running', code: null, waiting: null, done: 0, total: 9, failed: 0, leftMs: 5, basis: 'reference', skipped: [] });
  const [given] = at.begun;
  assert.deepEqual([given.items.map(({ hash }) => hash), given.place, given.playing, given.measuring], [ICM.map(({ hash }) => hash), 'the place', 'playing', 'measuring']);
  assert.deepEqual(one.ready('icm-20'), run, 'the same one again is that run');
  at.status = { ...RUNNING, leftMs: 7, basis: 'measured' };
  assert.deepEqual([one.overview().run, one.ready('icm-20')], Array(2).fill({ ...run, leftMs: 7, basis: 'measured' }), 'how long it will take, and what that is reckoned from');
  assert.throws(() => one.ready('base'), { code: 'LIBRARY_BUSY' });
  at.status = { ...RUNNING, state: 'waiting', waiting: 'game', solving: false };
  assert.throws(() => one.ready('base'), { code: 'LIBRARY_BUSY' });
  at.same = false;
  assert.equal(one.ready('icm-20').state, 'waiting', 'a run looks at the code by itself');
  for (const state of ['done', 'stopped', 'failed']) {
    at.status = { ...RUNNING, state, solving: false };
    assert.throws(() => one.ready('base'), { code: 'LIBRARY_CODE_CHANGED' });
  }
  at.same = true;
  assert.equal(one.ready('base'), null);
  one.wanted(); one.stop();
  assert.deepEqual(at.told, ['wanted', 'stop']);
  // Another bundle is begun as itself, and told of by its own numbers.
  at.status = { ...RUNNING, state: 'failed', code: 'DISK', waiting: 'locked', done: 31, total: 735, failed: 2 };
  assert.deepEqual(one.begin('base'), { bundle: 'base', state: 'failed', code: 'DISK', waiting: 'locked', done: 31, total: 735, failed: 2, leftMs: 5, basis: 'reference', skipped: [] });
  assert.deepEqual(at.begun[1].items.map(({ hash }) => hash), bundleItems(bundleOf('base'), labChart).map(({ hash }) => hash));
  one.close();
  assert.deepEqual(at.told, ['wanted', 'stop', 'stop'], 'a lab that is closed ends it');
  // Stopped once it has ended, not when it was told.
  let end;
  const { lab: two } = lab(t, { start: () => ({ status: () => ({ ...RUNNING }), wanted() {}, stop: () => new Promise((resolve) => { end = resolve; }) }) });
  two.begin('icm-20');
  let over = false;
  const stopping = two.stop().then(() => { over = true; });
  await new Promise(setImmediate);
  assert.equal(over, false);
  end();
  await stopping;
});

test('what was passed over is told in gibibytes', (t) => {
  const { lab: one, at } = lab(t);
  one.begin('icm-20');
  at.status = { ...RUNNING, skipped: [{ config: CONFIG, items: 3, needed: 3.66 * 1024 ** 3, limit: 3.2 * 1024 ** 3 }, { config: 'another', items: 1, needed: 80 * 1024 ** 3, limit: 64 * 1024 ** 3 }] };
  assert.deepEqual(one.run().skipped, [{ config: CONFIG, items: 3, needGiB: 3.7, limitGiB: 3.2 }, { config: 'another', items: 1, needGiB: 80, limitGiB: 64 }]);
});

test('the service is needed while it solves, and for four hours of a game since then', (t) => {
  const { lab: one, at } = lab(t);
  const hour = 3600_000;
  at.now = 10 * hour;
  assert.equal(one.needed(), false);
  one.begin('icm-20');
  at.status = { ...RUNNING, state: 'waiting', waiting: 'game', solving: false };
  at.now += 4 * hour - 1;
  assert.equal(one.needed(), true, 'from the start, when it never solved');
  at.now += 1;
  assert.equal(one.needed(), false);
  at.status = { ...RUNNING };
  assert.equal(one.needed(), true);
  at.now += hour;
  for (const waiting of ['place', 'locked']) { at.status = { ...RUNNING, state: 'waiting', waiting, solving: false }; assert.equal(one.needed(), false, waiting); }
  at.status = { ...RUNNING, state: 'waiting', waiting: 'game', solving: false };
  at.now += 3 * hour - 1;
  assert.equal(one.needed(), true);
  at.now += 1;
  assert.equal(one.needed(), false, 'another reason in between does not begin it anew');
  at.now += hour;
  assert.equal(one.needed(), false, 'nor any later');
  at.status = { ...RUNNING, solving: false };
  assert.equal(one.needed(), false, 'running is not solving');
  // An item that was begun and done since this was last asked: the hours are from now.
  at.status = { ...RUNNING, state: 'waiting', waiting: 'game', solving: false, done: 1 };
  assert.equal(one.needed(), false, 'one that was there already is no work');
  at.status = { ...at.status, done: 2, solved: 1 };
  assert.equal(one.needed(), true);
  at.now += 4 * hour - 1;
  assert.equal(one.needed(), true);
  at.now += 1;
  assert.equal(one.needed(), false);
  at.status = { ...RUNNING, state: 'done', solving: false };
  assert.equal(one.needed(), false);
  // The next one has solved nothing yet, whatever the last one had.
  one.begin('icm-20');
  at.status = { ...RUNNING, state: 'waiting', waiting: 'game', solving: false };
  at.now += 4 * hour;
  assert.equal(one.needed(), false);
});

test('a report is of the largest set that is whole, and says how many flops are missing when none is', async (t) => {
  const { lab: one, put } = lab(t);
  await assert.rejects(one.report('nothing'), { code: 'LAB_SPEC_INVALID' });
  await assert.rejects(one.report(CONFIG, { most: 24 }), { code: 'LAB_SPEC_INVALID' }, 'whatever is solved');
  for (const there of [18, 24]) {
    put(ICM.slice(0, there));
    await assert.rejects(one.report(CONFIG), { code: 'LIBRARY_SET_MISSING', reason: 'flops', missing: 25 - there });
  }
  put(ICM.slice(24));
  const { config, source, report } = await one.report(CONFIG);
  assert.deepEqual([config, source, report.set], [{ id: CONFIG, name: 'BTN 대 BB 싱글레이즈 20BB light 토너먼트(ICM)', depth: 20, tree: 'light', icm: true, positions: ['BB', 'BTN'], aggressor: 1,
    pot: ICM[0].spec.spot.pot, stack: ICM[0].spec.spot.stack }, ICM[0].spec.source, 'fs1-49']);
  assert.equal((await one.report(CONFIG, { most: 25 })).report.set, 'fs1-25');
  await assert.rejects(one.report(CONFIG, { most: 24 }), { code: 'LAB_SPEC_INVALID' }, 'no set is so small, and no flop is missing');
});

test('of a file that no import would take nothing is counted or shown, whoever put it there and whenever it is asked for', async (t) => {
  // Its first 25 flops are whole and make a set. What is wrong is further on: an item that is not at its end, or one of no bundle.
  const entry = (item, seed) => [item.hash, madeUpItem(item, { seed })];
  const [last, far] = [ICM[25], bundleItems(bundleOf('base'), labChart)[0]];
  const unfinished = madeUpItem(last, { seed: 78 });
  unfinished.end = { ...unfinished.end, iterations: 120, gapShare: 3800 };
  const config = configOf(CONFIG);
  const outside = (() => {
    const offered = new Set(ICM.map(({ flop }) => flop));
    const flop = FLOP_SETS['fs1-95'].map(([name]) => name).find((name) => !offered.has(name));
    const { spec, source } = configSpot(config, flop, labChart);
    const given = itemSpec({ spec, source });
    return { flop, spec: given, hash: itemHash(given) };
  })();
  const good = ICM.slice(0, 25).map((item) => entry(item, 78));
  for (const [what, more] of [['one that is not at its end', packFile([...good, [last.hash, unfinished]].map(([hash, content]) => [hash, encodeItem(content)]).sort(([a], [b]) => (a < b ? -1 : 1)))], ['one of no bundle', packItems([...good, entry(outside, 78)])]]) {
    for (const first of ['the overview', 'a report', 'a flop']) {
      const { lab: one, store } = lab(t);
      const id = store.keepImport(more);
      const refused = { code: 'LIBRARY_IMPORT_MISSING' };
      if (first === 'the overview') assert.deepEqual((await settled(one)).imports, [], what);
      if (first !== 'a flop') await assert.rejects(one.report(CONFIG, { from: id }), refused, `${what}, ${first}`);
      assert.throws(() => one.flop(CONFIG, ICM[0].flop, { from: id }), refused, `${what}, ${first}`);
      assert.deepEqual((await settled(one)).imports, [], what);
    }
  }
  // (As it is when nothing is wrong with it.)
  const { lab: one, store } = lab(t);
  const id = store.keepImport(packItems([...good, entry(far, 78)]));
  assert.equal((await one.report(CONFIG, { from: id })).report.flops, 25);
  assert.deepEqual((await settled(one)).imports.map(({ items }) => items), [26]);
});

test('a file that came is looked at once, an item at a time with a turn for others in between, and not at all once the lab is closed', async (t) => {
  const turns = [];
  let store = null;
  const made = lab(t, { yieldTurn: () => new Promise((resolve) => { turns.push(resolve); }) });
  ({ store } = made);
  store.keepImport(packItems(ICM.slice(0, 5).map((item) => [item.hash, madeUpItem(item)])));
  const next = async () => { const go = turns.shift(); assert.ok(go, 'it waits for its turn'); go(); await new Promise(setImmediate); };
  assert.equal(made.lab.overview().checking, true);
  for (let k = 0; k < 5; k += 1) { assert.equal(made.lab.overview().imports.length, 0, String(k)); await next(); }
  await next();
  await new Promise(setImmediate);
  assert.deepEqual([turns.length, made.lab.overview().imports.map(({ items }) => items), made.lab.overview().checking], [0, [5], false]);
  // Written to without another size or time: looked at again, by its sum alone.
  const [{ id }] = store.imports();
  const at = new Date(1.7e12);
  fs.utimesSync(made.packOf(id), at, at);
  made.lab.overview();
  await next();
  assert.deepEqual([turns.length, made.lab.overview().imports.length], [0, 1]);
  // Closed while one is looked at: it ends there.
  store.keepImport(packItems(ICM.slice(0, 6).map((item) => [item.hash, madeUpItem(item)])));
  made.lab.overview();
  await next();
  made.lab.close();
  await next();
  assert.equal(turns.length, 0);
  // Closed while an item is: no file is begun.
  const other = lab(t, { yieldTurn: () => new Promise((resolve) => { turns.push(resolve); }) });
  other.put(ICM.slice(0, 1));
  other.store.keepImport(packItems([[ICM[0].hash, madeUpItem(ICM[0])]]));
  const { readImport } = other.store;
  let begun = 0;
  other.store.readImport = (given) => { begun += 1; return readImport(given); };
  other.lab.overview();
  other.lab.close();
  await next();
  assert.deepEqual([turns.length, begun], [0, 0]);
});

test('what came from elsewhere is told apart, and is a source of its own: never put together with what this machine solved', async (t) => {
  const { lab: one, put, store, packOf, at } = lab(t);
  put(ICM.slice(0, 24));
  const [base] = bundleItems(bundleOf('base'), labChart);
  const pack = packItems([...ICM.slice(10, 25), base].map((item) => [item.hash, madeUpItem(item, { seed: 77 })]));
  const whole = packItems(ICM.slice(0, 25).map((item) => [item.hash, madeUpItem(item, { seed: 78 })]));
  // (None of these is among the 25 that go first.)
  const late = packItems(ICM.slice(25, 28).map((item) => [item.hash, madeUpItem(item, { seed: 79 })]));
  const [id, wholeId, lateId] = [pack, whole, late].map((bytes) => store.keepImport(bytes));
  const first = one.overview();
  assert.deepEqual([first.imports, first.checking], [[], true], 'said to be there only once it was read');
  const said = await settled(one);
  assert.deepEqual(new Map(said.imports.map(({ id: which, items, have }) => [which, { items, have }])), new Map([
    [id, { items: 16, have: { [CONFIG]: { 25: 15, 49: 15, 95: 15 }, [base.config]: { 25: 1, 49: 1, 95: 1 } } }], [wholeId, { items: 25, have: { [CONFIG]: { 25: 25, 49: 25, 95: 25 } } }], [lateId, { items: 3, have: { [CONFIG]: { 25: 0, 49: 3, 95: 3 } } }]]));
  assert.deepEqual(said.imports.map(({ at: came }) => came), store.imports().map(({ at: came }) => came));
  // The batch and the counts of this machine know nothing of it.
  assert.deepEqual([of(said, 'bundles', 'icm-20').have, of(said, 'configs', CONFIG).have[25]], [24, 24]);
  // Each by itself: 24 here and 15 there make no set of 25, though every flop is somewhere.
  await assert.rejects(one.report(CONFIG), { code: 'LIBRARY_SET_MISSING', missing: 1 });
  await assert.rejects(one.report(CONFIG, { from: id }), { code: 'LIBRARY_SET_MISSING', missing: 10 });
  const theirs = await one.report(CONFIG, { from: wholeId });
  assert.deepEqual([theirs.from, theirs.report.set, theirs.source], [wholeId, 'fs1-25', ICM[0].spec.source]);
  put(ICM.slice(24));
  const ours = await one.report(CONFIG, { most: 25 });
  assert.equal(ours.from, null);
  assert.notDeepEqual(ours.report.rows, theirs.report.rows, 'other values at the same addresses');
  assert.deepEqual(await one.report(CONFIG, { from: wholeId }), theirs, 'and what this machine solves changes nothing of it');
  const cards = ICM[12].flop;
  assert.deepEqual([one.flop(CONFIG, cards, { from: id }).from, one.flop(CONFIG, cards).from], [id, null]);
  assert.notDeepEqual(one.flop(CONFIG, cards, { from: id }).nodes, one.flop(CONFIG, cards).nodes);
  assert.throws(() => one.flop(CONFIG, ICM[3].flop, { from: id }), { code: 'LIBRARY_ITEM_MISSING' }, 'though this machine has it');
  // A file is read once while it stays as it is; damaged, or gone, it is not there.
  const reads = [];
  const { readImport } = at.files;
  at.files.readImport = (which) => { reads.push(which); return readImport(which); };
  assert.equal(one.overview().checking, false);
  assert.deepEqual(reads, []);
  const bytes = fs.readFileSync(packOf(id));
  bytes[300] ^= 1;
  fs.writeFileSync(packOf(id), bytes);
  fs.utimesSync(packOf(id), new Date(0), new Date(0));
  assert.deepEqual((await settled(one)).imports.map(({ id: which }) => which).sort(), [wholeId, lateId].sort());
  assert.deepEqual(reads, [id]);
  for (const which of [wholeId, lateId]) fs.rmSync(packOf(which));
  assert.deepEqual([one.overview().imports, one.overview().checking], [[], false]);
  for (const from of [id, wholeId, 'f'.repeat(64), '../items', '']) {
    await assert.rejects(one.report(CONFIG, { from }), { code: 'LIBRARY_IMPORT_MISSING' });
    assert.throws(() => one.flop(CONFIG, cards, { from }), { code: 'LIBRARY_IMPORT_MISSING' });
  }
  // One that is whole by its name, and no library: it does not stop the rest from being told.
  const odd = store.keepImport(Buffer.from('whole by its name only'.repeat(9)));
  assert.equal(odd, packId(Buffer.from('whole by its name only'.repeat(9))));
  assert.deepEqual((await settled(one)).imports, []);
  await assert.rejects(one.report(CONFIG, { from: odd }), { code: 'LIBRARY_IMPORT_MISSING' });
});

test('a configuration is said with who acts first and who raised last before the flop, and what is in the pot', (t) => {
  const { lab: one, put } = lab(t);
  const wanted = { 'btn-bb-srp-20-light': [['BB', 'BTN'], 1], 'btn-bb-srp-20-standard': [['BB', 'BTN'], 1], 'sb-bb-srp-20-light': [['SB', 'BB'], 0], 'btn-bb-3bp-20-light': [['BB', 'BTN'], 0], 'co-btn-3bp-20-light': [['CO', 'BTN'], 1] };
  for (const [id, [positions, aggressor]] of Object.entries(wanted)) {
    const config = configOf(id);
    const [flop] = FLOP_SETS['fs1-25'][0];
    const { spec, source } = configSpot(config, flop, labChart);
    const item = { flop, spec: itemSpec({ spec, source }) };
    put([{ ...item, hash: itemHash(item.spec) }]);
    assert.deepEqual(one.flop(id, flop).config, { id, name: config.name, depth: 20, tree: config.tree, icm: false, positions, aggressor, pot: spec.pot, stack: spec.stack });
  }
});

test('a flop of the library, by its cards in any order and suits, or why there is none', (t) => {
  const { lab: one, put, store } = lab(t);
  put(ICM.slice(0, 1));
  const [{ flop, spec }] = ICM;
  const cards = flop.match(/../g);
  const renamed = [cards[2], cards[0], cards[1]].map((card) => card[0] + { c: 'd', d: 'h', h: 's', s: 'c' }[card[1]]).join('');
  const said = one.flop(CONFIG, renamed);
  assert.deepEqual([said.config.id, said.board, said.source, said.nodes.length], [CONFIG, cards, spec.source, flopLines(spec.spot).length]);
  // Every decision in shares and big blinds, with the names of its classes.
  const { nodes, end } = madeUpItem(ICM[0]);
  assert.deepEqual(said.end, { iterations: end.iterations, gapShare: end.gapShare / 1e6 });
  said.nodes.forEach((node, at) => {
    const [reach, overall, classes] = nodes[at];
    assert.deepEqual([node.path, node.actions, node.reach, node.overall], [flopLines(spec.spot)[at].path, flopLines(spec.spot)[at].actions, reach / 1e6, overall === null ? null : overall.map((x) => x / 1e4)]);
    assert.deepEqual(node.classes.map(({ cls, share, value, freq, ev }) => [HAND_CLASS_INDEX[cls], share, value, freq, ev]),
      classes.map(([cls, share, value, freq, ev]) => [cls, share / 1e6, value === null ? null : value / 1e3, freq.map((x) => x / 1e4), ev.map((x) => (x === null ? null : x / 1e3))]));
  });
  // (A class without a value is read of the largest it has a value for where nobody has bet; facing a bet, of one action alone.)
  const widths = valueWidths(spec.spot);
  const worths = flopLines(spec.spot).map((line, at) => {
    const found = nodeValue(nodes[at], line.toCall === 0);
    return found && saidValue({ ...found, value: found.value === null ? null : found.value / 1e3 }, widths[line.player], spec.spot.pot);
  });
  assert.deepEqual(said.nodes.map(({ worth }) => worth), worths);
  assert.ok(worths[0] !== null && worths[0].value !== 0);
  // What an item has no number for is said to be none, and not nothing: a decision nobody comes to, and values that are missing.
  const seldom = structuredClone(madeUpItem(ICM[2], { iterations: 80, gapShare: 0.0017, mix: (line, at) => (at === 0 ? line.actions.map((_, action) => (action === 0 ? 1 : 0)) : null) }));
  const [first] = seldom.nodes[0][2];
  first[2] = null;
  first[4][1] = null;
  seldom.nodes[0][2].forEach((row, at) => { row[1] = [500_000, 300_000, 200_000][at]; });
  assert.ok(store.write(ICM[2].hash, seldom));
  const { nodes: shown, end: its } = one.flop(CONFIG, ICM[2].flop);
  assert.deepEqual(its, { iterations: 80, gapShare: 0.0017 });
  assert.deepEqual(shown[0].classes.map(({ share }) => share), [0.5, 0.3, 0.2]);
  assert.deepEqual([shown[0].classes[0].value, shown[0].classes[0].ev[1]], [null, null]);
  // Half the weight has no value for the second action: far more than may be off for a value to be said, and how far is said.
  assert.equal(shown[0].worth.value, null);
  assert.ok(shown[0].worth.missing > 0.1 && shown[0].worth.bound > 0.03 * spec.spot.pot && shown[0].worth.unread === 0);
  const { overall, classes: nobody, worth } = shown.find(({ reach }) => reach === 0);
  assert.deepEqual([overall, nobody, worth], [null, [], null]);
  assert.throws(() => one.flop(CONFIG, FLOP_SETS['fs1-25'][1][0]), { code: 'LIBRARY_ITEM_MISSING' });
  for (const bad of ['AsAsKd', 'As', 'AsKd2c3', 'AsKdXx', '', null]) assert.throws(() => one.flop(CONFIG, bad), { code: 'LIBRARY_ITEM_MISSING' });
});

test('of a flop facing a bet, a class without a value is not read of the best action it has one for', (t) => {
  const { lab: one, store } = lab(t);
  const [{ hash, spec, flop }] = ICM;
  const at = flopLines(spec.spot).findIndex((line) => line.toCall > 0 && line.actions.length >= 3);
  const item = structuredClone(madeUpItem(ICM[0]));
  // Two actions have values and a third, hardly ever taken, has none: where nobody has bet the best of the two would be read.
  for (const row of item.nodes[at][2]) { row[2] = null; row[3] = row[3].map((_, a) => (a === 0 ? 5000 : a === 1 ? 5000 - 10 * (row[3].length - 2) : 10)); row[4] = row[4].map((_, a) => (a < 2 ? 500 : null)); }
  assert.ok(store.write(hash, item));
  const { worth } = one.flop(CONFIG, flop).nodes[at];
  assert.equal(worth.value, null);
  near(worth.unread, 1, 1e-9);
});

test('what a configuration is asked for with makes the spot of its items, on the lab\'s own form', (t) => {
  const { lab: one } = lab(t);
  const [flop] = FLOP_SETS['fs1-25'][0];
  const { configs } = one.overview();
  assert.equal(configs.length, CONFIGS.length);
  for (const [at, { id, form }] of configs.entries()) {
    assert.deepEqual([id, Object.hasOwn(form, 'icm'), form.icm ?? null], [CONFIGS[at].id, CONFIGS[at].icm !== null, CONFIGS[at].icm]);
    assert.deepEqual(presetSpot({ ...form, board: flop.match(/../g) }, labChart).spec, configSpot(CONFIGS[at], flop, labChart).spec, id);
  }
});

test('the largest set is of ninety-five flops', async (t) => {
  const { lab: one, put } = lab(t);
  const id = 'btn-bb-3bp-20-light';
  const items = bundleItems(bundleOf('base-95'), labChart).filter(({ config }) => config === id);
  assert.equal(items.length, 95);
  put(items.slice(1));
  assert.deepEqual(of(await settled(one), 'configs', id).have, { 25: 24, 49: 48, 95: 94 });
  await assert.rejects(one.report(id), { code: 'LIBRARY_SET_MISSING', missing: 1 });
  put(items.slice(0, 1));
  assert.equal((await one.report(id)).report.set, 'fs1-95');
  assert.deepEqual(of(await settled(one), 'configs', id).have, { 25: 25, 49: 49, 95: 95 });
});

test('files are read one at a time with the service answering in between, and none once the lab is closed', async (t) => {
  let turns = 0;
  let held = null;
  const { lab: one, put, at } = lab(t, { yieldTurn: () => { turns += 1; return held?.promise ?? Promise.resolve(); } });
  put(ICM);
  await one.report(CONFIG);
  assert.deepEqual([at.reads, turns], [95, 95], 'every flop of the largest set is looked for');
  const wait = () => { let go; held = { promise: new Promise((resolve) => { go = resolve; }) }; held.go = () => { held = null; go(); }; return held; };
  // A look at what is there, and a report, each stopped after a file.
  const { lab: two, put: fill, at: seen } = lab(t, { yieldTurn: () => held?.promise ?? Promise.resolve() });
  fill(ICM);
  const looking = wait();
  two.overview();
  const reading = two.report(CONFIG);
  assert.equal(seen.reads, 2);
  two.close();
  looking.go();
  await assert.rejects(reading, { code: 'LAB_NOT_FOUND' });
  await new Promise(setImmediate);
  assert.equal(seen.reads, 2);
});
