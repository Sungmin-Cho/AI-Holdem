// The runner of a bundle (#577): one item after another in the lowest place there is. It waits for games, for the user's own
// solves and for measurement runs, gives its child up for them, and never writes what was not solved to its end with the code the
// service started with. The place, the clock and the solves are the test's; the last tests run the solver child's own job.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BATCH_LIMITS, startLibraryBatch } from '../tools/library-batch.js';
import { createLibraryStore, fileBytes } from '../tools/library-store.js';
import { admitFlop } from '../training/solver/flop-limits.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { flopWorkers } from './helpers/lab-flop-worker.mjs';
import { madeUpItem, presetItem } from './helpers/library-item.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));
const root = createOwnedTempDir('library-batch');

const turns = async (count = 30) => { for (let k = 0; k < count; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const deferred = () => { const out = {}; out.promise = new Promise((resolve, reject) => { Object.assign(out, { resolve, reject }); }); return out; };
const CONTENT = { spec: null, end: null, nodes: [] };
const itemsOf = (count) => Array.from({ length: count }, (_, k) => ({ hash: String(k).padStart(64, '0'), spec: { spot: { name: k } }, config: k % 2 ? 'odd' : 'even', flop: `flop${k}`, set: 'fs1-25', work: 10 }));

/**
 * A batch over stand-ins. `log` is what it did, in order: take, start, end (its signal), release, write, room, settle, admit and read,
 * each with the number of the item. A solve waits until the test ends it: `solving().resolve(result)`.
 */
function bench({ count = 3, items = itemsOf(count), have = [], look = {}, on = {}, auto = false } = {}) {
  const world = { game: false, measuring: 'clear', free: true, code: true, room: true, disk: true, fits: () => true, needs: () => 4.5e9, ...look };
  const log = [];
  const files = new Map(have.map((k) => [items[k].hash, CONTENT]));
  let at = 0;
  const timers = new Set();
  const clock = { now: () => at, after(ms, run) { const entry = { due: at + ms, run }; timers.add(entry); return () => timers.delete(entry); } };
  const solves = [];
  let children = 0;
  let ticket = 0;
  const number = (hash) => items.findIndex((item) => item.hash === hash);
  const note = (what, k) => { log.push(k === undefined ? what : `${what} ${k}`); on[what]?.(world, k, bench_); };
  const place = {
    admit(spec) { const k = items.findIndex((item) => item.spec.spot === spec); note('admit', k); return { fits: world.fits(k), workers: 5, maxBytes: 1e9, needed: world.needs(k), limit: 3.2e9, decisions: 1, hands: [1, 1] }; },
    free: () => world.free,
    async settle() { note('settle'); assert.equal(world.free, true, 'what it ends is nothing of the user\'s'); await world.settling?.promise; ticket += 1; return ticket; },
    take(given) {
      if (!world.free || given !== ticket || world.asked) { world.asked = false; note('refused'); return null; }
      if (world.noThread) throw new Error('no thread could be had');
      children += 1;
      assert.equal(children, 1, 'one child at a time');
      note('take');
      return { worker: { child: children }, async release() { note('release'); await world.releasing?.promise; children -= 1; } };
    },
  };
  const bench_ = {
    world, log, files, items, solves, clock, timers,
    solving: () => solves.at(-1),
    async pass(ms) { for (let left = ms; left > 0; left -= 500) { at += Math.min(500, left); for (const entry of [...timers]) if (entry.due <= at && timers.delete(entry)) entry.run(); await turns(6); } },
    did: (...what) => log.filter((entry) => what.some((name) => entry.startsWith(name))),
    children: () => children,
  };
  bench_.batch = startLibraryBatch({
    items, place, clock, playing: () => world.game, codeSame: () => { note('code'); return world.code; },
    measuring: () => { note('measuring'); return world.measuring; },
    store: {
      read(hash) { note('read', number(hash)); return files.get(hash) ?? null; },
      makeRoom({ keep, hash, incoming }) { assert.deepEqual([...keep], items.map((item) => item.hash)); note('room', hash === undefined ? undefined : number(hash)); assert.equal(incoming, hash === undefined ? 0 : fileBytes(CONTENT)); return world.room; },
      write(hash, content) { note('write', number(hash)); if (world.disk) files.set(hash, content); return world.disk; },
    },
    solve(worker, { spec, admitted, signal, clock: given }) {
      assert.equal(given, clock);
      const k = items.findIndex((item) => item.spec === spec);
      assert.equal(admitted.workers, 5);
      const one = { k, worker, signal, ...deferred() };
      signal.addEventListener('abort', () => { note('end', k); one.resolve({ ended: true }); });
      solves.push(one);
      note('start', k);
      if (auto) one.resolve({ content: CONTENT });
      return one.promise;
    },
  });
  return bench_;
}
const told = ({ batch }) => { const { state, code, waiting, done, failed } = batch.status(); return { state, code, waiting, done, failed }; };
const RUNNING = { state: 'running', code: null, waiting: null, done: 0, failed: 0 };

test('the items are solved one after the other, each written once its child is gone', async () => {
  const b = bench();
  assert.deepEqual(told(b), RUNNING);
  for (const k of [0, 1, 2]) {
    await turns();
    assert.deepEqual(b.did('start', 'release', 'write').slice(k * 3), [`start ${k}`]);
    assert.equal(b.batch.status().solving, true);
    b.solving().resolve({ content: CONTENT });
    await turns();
    assert.deepEqual(b.did('start', 'release', 'write').slice(k * 3, k * 3 + 3), [`start ${k}`, 'release', `write ${k}`]);
  }
  await b.batch.ended;
  assert.deepEqual(told(b), { state: 'done', code: null, waiting: null, done: 3, failed: 0 });
  assert.equal(b.batch.status().solving, false);
  assert.equal(b.files.size, 3);
  assert.equal(b.timers.size, 0, 'nothing is left waiting');
});

test('an item that is there already is not solved; one that came meanwhile is not either', async () => {
  const b = bench({ count: 4, have: [0, 2] });
  await turns();
  assert.deepEqual(b.did('start'), ['start 1']);
  b.files.set(b.items[3].hash, CONTENT); // another service made it
  b.solving().resolve({ content: CONTENT });
  await b.batch.ended;
  assert.deepEqual(b.did('start', 'write'), ['start 1', 'write 1']);
  assert.deepEqual(told(b), { state: 'done', code: null, waiting: null, done: 4, failed: 0 });
  assert.equal(b.batch.status().solved, 1, 'what it solved itself');
  // Going through those that are there, it is stopped as soon as at any other time.
  const all = bench({ count: 50, have: Array.from({ length: 50 }, (_, k) => k) });
  await turns(5);
  const { state, code, done } = await all.batch.stop();
  assert.deepEqual([state, code], ['stopped', 'USER']);
  assert.ok(done > 0 && done < 10, String(done));
});

test('an item that does not fit this machine is passed over with what it needs, however many there are', async () => {
  const b = bench({ count: 7, look: { fits: (k) => k === 5, needs: (k) => [4.5e9, 3.5e9, 4.7e9, 3.6e9, 4.6e9][k] ?? 3.3e9 } });
  await turns(120);
  assert.deepEqual(b.did('start'), ['start 5']);
  b.solving().resolve({ content: CONTENT });
  await b.batch.ended;
  const { state, done, failed, skipped } = b.batch.status();
  assert.deepEqual({ state, done, failed, skipped }, { state: 'done', done: 1, failed: 0, skipped: [{ config: 'even', items: 4, needed: 4.7e9, limit: 3.2e9 }, { config: 'odd', items: 2, needed: 3.6e9, limit: 3.2e9 }] }, 'of each configuration, what its largest needs');
  assert.deepEqual(b.did('take').length, 1);
});

test('a game, a request of the user, a measurement run: the child goes within two seconds, the item is solved anew later', async () => {
  for (const [waiting, begin, finish] of [
    ['game', (b) => { b.world.game = true; }, (b) => { b.world.game = false; }],
    ['locked', (b) => { b.world.measuring = 'open'; }, (b) => { b.world.measuring = 'clear'; }],
    ['place', (b) => { b.world.free = false; b.batch.wanted(); }, (b) => { b.world.free = true; }],
  ]) {
    const b = bench();
    await turns();
    begin(b);
    if (waiting === 'place') { assert.deepEqual(b.did('end'), ['end 0'], 'at once: whoever asked ends the child next'); await turns(); } else await b.pass(2000);
    assert.deepEqual(b.did('start', 'end', 'release', 'write'), ['start 0', 'end 0', 'release'], waiting);
    assert.deepEqual(told(b), { ...RUNNING, state: 'waiting', waiting }, waiting);
    assert.equal(b.batch.status().solving, false);
    await b.pass(60_000);
    assert.equal(b.did('take').length, 1, 'no child while it waits');
    finish(b);
    await b.pass(2000);
    assert.deepEqual(told(b), RUNNING, waiting);
    assert.deepEqual(b.did('start', 'write'), ['start 0', 'start 0'], 'from its beginning');
    for (const k of [0, 1, 2]) { b.solving().resolve({ content: CONTENT }); await turns(); assert.ok(b.files.has(b.items[k].hash)); }
    await b.batch.ended;
    assert.deepEqual(told(b), { state: 'done', code: null, waiting: null, done: 3, failed: 0 }, 'given up is not failed');
  }
});

test('a drill state that cannot be told once is looked at again; twice in a row it is taken for an open one', async () => {
  const b = bench();
  await turns();
  for (const [said, ended] of [['unknown', 0], ['clear', 0], ['unknown', 0], ['clear', 0], ['unknown', 0], ['unknown', 1]]) {
    b.world.measuring = said;
    await b.pass(2000);
    assert.equal(b.did('end').length, ended, said);
  }
  assert.deepEqual(told(b), { ...RUNNING, state: 'waiting', waiting: 'locked' });
});

test('started while something is in the way it waits at once, for the first of: a measurement run, a game, a solve', async () => {
  const b = bench({ look: { game: true, measuring: 'unknown', free: false } });
  assert.deepEqual(told(b), { ...RUNNING, state: 'waiting', waiting: 'locked' }, 'as it is started');
  await b.pass(10_000);
  b.world.measuring = 'clear';
  await b.pass(2000);
  assert.equal(b.batch.status().waiting, 'game');
  b.world.game = false;
  await b.pass(2000);
  assert.equal(b.batch.status().waiting, 'place');
  assert.deepEqual(b.did('admit', 'settle', 'take'), [], 'nothing is prepared meanwhile');
  b.world.free = true;
  await b.pass(2000);
  assert.deepEqual(told(b), RUNNING);
  assert.deepEqual(b.did('start'), ['start 0']);
  assert.equal((await b.batch.stop()).state, 'stopped');
});

test('what comes while the place is made sure of keeps the child from being made', async () => {
  for (const [name, happen, waiting] of [
    ['a request', (world) => { world.asked = true; }, 'place'], ['a solve', (world) => { world.free = false; }, 'place'], ['a game', (world) => { world.game = true; }, 'game'],
    ['a measurement run', (world) => { world.measuring = 'open'; }, 'locked'], ['a drill state that cannot be told', (world) => { world.measuring = 'unknown'; }, 'locked'],
  ]) {
    const settling = deferred();
    const b = bench({ look: { settling } });
    await turns();
    assert.deepEqual(b.did('settle', 'take'), ['settle']);
    happen(b.world);
    settling.resolve();
    await turns();
    assert.deepEqual(b.did('take', 'start'), [], name);
    assert.deepEqual(told(b), { ...RUNNING, state: 'waiting', waiting }, name);
    Object.assign(b.world, { game: false, free: true, measuring: 'clear', settling: null });
    await b.pass(2000);
    assert.deepEqual(b.did('take', 'start'), ['take', 'start 0'], name);
    await b.batch.stop();
  }
});

test('a request that comes in the very step after the place was looked at finds nothing of its own ended', async () => {
  // As it is started, and as it comes back from waiting: the place is free as it is looked at, and taken before anything waited for goes on.
  // (Started with nothing in the way, it looks at the place once to say so, and again before it goes on: the request comes at that look.)
  for (const [game, last] of [[false, 2], [true, 1]]) {
    let looks = 0;
    const world = { game, get free() { looks += 1; if (looks === last) queueMicrotask(() => { this.taken = true; }); return !this.taken; } };
    const settled = [];
    const b = startLibraryBatch({ items: itemsOf(1), clock: { now: () => 0, after: (ms, run) => { setImmediate(run); return () => {}; } }, playing: () => world.game, measuring: () => 'clear', codeSame: () => true,
      store: { read: () => null, makeRoom: () => true, write: () => true }, solve: async () => ({ content: CONTENT }),
      place: { free: () => world.free, admit: () => ({ fits: true, workers: 1, maxBytes: 1, needed: 1, limit: 1, decisions: 1, hands: [1, 1] }), settle: async () => { settled.push(world.taken === true); return 1; }, take: () => null } });
    world.game = false;
    await turns(5);
    assert.deepEqual(settled, [false]);
    assert.equal(b.status().waiting, 'place');
    await b.stop();
  }
});

test('a measurement run and a game are looked for once more in the step that starts the child', async () => {
  for (const [change, waiting] of [[{ measuring: 'open' }, 'locked'], [{ measuring: 'unknown' }, 'locked'], [{ game: true }, 'game']]) {
    const b = bench({ on: { start: (world) => { Object.assign(world, change); } } });
    await turns();
    assert.deepEqual(b.did('take', 'start', 'end', 'release', 'write'), ['take', 'start 0', 'end 0', 'release']);
    assert.deepEqual(told(b), { ...RUNNING, state: 'waiting', waiting });
    await b.batch.stop();
  }
});

test('what begins while the code on the disk is read keeps the child from being made', async () => {
  for (const [change, waiting] of [[{ game: true }, 'game'], [{ measuring: 'open' }, 'locked'], [{ free: false }, 'place']]) {
    const b = bench({ on: { code: (world) => { Object.assign(world, change); } } });
    await turns();
    assert.deepEqual(b.did('code', 'take', 'start'), ['code'], waiting);
    assert.deepEqual(told(b), { ...RUNNING, state: 'waiting', waiting });
    await b.batch.stop();
  }
});

test('a failure is counted and the next item is solved; three in a row end the batch, a solved one between starts the count anew', async () => {
  const b = bench({ count: 9 });
  for (const good of [false, false, true, false, false]) { await turns(); b.solving().resolve(good ? { content: CONTENT } : { failed: 'SOLVER_INTERNAL' }); }
  await turns();
  assert.deepEqual(told(b), { ...RUNNING, done: 1, failed: 4 });
  b.solving().resolve({ failed: 'SOLVER_INTERNAL' });
  await b.batch.ended;
  assert.deepEqual(told(b), { state: 'failed', code: 'SOLVER', waiting: null, done: 1, failed: 5 });
  assert.deepEqual(b.did('write'), ['write 2']);
  assert.equal(b.children(), 0);
  // An item that was there already says nothing about this machine: the count goes on over it.
  const over = bench({ count: 6, have: [1, 3] });
  for (let k = 0; k < 3; k += 1) { await turns(); over.solving().resolve({ failed: 'SOLVER_INTERNAL' }); }
  await over.batch.ended;
  assert.deepEqual(told(over), { state: 'failed', code: 'SOLVER', waiting: null, done: 2, failed: 3 });
  assert.deepEqual(over.did('start'), ['start 0', 'start 2', 'start 4']);
  // One or two are told with the end of the batch.
  const one = bench({ count: 2 });
  await turns(); one.solving().resolve({ failed: 'SOLVER_INTERNAL' });
  await turns(); one.solving().resolve({ content: CONTENT });
  await one.batch.ended;
  assert.deepEqual(told(one), { state: 'done', code: null, waiting: null, done: 1, failed: 1 });
});

test('a child that could not be made, a spot that could not be prepared, a solve that broke: failures like any other', async () => {
  const none = bench({ look: { noThread: true } });
  await none.batch.ended;
  assert.deepEqual(told(none), { state: 'failed', code: 'SOLVER', waiting: null, done: 0, failed: 3 });
  const unprepared = bench({ look: { fits: () => { throw new Error('a tree too large'); } } });
  await unprepared.batch.ended;
  assert.deepEqual(told(unprepared), { state: 'failed', code: 'SOLVER', waiting: null, done: 0, failed: 3 });
  const broken = bench();
  await turns();
  broken.solving().reject(new TypeError('a defect'));
  await turns();
  assert.deepEqual(broken.did('start', 'release'), ['start 0', 'release', 'start 1'], 'its child is ended all the same');
  assert.equal(broken.batch.status().failed, 1);
  await broken.batch.stop();
});

test('a disk that does not take an item, and a limit the bundle alone is past, end the batch', async () => {
  const disk = bench({ look: { disk: false } });
  await turns();
  disk.solving().resolve({ content: CONTENT });
  await disk.batch.ended;
  assert.deepEqual(told(disk), { state: 'failed', code: 'DISK', waiting: null, done: 0, failed: 0 });
  const full = bench();
  await turns();
  full.world.room = false;
  full.solving().resolve({ content: CONTENT });
  await full.batch.ended;
  assert.deepEqual(told(full), { state: 'failed', code: 'FULL', waiting: null, done: 0, failed: 0 });
  assert.deepEqual(full.did('room', 'write'), ['room', 'room 0'], 'asked as it starts and before the write, which was not made');
  const atOnce = bench({ look: { room: false } });
  await atOnce.batch.ended;
  assert.deepEqual([told(atOnce), atOnce.did('take')], [{ state: 'failed', code: 'FULL', waiting: null, done: 0, failed: 0 }, []]);
});

test('something that throws against its word ends the batch as a failure, and leaves no child', async () => {
  for (const what of ['room', 'read', 'write']) {
    const b = bench({ on: { [what]: () => { throw new TypeError('a defect'); } } });
    await turns();
    b.solving()?.resolve({ content: CONTENT });
    await b.batch.ended;
    assert.deepEqual([told(b), b.children()], [{ state: 'failed', code: 'SOLVER', waiting: null, done: 0, failed: 0 }, 0], what);
  }
});

test('once the code on the disk was written anew nothing more is written: not a solved item, nor a failure counted', async () => {
  const changed = { state: 'stopped', code: 'CODE_CHANGED', waiting: null, done: 0, failed: 0 };
  for (const result of [{ content: CONTENT }, { failed: 'LAB_CHILD_ENDED' }]) {
    const b = bench();
    await turns();
    b.world.code = false;
    b.solving().resolve(result);
    await b.batch.ended;
    assert.deepEqual(told(b), changed);
    assert.deepEqual(b.did('write'), []);
    assert.equal(b.children(), 0);
  }
  // A child that could not be made of the new code.
  const none = bench({ look: { noThread: true, code: false } });
  await none.batch.ended;
  assert.deepEqual(told(none), changed);
  // Back from waiting: before another child is made.
  const waited = bench({ look: { game: true } });
  await waited.pass(4000);
  waited.world.code = false;
  waited.world.game = false;
  await waited.pass(2000);
  await waited.batch.ended;
  assert.deepEqual(told(waited), changed);
  assert.deepEqual(waited.did('take'), []);
  // Between two items, and as the place is made sure of: no child is made of it at all.
  const between = bench({ on: { write: (world) => { world.code = false; } } });
  await turns();
  between.solving().resolve({ content: CONTENT });
  await between.batch.ended;
  assert.deepEqual([told(between), between.did('take')], [{ ...changed, done: 1 }, ['take']]);
  const settling = bench({ on: { settle: (world) => { world.code = false; } } });
  await settling.batch.ended;
  assert.deepEqual([told(settling), settling.did('take')], [changed, []]);
});

test('stopped by the user at any moment: the child is ended and nothing is written, whatever else happened', async () => {
  const stopped = { state: 'stopped', code: 'USER', waiting: null, done: 0, failed: 0 };
  const moments = {
    waiting: { look: { game: true } },
    solving: {},
    'given up already': { then: (b) => { b.world.releasing = deferred(); b.world.free = false; b.batch.wanted(); }, late: (b) => b.world.releasing.resolve() },
    'making sure of the place': { look: { settling: deferred() }, late: (b) => b.world.settling.resolve() },
    'the child of a solved item is ending': { then: async (b) => { b.world.releasing = deferred(); b.solving().resolve({ content: CONTENT }); await turns(); assert.deepEqual(b.did('release'), ['release']); }, late: (b) => b.world.releasing.resolve() },
    'the child of a failed one is ending': { then: async (b) => { b.world.releasing = deferred(); b.solving().resolve({ failed: 'X' }); await turns(); }, late: (b) => b.world.releasing.resolve() },
    'the code changed too': { then: (b) => { b.world.code = false; } },
  };
  for (const [name, { look, then, late }] of Object.entries(moments)) {
    const b = bench({ look });
    await turns();
    await then?.(b);
    const ending = b.batch.stop();
    await turns();
    late?.(b);
    const status = await ending;
    assert.deepEqual(told(b), stopped, name);
    assert.deepEqual(status, b.batch.status());
    assert.equal(b.timers.size, 0, name);
    assert.deepEqual(b.did('write'), [], name);
    assert.equal(b.children(), 0, name);
    const before = b.log.length;
    b.batch.wanted();
    await b.pass(10_000);
    assert.equal(b.log.length, before, `${name}: and nothing happens any more`);
  }
});

test('a child whose end was not seen: no other is ever made', async () => {
  const stuck = { state: 'failed', code: 'STUCK', waiting: null, done: 0, failed: 0 };
  for (const happen of [(b) => b.solving().resolve({ content: CONTENT }), (b) => b.solving().resolve({ failed: 'X' }), (b) => { b.world.game = true; }, (b) => { void b.batch.stop(); }]) {
    const releasing = deferred();
    const b = bench({ look: { releasing } });
    await turns();
    happen(b);
    await b.pass(2000);
    assert.deepEqual(b.did('release', 'write'), ['release']);
    assert.equal(b.did('take').length, 1, 'none while it is not known');
    releasing.reject(new Error('not seen'));
    await b.batch.ended;
    assert.deepEqual(told(b), stuck);
    b.world.game = false;
    await b.pass(10_000);
    assert.equal(b.did('take').length, 1);
    assert.deepEqual(b.did('write'), []);
  }
  // One of the user's, gone from its place, whose end is not seen.
  const settling = deferred();
  const other = bench({ look: { settling } });
  await turns();
  settling.reject(new Error('not seen'));
  await other.batch.ended;
  assert.deepEqual(told(other), stuck);
  assert.deepEqual(other.did('take'), []);
});

test('an item that was solved is kept, though a game, a request or a measurement run came before it was written', async () => {
  for (const happen of [(b) => { b.world.game = true; }, (b) => { b.world.free = false; b.batch.wanted(); }, (b) => { b.world.measuring = 'open'; }]) {
    const releasing = deferred();
    const b = bench({ look: { releasing } });
    await turns();
    b.solving().resolve({ content: CONTENT });
    await turns();
    happen(b);
    await b.pass(4000);
    releasing.resolve();
    await turns();
    assert.deepEqual(b.did('end', 'write'), ['write 0']);
    assert.equal(b.batch.status().state, 'waiting');
    assert.equal(b.did('take').length, 1, 'the next one waits');
    await b.batch.stop();
    assert.deepEqual(told(b), { state: 'stopped', code: 'USER', waiting: null, done: 1, failed: 0 });
  }
});

test('how long is left: by the reference machine at first, by this one once three items were solved; waiting is no work', async () => {
  const b = bench({ count: 7, have: [0], look: { fits: (k) => k !== 1 } });
  await turns();
  const left = () => { const { leftMs, basis } = b.batch.status(); return [leftMs, basis]; };
  assert.deepEqual(left(), [50_000, 'reference'], 'five of ten seconds each: one is there, one does not fit');
  await b.pass(5000); b.solving().resolve({ content: CONTENT }); await turns();
  assert.deepEqual(left(), [40_000, 'reference']);
  b.world.game = true; await b.pass(60_000); b.world.game = false; await b.pass(2000);
  await b.pass(5000); b.solving().resolve({ content: CONTENT }); await turns();
  assert.deepEqual(left(), [30_000, 'reference']);
  await b.pass(5002); b.solving().resolve({ content: CONTENT }); await turns();
  assert.deepEqual(left(), [10_001, 'measured'], 'three took 15,002 ms: two more take 10,001.3');
  await b.pass(5001); b.solving().resolve({ content: CONTENT }); await turns();
  assert.deepEqual(left(), [5001, 'measured'], 'four took 20,003 ms: one more takes 5,000.75');
  b.solving().resolve({ content: CONTENT });
  await b.batch.ended;
  assert.equal(left()[0], 0);
});

test('how long is left counts what each item is by the reference machine, not how many there are', async () => {
  const items = itemsOf(6).map((item, k) => ({ ...item, work: [7, 7, 36, 36, 90, 14][k] }));
  const b = bench({ items, have: [0] });
  await turns();
  const left = () => { const { leftMs, basis } = b.batch.status(); return [leftMs, basis]; };
  assert.deepEqual(left(), [183_000, 'reference']);
  for (const ms of [5000, 20_000, 25_000]) { await b.pass(ms); b.solving().resolve({ content: CONTENT }); await turns(); }
  assert.deepEqual(left(), [Math.round(104 * 50_000 / 79), 'measured'], 'what took the reference machine 79 seconds took 50 here, and 104 of its seconds are left');
  await b.batch.stop();
});

test('what was gone through is not left, from the very step it is counted in: there already, passed over, or failed', async () => {
  const left = ({ batch }) => batch.status().leftMs;
  const there = bench({ count: 4, have: [0] });
  await turns(1);
  assert.deepEqual([there.batch.status().done, left(there)], [1, 30_000]);
  const large = bench({ count: 4, look: { fits: (k) => k > 0 } });
  await turns(1);
  assert.deepEqual([large.batch.status().skipped[0].items, left(large)], [1, 30_000]);
  const both = bench({ count: 5, look: { fits: (k) => k > 2 } });
  await turns();
  assert.deepEqual([both.batch.status().skipped.map(({ items }) => items), left(both)], [[2, 1], 20_000], 'of every configuration');
  const over = bench({ count: 9 });
  for (const good of [false, true, false, false, false]) { await turns(); over.solving().resolve(good ? { content: CONTENT } : { failed: 'SOLVER_INTERNAL' }); }
  await over.batch.ended;
  assert.deepEqual([told(over).failed, told(over).done, left(over)], [4, 1, 40_000]);
  for (const b of [there, large, both]) await b.batch.stop();
});

test('stopped in the very step it was started in, it looks through no folder and waits for nothing', async () => {
  for (const look of [{ game: true }, {}]) {
    const b = bench({ look });
    let last = null;
    b.batch.stop().then((said) => { last = said; });
    assert.deepEqual(b.did('room', 'read'), [], 'nor before that');
    await turns();
    assert.deepEqual([last?.state, last?.code, b.did('room', 'read', 'admit')], ['stopped', 'USER', []], JSON.stringify(look));
  }
});

test('stopped between two items, nothing is left of the one before', async () => {
  const b = bench({ count: 2, have: [0, 1] });
  await turns(1);
  const { state, done, leftMs } = await b.batch.stop();
  assert.deepEqual([state, done, leftMs], ['stopped', 1, 10_000]);
});

test('the batch looks around every two seconds, and three failures in a row end it', () => {
  assert.deepEqual(BATCH_LIMITS, { lookMs: 2000, failures: 3, basisAfter: 3 });
});

test('what is told of a batch names no flop and no value', async () => {
  const b = bench({ look: { fits: (k) => k > 0 } });
  await turns();
  const status = b.batch.status();
  assert.deepEqual(Object.keys(status).sort(), ['basis', 'code', 'done', 'failed', 'leftMs', 'skipped', 'solved', 'solving', 'state', 'total', 'waiting']);
  assert.equal(status.total, 3);
  assert.equal(JSON.stringify(status).includes('flop'), false);
  status.skipped.push(1);
  assert.equal(b.batch.status().skipped.length, 1, 'each asker has its own');
  await b.batch.stop();
  const five = bench({ count: 5 });
  assert.equal(five.batch.status().total, 5);
  await five.batch.stop();
});

// ---- the solver child's own job, and files --------------------------------------------------------------------------

const small = (board) => ({ ...presetItem({ potType: '3bp', tree: 'light', depth: 20, board }), config: 'small', flop: board.join(''), set: 'fs1-25', work: 1 });
/** The place of a service with nothing else to do. `onTake` sees each worker. */
function onePlace(onTake = () => {}) {
  const made = [];
  return { made, admit(spot) { const kernelSpot = prepareKernelSpot(spot, { maxBytes: Infinity }); const { fits, threads, bytes, limit } = admitFlop(kernelSpot, { threads: 1, limit: 4 * 1024 ** 3 });
    return { fits, workers: threads, maxBytes: limit, needed: bytes, limit, decisions: kernelSpot.layout.decisionInstances, hands: kernelSpot.hands.map((hand) => hand.c1.length) }; },
  free: () => true, settle: async () => 1, take() { const worker = flopWorkers().createWorker(); made.push(worker); onTake(worker, made.length); return { worker, release: () => worker.terminate() }; } };
}
const started = (options) => startLibraryBatch({ playing: () => false, measuring: () => 'clear', codeSame: () => true, ...options });

test('a bundle of two small spots: made, made again to the same bytes, and one that was given up on the way leaves nothing', async () => {
  const items = [small(['Kc', 'Kd', '4h']), small(['Ac', 'Ad', '5c'])];
  const stores = ['one', 'two'].map((name) => createLibraryStore({ dir: path.join(root, name) }));
  const first = started({ items, store: stores[0], place: onePlace() });
  await first.ended;
  assert.deepEqual([first.status().state, first.status().done], ['done', 2]);
  const contents = items.map(({ hash }) => stores[0].read(hash));
  assert.ok(contents.every((content) => content !== null));
  // Given up once: the first solve is ended as it runs, then solved from its beginning.
  let batch = null;
  const place = onePlace((worker, count) => { if (count === 1) worker.on('message', ({ event }) => { if (event === 'progress') { assert.equal(stores[1].read(items[0].hash), null); batch.wanted(); } }); });
  batch = started({ items, store: stores[1], place, limits: { lookMs: 5, failures: 3, basisAfter: 3 } });
  await batch.ended;
  assert.deepEqual([batch.status().state, batch.status().done, batch.status().failed], ['done', 2, 0]);
  assert.equal(place.made.length, 3);
  assert.deepEqual(items.map(({ hash }) => stores[1].read(hash)), contents);
  // Nothing is solved a second time.
  const again = onePlace();
  const last = started({ items, store: stores[1], place: again });
  await last.ended;
  assert.deepEqual([last.status().done, again.made.length], [2, 0]);
});

test('where there is no more room, what the bundle has already stays and what is not of it goes, however long ago each was used', async () => {
  const items = [small(['Kc', 'Kd', '4h']), small(['Ac', 'Ad', '5c'])];
  const files = createLibraryStore({ dir: path.join(root, 'four') });
  const at = ({ hash }) => path.join(root, 'four', 'v1', 'items', hash.slice(0, 2), `${hash}.bin`);
  await started({ items: [items[0]], store: files, place: onePlace() }).ended;
  const other = presetItem();
  assert.equal(files.write(other.hash, madeUpItem(other)), true);
  fs.utimesSync(at(items[0]), new Date(1e12), new Date(1e12));
  // (Exactly what the first of them, which is the oldest file, and the second take.)
  let second = 0;
  const store = { ...files, makeRoom: (given) => { second = given.incoming; return files.makeRoom({ ...given, maxBytes: given.hash === undefined ? 1e9 : fs.statSync(at(items[0])).size + given.incoming }); } };
  const batch = started({ items, store, place: onePlace() });
  await batch.ended;
  assert.deepEqual([batch.status().state, batch.status().done], ['done', 2]);
  assert.deepEqual([...items, other].map((item) => fs.existsSync(at(item))), [true, true, false]);
  assert.equal(second, fs.statSync(at(items[1])).size);
});

test('a damaged file is solved again, and put right', async () => {
  const items = [small(['Kc', 'Kd', '4h'])];
  const dir = path.join(root, 'three');
  const store = createLibraryStore({ dir });
  const other = presetItem();
  assert.equal(store.write(other.hash, madeUpItem(other)), true);
  const batch = started({ items, store, place: onePlace() });
  await batch.ended;
  const whole = store.read(items[0].hash);
  const file = path.join(dir, 'v1', 'items', items[0].hash.slice(0, 2), `${items[0].hash}.bin`);
  const bytes = fs.readFileSync(file);
  fs.writeFileSync(file, bytes.subarray(0, bytes.length - 3));
  const place = onePlace();
  await started({ items, store, place }).ended;
  assert.equal(place.made.length, 1);
  assert.deepEqual(fs.readFileSync(file), bytes);
  assert.deepEqual(store.read(items[0].hash), whole);
  assert.notEqual(store.read(other.hash), null);
});
