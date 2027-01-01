// The place the library's batch solves in (#577): when it is free, what is waited for before a child is made, and whose child it is.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createLibraryPlace } from '../tools/library-place.js';

/** A lab's worth of children whose end the test decides. */
function lab({ stubborn = false } = {}) {
  const at = { owned: new Set(), held: false, computing: false, now: 1e6, slots: 1, cleared: [], made: [], ended: [], clear: async () => {} };
  const retire = async (entry, reason) => {
    entry.retired = true;
    at.ended.push(reason);
    await null;
    if (!stubborn && !entry.stubborn) at.owned.delete(entry);
  };
  const made = createLibraryPlace({ owned: at.owned, retire, held: () => at.held, computing: () => at.computing, now: () => at.now,
    slots: () => Array.from({ length: at.slots }, (_, k) => ({ clear: async (reason) => { at.cleared.push(at.slots === 1 ? reason : `${reason} ${k}`); await at.clear(); } })),
    admit: (spot) => { at.spot = spot; return at.admitted ?? { fits: true, threads: 4, bytes: 10, limit: 20, decisions: 3, hands: [1, 2] }; },
    createWorker: () => { const worker = Object.assign(new EventEmitter(), { listening: null, unref() { this.listening = this.listenerCount('message'); } }); at.made.push(worker); return worker; } });
  return { at, ...made };
}
const held = () => { let open; const until = new Promise((resolve) => { open = resolve; }); return { until, open }; };

test('the place is free while nothing of the user\'s is in it or was asked for', async () => {
  const { at, place, expect, during } = lab();
  assert.equal(place.free(), true);
  at.held = true;
  assert.equal(place.free(), false);
  at.held = false;
  const child = { retired: false };
  at.owned.add(child);
  assert.equal(place.free(), false, 'a solve that failed and still has its child has the place');
  child.retired = true;
  assert.equal(place.free(), true, 'one that was told to go is waited for, not in the way');
  const beside = { retired: false };
  at.owned.add(beside);
  assert.equal(place.free(), false, 'another that was not told to');
  Object.assign(child, { retired: false });
  Object.assign(beside, { retired: true });
  assert.equal(place.free(), false, 'whichever of them it is');
  child.retired = true;
  at.owned.delete(beside);
  const request = held();
  const answered = during(() => request.until);
  assert.equal(place.free(), false);
  const second = during(async () => { throw new Error('refused'); });
  await assert.rejects(second, /refused/);
  assert.equal(place.free(), false, 'the first is not settled');
  request.open('answer');
  assert.equal(await answered, 'answer');
  assert.equal(place.free(), true);
  // One that is only on its way: from when it is heard of until it is settled, which is told once.
  const ticket = await place.settle();
  const [settled, other] = [expect(), expect()];
  assert.deepEqual([place.free(), place.take(ticket)], [false, null]);
  settled();
  settled();
  assert.equal(place.free(), false, 'the other is not settled');
  other();
  assert.deepEqual([place.free(), place.take(ticket)], [true, null], 'what was given before is worth nothing');
});

test('a large-field computation has the place, and for a minute after its child is first seen to be gone', () => {
  const { at, place } = lab();
  at.computing = true;
  assert.equal(place.free(), false);
  at.now += 90_000;
  assert.equal(place.free(), false, 'however long it takes');
  at.computing = false;
  at.now += 2_000;
  assert.equal(place.free(), false);
  at.now += 59_999;
  assert.equal(place.free(), false);
  at.now += 1;
  assert.equal(place.free(), true);
});

test('a computation that was answered before its child was seen to end: the minute is from when the child had gone', async () => {
  const { at, place, beside } = lab();
  at.computing = true;
  assert.equal(await beside(() => {}, async () => 'result'), 'result');
  // Nobody looks, for no batch is there; the child goes, and only then is one begun.
  at.now += 61_000;
  at.computing = false;
  assert.equal(place.free(), false);
  at.now += 59_999;
  assert.equal(place.free(), false);
  at.now += 1;
  assert.equal(place.free(), true);
});

