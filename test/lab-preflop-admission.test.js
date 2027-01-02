// What a preflop start is let have, reckoned on a thread of its own (#614): the numbers are those of the estimate, count by count,
// and whatever becomes of the thread, the start is answered once and the thread is known to be gone or told of.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { ADMISSION_LIMITS, admitPreflop, startAdmission } from '../tools/lab-preflop-admission.js';
import { estimatePreflopBytes } from '../training/preflop-solver/footprint.js';
import { labDescriptor, labSpecOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { factorsKey } from '../training/preflop-solver/factors.js';
import { tableModelIdentity } from '../training/preflop-solver/model.js';
import { HEADER_BYTES, tableSpec } from '../training/pushfold/allin-format.js';
import { solverMemory } from '../tools/solver-resources.js';

// (Its timers and its thread do not hold the process: the tests do.)
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const PINS = { pair: 'a'.repeat(64), triple: 'b'.repeat(64) };
const tableBytes = (table) => HEADER_BYTES + tableSpec(table).cells * tableSpec(table).recordBytes;
const HU = { seats: 2, stacksBb: [15, 20], anteBbPercent: 100, payouts: null };
const SIX_ICM = { seats: 6, stacksBb: [40, 15, 25, 40, 30, 20], anteBbPercent: 100, payouts: 'sng-50-30-20' };
function questionOf(body, { most, limit }) {
  const { spec, tables, identity } = labSpecOf(preflopLabRequest(body), { pins: PINS, gainTarget: 0.009 });
  return { spec, tables, identity, descriptor: labDescriptor(body.seats, { pair: tableBytes(2), triple: tableBytes(3) }, { icm: body.payouts !== null }), share: 1.7, most, limit };
}
const allowanceOf = ({ spec, tables, descriptor }, threads) => Math.ceil(1.7 * estimatePreflopBytes(spec, tables, descriptor, { threads }).total);
// (what each decomposes: two seats nothing; six in prize money the three-way share and the orderings, 16 terms of 169 classes)
const WANT = { icm: true, S: true, Q: false, orders: true, rank: 16, classes: 169 };
const FACTORS = new Map([[HU, null], [SIX_ICM, factorsKey(WANT, tableModelIdentity({ kind: 'independent', classes: 169, pins: PINS }))]]);
const ticks = async (n = 4) => { for (let k = 0; k < n; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };
const settledOf = (promise) => { const seen = { state: 'pending' }; promise.then((value) => { Object.assign(seen, { state: 'answered', value }); }, (error) => { Object.assign(seen, { state: 'refused', code: error.code }); }); return seen; };
const FAILED = { state: 'refused', code: 'LAB_FAILED' };

/** A thread that says and does only what the test has it do. `stubborn`: asked to end, it does not. */
function puppet({ stubborn = false } = {}) {
  const thread = Object.assign(new EventEmitter(), { asked: 0, stubborn, held: true, unref() { thread.held = false; }, terminate() {
    thread.asked += 1;
    thread.held = true; // (as a Worker's does)
    if (thread.stubborn) return new Promise(() => {});
    setImmediate(() => thread.emit('exit', 1));
    return Promise.resolve(1);
  } });
  return thread;
}
const HERE = { threads: 1, allowance: 7, factors: null };
const held = (options = {}, thread = puppet(options)) => ({ thread, admission: startAdmission({ most: 4, limit: 1000 }, { makeThread: () => thread, reckon: () => HERE, ...options }) });

test('the most threads the estimate fits on, from those there are down to one, or what one needs', () => {
  for (const body of [HU, SIX_ICM]) {
    const most = 3;
    const question = questionOf(body, { most, limit: 0 });
    const allowances = [1, 2, 3].map((threads) => allowanceOf(question, threads));
    for (const threads of [1, 2, 3]) {
      const allowance = allowances[threads - 1];
      // (a small tree has fewer units than threads: a count above them needs no more than they do, and the most that fits is taken)
      const fits = [3, 2, 1].find((count) => allowances[count - 1] <= allowance);
      assert.deepEqual(admitPreflop({ ...question, limit: allowance }), { threads: fits, allowance: allowances[fits - 1], factors: FACTORS.get(body) }, `${body.seats} seats, the memory of ${threads}`);
    }
    const least = Math.min(...allowances);
    assert.deepEqual(admitPreflop({ ...question, limit: least - 1 }), { needed: allowances[0] });
  }
});

// (#581) The shares of the workers' bytes change between four and five seats and between six and seven (footprint.js ICM_WORKER_NATIVE).
// Each of the first four games fits on another number of threads with the share of the seats beside it. The next two would have got
// fewer threads than before #581 with a share of 0.65, and the last does: each of its workers counts for more than before (accepted).
test('a prize-money game where the share changes fits on the threads it was given; six seats get no fewer than before, nine one fewer of sixteen', () => {
  for (const [seats, bb, anteBbPercent, gib, most, before, threads] of [
    [4, 100, 100, 2.25, 10, 0, 7], // with five seats' share 5
    [5, 100, 0, 3, 10, 0, 6], // without one 9, with seven seats' 3
    [6, 60, 100, 4, 10, 0, 5], // 9, 2
    [7, 40, 0, 4, 10, 1, 6], // with six seats' share 10
    [6, 100, 100, 6.75, 10, 10, 10], // with 0.65 9
    [6, 100, 100, 8, 16, 16, 16], // 13
    [9, 100, 100, 15.75, 16, 16, 15],
  ]) {
    const question = questionOf({ seats, stacksBb: Array(seats).fill(bb), anteBbPercent, payouts: 'sng-50-30-20' }, { most, limit: solverMemory(gib * 1024 ** 3) });
    const said = admitPreflop(question);
    assert.equal(said.threads, threads, `${seats} seats of ${bb}BB, ante ${anteBbPercent}%, ${gib} GiB, ${most} threads`);
    assert.ok(said.threads >= before || seats === 9);
  }
});

test('a thread of its own says the same, and is gone by the time it is answered', async () => {
  for (const body of [HU, SIX_ICM]) {
    const all = questionOf(body, { most: 4, limit: 2 ** 50 });
    const cases = [all, { ...all, limit: allowanceOf(all, 1) }, { ...all, limit: 1000 }];
    for (const question of cases) {
      const admission = startAdmission(question, { reckon: () => { throw new Error('reckoned here'); } });
      assert.deepEqual(await admission.answer, admitPreflop(question));
      assert.equal(admission.gone, true);
    }
  }
});

test('an answer is given once the thread is gone, not as it comes', async () => {
  const { thread, admission } = held();
  const seen = settledOf(admission.answer);
  thread.emit('message', { threads: 2, allowance: 900, factors: null });
  await ticks();
  assert.deepEqual([seen.state, admission.gone], ['pending', false]);
  thread.emit('exit', 0);
  await ticks();
  assert.deepEqual([seen.state, seen.value, admission.gone, thread.asked], ['answered', { threads: 2, allowance: 900, factors: null }, true, 0]);
});

test('a thread that runs out of memory: the start failed; one that dies otherwise, ends without a word or says what is no answer is answered here', async () => {
  for (const error of [Object.assign(new Error('out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }), new RangeError('Array buffer allocation failed')]) {
    const { thread, admission } = held();
    const seen = settledOf(admission.answer);
    thread.emit('error', error);
    thread.emit('exit', 1);
    await ticks();
    assert.deepEqual(seen, FAILED, error.message);
    await assert.rejects(startAdmission({ most: 4, limit: 1000 }, { makeThread: () => { throw error; }, reckon: () => HERE }).answer, { code: 'LAB_FAILED' });
  }
  // (what a service finds whose files on the disk are of another version by now: this module gone, or its answer another)
  const right = { threads: 2, allowance: 900, factors: 'a'.repeat(64) };
  const wrong = [undefined, null, {}, 7, { ...right, threads: 5 }, { ...right, threads: 0 }, { ...right, threads: 1.5 }, { ...right, allowance: 1001 },
    { threads: 2 }, { threads: 2, allowance: 900 }, { ...right, allowance: Number.NaN }, { ...right, factors: 'a' }, { ...right, factors: { toString: null } }, { needed: 1000 }, { needed: '2000' }, { needed: 2000, threads: 2 }];
  for (const said of wrong) {
    const { thread, admission } = held();
    const seen = settledOf(admission.answer);
    if (said !== undefined) thread.emit('message', said);
    else thread.emit('error', Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' }));
    thread.emit('exit', 0);
    await ticks();
    assert.deepEqual(seen, { state: 'answered', value: HERE }, JSON.stringify(said));
  }
  for (const said of [right, { ...right, factors: null }, { needed: 1001 }]) {
    const { thread, admission } = held();
    const seen = settledOf(admission.answer);
    thread.emit('message', said);
    thread.emit('exit', 0);
    await ticks();
    assert.deepEqual(seen, { state: 'answered', value: said });
  }
});

test('a thread that cannot be made: answered here, or the start failed when that fails too; nothing is left', async () => {
  const makeThread = () => { throw new Error('no thread'); };
  const question = questionOf(HU, { most: 2, limit: 2 ** 50 });
  const admission = startAdmission(question, { makeThread });
  assert.deepEqual(await admission.answer, admitPreflop(question));
  assert.equal(admission.gone, true);
  await admission.end();
  await assert.rejects(startAdmission({ most: 4, limit: 1000 }, { makeThread }).answer, { code: 'LAB_FAILED' });
});

test('a thread that does not answer in time is ended, and the start failed; one that does not end is told of as it is, until it does', async () => {
  {
    const { thread, admission } = held({ deadlineMs: 5 });
    await assert.rejects(admission.answer, { code: 'LAB_FAILED' });
    assert.deepEqual([thread.asked, admission.gone], [1, true]);
  }
  const { thread, admission } = held({ deadlineMs: 5, terminateMs: 5, stubborn: true });
  await assert.rejects(admission.answer, { code: 'LAB_FAILED' });
  assert.deepEqual([thread.asked, admission.gone, thread.held], [1, false, false], 'it holds the process no longer');
  await assert.rejects(admission.end(), { code: 'LAB_FAILED' });
  assert.deepEqual([thread.asked, thread.held], [2, false], 'it is asked again');
  thread.stubborn = false;
  await admission.end();
  assert.deepEqual([thread.asked, admission.gone], [3, true]);
});

test('ended while it reckons: the start is refused once the thread is gone, whatever it had said', async () => {
  for (const said of [null, { threads: 2, allowance: 900, factors: null }]) {
    const { thread, admission } = held();
    const seen = settledOf(admission.answer);
    if (said) thread.emit('message', said);
    const ending = admission.end();
    await ending;
    await ticks();
    assert.deepEqual([seen, thread.asked, admission.gone], [FAILED, 1, true]);
    // (over: nothing is asked of it again)
    await admission.end();
    assert.equal(thread.asked, 1);
  }
  // the real one, in the middle of a nine-seat reckoning
  const admission = startAdmission(questionOf({ seats: 9, stacksBb: Array(9).fill(100), anteBbPercent: 100, payouts: 'mtt-ft-9' }, { most: 8, limit: 1000 }));
  const seen = settledOf(admission.answer);
  await admission.end();
  await ticks();
  assert.deepEqual([seen, admission.gone], [FAILED, true]);
});

test('its limits: a minute for the whole of it, and the heap the largest tree finishes in with room to spare', () => {
  assert.deepEqual(ADMISSION_LIMITS, { deadlineMs: 60_000, terminateMs: 5_000, heapMb: 512, youngMb: 32 });
});