test('a computation beside the place begins once the batch was told to go and its child has ended, and is waited for', async () => {
  const { at, place, beside } = lab();
  const mine = { retired: false };
  const { worker } = place.take(await place.settle());
  at.owned.add(mine);
  const told = [];
  const run = held();
  const computed = beside(() => told.push(at.ended.length), () => { told.push(at.owned.size); return run.until; });
  assert.deepEqual(told, [0], 'told before its child is ended, or its end would be a failure');
  await new Promise(setImmediate);
  assert.deepEqual([told, at.owned.has(mine), at.made], [[0, 1], true, [worker]], 'only the batch\'s child goes');
  at.owned.delete(mine);
  assert.equal(place.free(), false);
  at.now += 90_000;
  run.open('result');
  assert.equal(await computed, 'result');
  at.now += 59_999;
  assert.equal(place.free(), false, 'a minute from its end, though nobody looked while it ran');
  at.now += 1;
  assert.equal(place.free(), true);
  // One that fails is one all the same; and nothing is computed beside a child whose end was not seen.
  await assert.rejects(beside(() => {}, async () => { throw new Error('too long'); }), /too long/);
  assert.equal(place.free(), false);
  const kept = lab({ stubborn: true });
  kept.place.take(await kept.place.settle());
  let ran = false;
  await assert.rejects(kept.beside(() => {}, () => { ran = true; }), { code: 'LAB_STUCK' });
  assert.equal(ran, false);
});

test('before a child is made everything that left the place is seen to have ended', async () => {
  const { at, place } = lab();
  at.owned.add({ retired: true });
  const slot = held();
  at.clear = () => slot.until;
  let ticket;
  const settled = place.settle().then((given) => { ticket = given; });
  await new Promise(setImmediate);
  assert.equal(ticket, undefined, 'a push/fold thread is still there');
  slot.open();
  await settled;
  assert.deepEqual([at.owned.size, at.ended, at.cleared], [0, ['library'], ['library']]);
  assert.ok(place.take(ticket).worker === at.made[0]);
  // Every slot there is.
  const two = lab();
  two.at.slots = 2;
  await two.place.settle();
  assert.deepEqual(two.at.cleared, ['library 0', 'library 1']);
});

test('one whose end is not seen: no ticket, whosever it was', async () => {
  const { at, place } = lab();
  at.owned.add({ retired: true, stubborn: true });
  await assert.rejects(place.settle(), { code: 'LAB_STUCK' });
  const other = lab();
  other.at.clear = async () => { throw Object.assign(new Error('stuck'), { code: 'LAB_STUCK' }); };
  await assert.rejects(other.place.settle(), { code: 'LAB_STUCK' });
});

test('what came while it was waited for: nothing of it is ended, and no child is made', async () => {
  const { at, place, during } = lab();
  at.held = true;
  assert.equal(await place.settle(), null);
  assert.deepEqual([at.ended, at.cleared], [[], []], 'a live solve is not touched');
  assert.equal(place.take(null), null);
  at.held = false;
  const slot = held();
  at.clear = () => slot.until;
  const settling = place.settle();
  await during(async () => {});
  slot.open();
  const ticket = await settling;
  assert.equal(place.free(), true);
  assert.equal(place.take(ticket), null, 'a request came and went: what it left behind was not waited for');
  assert.equal(at.made.length, 0);
  // Nothing was asked for since, and yet there is something in it.
  const good = await place.settle();
  at.held = true;
  assert.deepEqual([place.take(good), at.made.length], [null, 0]);
  at.held = false;
  assert.notEqual(place.take(good), null);
});

test('the child is one of the lab\'s, and does not hold the service', async () => {
  const { at, place } = lab();
  const { worker, release } = place.take(await place.settle());
  assert.equal(at.owned.size, 1);
  // (As the lab makes one of its own: what ends a child goes by these.)
  assert.deepEqual([...at.owned], [{ worker, pending: new Map(), state: 'running', retired: false, gone: null, exited: false, library: true }]);
  assert.equal(place.free(), false);
  assert.equal(worker.listening, 1, 'a listener was there before unref()');
  await release();
  assert.equal(at.owned.size, 0);
  const second = place.take(await place.settle());
  const [entry] = at.owned;
  let left = 0;
  entry.left = () => { left += 1; };
  second.worker.emit('exit');
  assert.deepEqual([at.owned.size, entry.exited, left], [0, true, 1], 'one that ended by itself is gone, and whoever waited for it is told');
  await second.release();
  const kept = lab({ stubborn: true });
  const third = kept.place.take(await kept.place.settle());
  await assert.rejects(third.release(), { code: 'LAB_STUCK' });
  assert.equal(kept.place.free(), true);
  await assert.rejects(kept.place.settle(), { code: 'LAB_STUCK' });
});

test('what a spot gets of the machine, in the words of the batch', () => {
  const { at, place } = lab();
  const spot = {};
  assert.deepEqual(place.admit(spot), { fits: true, workers: 4, maxBytes: 20, needed: 10, limit: 20, decisions: 3, hands: [1, 2] });
  assert.equal(at.spot, spot, 'of that spot');
  at.admitted = { fits: false, threads: 1, bytes: 31, limit: 30, decisions: 5, hands: [6, 7] };
  assert.deepEqual(place.admit({}), { fits: false, workers: 1, maxBytes: 30, needed: 31, limit: 30, decisions: 5, hands: [6, 7] });
});
