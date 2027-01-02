// The lab service and its HTTP routes for the lab's views and the flop's trainer (#445 PR-D): what is read besides a
// node is read at the revision the caller saw and said only while the solve stands there (design 2a); one long read of a
// solve goes to its solver at a time; a flop solve's question has a flop's id, lives as a turn or river question does, and
// its answer is kept in the record apart (design 7); an equity that would take too long is refused with how long. The
// solver is the child's own job in this process, on stand-in kernel workers (test/helpers/lab-flop-worker.mjs).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labGate } from '../tools/drill-cli.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { flopWorkers, openRun } from './helpers/lab-flop-worker.mjs';
import { FLOP_MAX_ACTIONS, flopShape } from '../training/solver/flop-limits.js';
import { layoutOf } from '../training/solver/kernel-spot.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { TREE_PRESETS } from '../training/solver/presets.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));
const unhandled = [];
process.on('unhandledRejection', (reason) => { unhandled.push(reason); });
after(() => { assert.deepEqual(unhandled, []); });

const TOKEN = 'lab-views-token';
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 5 };
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const TURN = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'light' };
const QUICK = [{ AA: 1, KQs: 1, T9s: 1 }, { QQ: 1, AKo: 1, JTs: 1 }];
const ICM = { stacks: [30, 25, 20, 10, 15, 12], payouts: 'sng-50-30-20' };

const training = (store, name) => path.join(store, '.training', name);
const fileOf = (store, name) => (fs.existsSync(training(store, name)) ? fs.readFileSync(training(store, name), 'utf8') : null);
const rowsOf = (store, name) => (fileOf(store, name) === null ? [] : JSON.parse(fileOf(store, name)).rows);
const session = (store, value) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); if (value === null) fs.rmSync(training(store, 'drill-session.json'), { force: true }); else fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify(value)); };
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const errorOf = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error('nothing was refused'); };
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what = 'it happens') { for (let k = 0; k < 4000; k += 1) { const got = await found(); if (got) return got; await sleep(2); } throw new Error(`not in time: ${what}`); }

const stores = createOwnedTempDir('lab-views');
const newStore = () => fs.mkdtempSync(path.join(stores, 'store-'));

/** A lab on a store of its own, its solver in this process. */
function lab(t, { workers = {}, ...options } = {}) {
  const store = options.store ?? newStore();
  const solver = flopWorkers(workers);
  const service = createLabService({ storeDir: store, createWorker: solver.createWorker, threads: () => 2, playing: () => false, maxThreads: 8, ...options });
  t.after(() => service.dispose().catch(() => {}));
  const spot = async (input = FLOP, ranges = QUICK) => {
    const { spotId } = await service.spot(input, () => {});
    return ranges ? (await service.editSpot({ spotId, ranges }, () => {})).spotId : spotId;
  };
  const solved = async (spotId, options = {}) => {
    const { solveId } = await service.solve({ spotId, ...options });
    return until(async () => { const status = await service.status(solveId); return status.state === 'running' || status.state === 'starting' ? null : status; }, 'the solve ends');
  };
  return { store, service, made: solver.made, spot, solved };
}
async function served(t, options) {
  const it = lab(t, options);
  const handle = await startDrillServer({ storeDir: it.store, token: TOKEN, labService: it.service });
  t.after(() => handle.close());
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, text: await response.text() };
  };
  const json = async (...args) => { const { status, text } = await ask(...args); return { status, ...JSON.parse(text) }; };
  return { ...it, ask, json };
}
// What the solver was asked, of one type.
const postedOf = (worker, type) => worker.posted.filter((message) => message.type === type);

// ---------------------------------------------------------------- the revision asked for (design 2a)
test('what the views read and a flop solve\'s question are of the revision the caller saw: without it the route refuses, and the solver is not asked', async (t) => {
  const { json, spot, solved, service, made, store } = await served(t);
  const river = await solved(await spot(RIVER), { iterations: 4 });
  const before = made[0].posted.length;
  for (const body of [{ extra: true }, { equity: true }, { extra: true, equity: true, detail: 'AA' }]) {
    assert.deepEqual(await json('POST', 'node', { solveId: river.solveId, path: [], ...body }), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(body));
  }
  // `extra` and `equity` are asked for by name: true, or nothing.
  for (const body of [{ extra: false, revision: river.revision }, { equity: 1, revision: river.revision }, { extra: 'yes', revision: river.revision }]) {
    assert.deepEqual(await json('POST', 'node', { solveId: river.solveId, path: [], ...body }), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(body));
  }
  assert.equal(made[0].posted.length, before, 'the solver was asked nothing');
  // A turn or river question is asked for as it always was.
  assert.equal((await json('POST', 'deal', { solveId: river.solveId })).status, 200);
  // `apart` is asked for by name too: true, or nothing; the solver is not asked of any other.
  const asked = made[0].posted.length;
  for (const apart of [false, 'true', 1, null, {}]) {
    assert.deepEqual(await json('POST', 'deal', { solveId: river.solveId, revision: river.revision, apart }), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(apart));
  }
  assert.equal(made[0].posted.length, asked, 'the solver was asked nothing of them');
  // A chip spot's question asked for with it is what it is without: an id, its answer in the record of the turn and river.
  const chip = await json('POST', 'deal', { solveId: river.solveId, revision: river.revision, apart: true });
  assert.equal(chip.status, 200);
  assert.match(chip.question.questionId, /^[0-9a-f]{24}$/);
  assert.equal((await json('POST', 'answer', { questionId: chip.question.questionId, action: 0 })).status, 200);
  assert.equal(rowsOf(store, 'lab-trainer.json').length, 1);
  assert.equal(fileOf(store, 'lab-trainer-flop-icm.json'), null);
  const flop = await solved(await spot(), { iterations: 3, replace: river.solveId });
  const flopBefore = made[1].posted.length;
  assert.deepEqual(await json('POST', 'deal', { solveId: flop.solveId }), { status: 400, ok: false, code: 'USAGE' });
  assert.deepEqual(await json('POST', 'node', { solveId: flop.solveId, path: [], equity: true }), { status: 400, ok: false, code: 'USAGE' });
  // A grade missing only its revision, as before (r3): refused, and not sent.
  assert.deepEqual(await json('POST', 'grade', { solveId: flop.solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0 }), { status: 400, ok: false, code: 'USAGE' });
  assert.equal(made[1].posted.length, flopBefore);
  // With it, both are answered.
  const read = await json('POST', 'node', { solveId: flop.solveId, path: [], revision: flop.revision, extra: true, equity: true });
  assert.equal(read.status, 200);
  assert.ok(read.extra.classes.length > 0 && read.equity.classes.length > 0);
  const dealt = await json('POST', 'deal', { solveId: flop.solveId, revision: flop.revision });
  assert.equal(dealt.status, 200);
  assert.match(dealt.question.questionId, /^flop-[0-9a-f]{24}$/);
  void service;
});

test('an answer is said against the revision asked for, not the one the solver says it answered at: a solver that answered at a newer one is not heard', async (t) => {
  // A solver that drops the revision it is asked at (the child refuses another one itself: this is the service's own check).
  const solver = flopWorkers();
  const createWorker = () => {
    const worker = solver.createWorker();
    const post = worker.postMessage;
    worker.postMessage = (message) => {
      if (!['node', 'deal', 'grade'].includes(message.type)) return post.call(worker, message);
      const { revision, ...rest } = message;
      void revision;
      return post.call(worker, rest);
    };
    return worker;
  };
  for (const input of [FLOP, RIVER]) {
    const { store, service, spot, solved } = lab(t, { createWorker });
    const spotId = await spot(input);
    const { solveId, revision: before } = await solved(spotId, { iterations: 3 });
    // (A turn or river solve goes on by its spot.)
    const { solveId: still, revision: now } = await solved(spotId, { ...(input === FLOP ? { solveId } : {}), iterations: before + 1 });
    assert.deepEqual([still, now > before], [solveId, true]);
    const views = fileOf(store, 'grid-exposure-log.json');
    const asks = [['the views', (send) => service.node({ solveId, path: [], revision: before, extra: true }, send)]];
    if (input === FLOP) {
      asks.push(['a question', (send) => service.deal({ solveId, revision: before }, send)],
        ['a grade', (send) => service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision: before }, send)]);
    }
    for (const [what, asked] of asks) {
      const sent = [];
      assert.equal(await codeOf(asked((payload) => { sent.push(payload); })), 'LAB_STALE', `${input.street}: ${what}`);
      assert.deepEqual(sent, [], `${input.street}: ${what}: nothing was said`);
    }
    assert.equal(fileOf(store, 'grid-exposure-log.json'), views, 'no view was recorded');
    // At the revision the solve stands at, the same reads are answered.
    const sent = [];
    await service.node({ solveId, path: [], revision: now, extra: true }, (payload) => { sent.push(payload); });
    assert.equal(sent.length, 1, input.street);
  }
});

test('a flop question is asked of the solver with the revision, the side and the seed: the side asked for, and the same seed the same question', async (t) => {
  let seed = 61;
  const { service, spot, solved, made } = lab(t, { dealSeed: () => seed });
  const { solveId, revision } = await solved(await spot(), { iterations: 4 });
  const first = await service.deal({ solveId, side: 1, revision }, () => {});
  const second = await service.deal({ solveId, side: 1, revision }, () => {});
  const deals = postedOf(made[0], 'deal');
  assert.deepEqual(deals.map(({ side, seed: given, revision: at }) => [side, given, at]), [[1, 61, revision], [1, 61, revision]]);
  assert.equal(first.question.side, 1);
  const { questionId: _a, ...one } = first.question;
  const { questionId: _b, ...two } = second.question;
  assert.deepEqual(one, two, 'the same seed, the same question');
  assert.notEqual(first.question.questionId, second.question.questionId, 'each is a question of its own');
  seed = 5;
  const other = await service.deal({ solveId, side: 0, revision }, () => {});
  assert.deepEqual(postedOf(made[0], 'deal').at(-1).seed, 5);
  assert.equal(other.question.side, 0);
  // A node with the views asks for them by name, with the revision; a node without them asks for nothing else.
  await service.node({ solveId, path: [], revision, extra: true, equity: true }, () => {});
  await service.node({ solveId, path: [0], revision }, () => {});
  const nodes = postedOf(made[0], 'node');
  assert.deepEqual(nodes.slice(-2).map(({ id: _id, type: _type, ...body }) => body), [
    { path: [], side: null, hand: null, detail: null, revision, extra: true, equity: true },
    { path: [0], side: null, hand: null, detail: null, revision },
  ]);
  // One that names a hand says the service takes the value of a hand outside the ranges (#542), and so does a grade.
  await service.node({ solveId, path: [], side: 0, hand: ['Ah', 'Ad'], revision }, () => {});
  await service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision }, () => {});
  assert.deepEqual([postedOf(made[0], 'node').at(-1).outsideValues, postedOf(made[0], 'grade').at(-1).outsideValues], [true, true]);
});

test('an answer held at the gate while the solve goes past the revision it was asked at is not said: no question, no record, no chart view', async (t) => {
  let holding = null;
  const { store, service, spot, solved } = lab(t, { gate: async (dir, hooks) => { const wait = holding; holding = null; if (wait) await wait; return labGate(dir, hooks); } });
  const spotId = await spot();
  const { solveId } = await solved(spotId, { iterations: 3 });
  const views = fileOf(store, 'grid-exposure-log.json');
  for (const what of ['a question', 'the views', 'a grade']) {
    // The solve stands where the last one left it; each answer is asked at that revision, and held while it goes one further.
    const at = (await service.status(solveId)).revision;
    let open;
    holding = new Promise((resolve) => { open = resolve; });
    const sent = [];
    const send = (payload) => { sent.push(payload); };
    const asked = what === 'a question' ? service.deal({ solveId, revision: at }, send)
      : what === 'the views' ? service.node({ solveId, path: [], revision: at, extra: true, equity: true }, send)
        : service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0, revision: at }, send);
    await until(() => holding === null, `${what} reaches the gate`);
    await solved(spotId, { solveId, iterations: at + 1 });
    open();
    assert.equal(await codeOf(asked), 'LAB_STALE', what);
    assert.deepEqual(sent, [], `${what}: nothing was said`);
  }
  assert.equal(fileOf(store, 'grid-exposure-log.json'), views, 'no view was recorded');
  assert.equal(fileOf(store, 'lab-trainer-flop-icm.json'), null);
  assert.equal(fileOf(store, 'lab-trainer.json'), null);
});

test('a flop question\'s answer held at the gate: gone once the solve went past its revision, not found once its worker was lost; no grade and no row either way', async (t) => {
  let holding = null;
  const { store, service, spot, solved, made } = lab(t, { gate: async (dir, hooks) => { const wait = holding; holding = null; if (wait) await wait; return labGate(dir, hooks); } });
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 3 });
  for (const what of ['moved on', 'lost']) {
    const at = (await service.status(solveId)).revision;
    const { question } = await service.deal({ solveId, revision: at }, () => {});
    let open;
    holding = new Promise((resolve) => { open = resolve; });
    const answered = service.answer({ questionId: question.questionId, action: 0 }, () => {});
    await until(() => holding === null, 'the answer reaches the gate');
    if (what === 'moved on') await solved(spotId, { solveId, iterations: at + 1 });
    else {
      // Lost, and heard to be (what was not heard yet when the gate is passed is the window design 2a does not cover).
      made[0].lose();
      await until(async () => (await service.status(solveId)).state === 'failed', 'the failure is heard');
    }
    open();
    // (A failed solve is let go of: its question is answered as a turn or river question of a failed solve is, LAB_NOT_FOUND.)
    assert.equal(await codeOf(answered), what === 'moved on' ? 'LAB_QUESTION_GONE' : 'LAB_NOT_FOUND', what);
  }
  assert.equal(fileOf(store, 'lab-trainer-flop-icm.json'), null);
  void revision;
});

// ---------------------------------------------------------------- one long read at a time (design 2a)
test('one long read of a solve goes to its solver at a time: the next waits in the service, a stop does not wait behind it', async (t) => {
  const { service, spot, solved, made } = lab(t);
  const spotId = await spot(RIVER);
  const { solveId, revision } = await solved(spotId, { iterations: 4 });
  const worker = made[0];
  const release = worker.hold();
  const first = service.node({ solveId, path: [], revision, equity: true }, () => {});
  const second = service.node({ solveId, path: [0], revision, equity: true }, () => {});
  const third = service.node({ solveId, path: [1], revision, equity: true }, () => {});
  await until(() => postedOf(worker, 'node').length >= 1, 'the first read is out');
  await sleep(20);
  const stop = service.stop(solveId);
  await until(() => postedOf(worker, 'stop').length === 1, 'the stop is out');
  assert.equal(postedOf(worker, 'node').filter((message) => message.equity).length, 1, 'one long read at a time');
  release();
  const answers = await Promise.all([first, second, third]);
  await stop;
  assert.deepEqual(answers.map((answer) => answer.equity.classes.length > 0), [true, true, true]);
  // In the order they came, each after the last was answered; the stop before the second.
  const order = worker.posted.map((message) => (message.type === 'node' ? JSON.stringify(message.path) : message.type)).filter((entry) => entry !== 'status');
  assert.deepEqual(order.slice(order.indexOf('[]')), ['[]', 'stop', '[0]', '[1]']);
  // Short reads are not held behind long ones.
  const release2 = worker.hold();
  const long = service.node({ solveId, path: [], revision, equity: true }, () => {});
  const short = service.node({ solveId, path: [0], revision }, () => {});
  await until(() => postedOf(worker, 'node').length >= 5, 'the short read is out as well');
  release2();
  await Promise.all([long, short]);
});

test('a grade and a question are short reads as well: with every place of their solve taken by long reads, each goes to the solver beside them and is answered', async (t) => {
  const { service, spot, solved, made } = lab(t, { limits: undefined });
  const spotId = await spot(RIVER);
  const { solveId, revision } = await solved(spotId, { iterations: 4 });
  const worker = made[0];
  const release = worker.hold();
  // As many long reads as a solve has places: one out at the solver, the others waiting in the service.
  const long = [];
  for (let k = 0; k < LAB_LIMITS.pending; k += 1) long.push(service.node({ solveId, path: [], revision, equity: true }, () => {}).then(() => 'ok', (error) => error.code));
  await until(() => postedOf(worker, 'node').filter((message) => message.equity).length === 1, 'the first long read is out');
  const grade = service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Ad'], action: 0 }, () => {}).then(() => 'ok', (error) => error.code);
  const question = service.deal({ solveId, revision }, () => {}).then(() => 'ok', (error) => error.code);
  await until(() => postedOf(worker, 'grade').length === 1 && postedOf(worker, 'deal').length === 1, 'the grade and the question are out beside the long read');
  assert.equal(postedOf(worker, 'node').filter((message) => message.equity).length, 1, 'the long reads still wait their turns');
  release();
  assert.deepEqual(await Promise.all([grade, question]), ['ok', 'ok']);
  assert.deepEqual(await Promise.all(long), Array(LAB_LIMITS.pending).fill('ok'));
});

test('a flop read that waited behind another asks the gate as its turn comes: a run opened meanwhile keeps it from the solver, GRID_LOCKED', async (t) => {
  let gates = 0;
  const { store, json, spot, solved, made } = await served(t, { gate: (dir, hooks) => { gates += 1; return labGate(dir, hooks); } });
  const { solveId, revision } = await solved(await spot(), { iterations: 4 });
  const equityReads = () => postedOf(made[0], 'node').filter((message) => message.equity).length;
  const release = made[0].hold();
  const first = json('POST', 'node', { solveId, path: [], revision, equity: true });
  await until(() => equityReads() === 1, 'the first read is out');
  // The second passes the gate as it comes, and waits for the first (it has passed it before the run opens).
  const passed = gates;
  const second = json('POST', 'node', { solveId, path: [], revision, equity: true });
  await until(() => gates > passed, 'the second passed the gate as it came');
  await sleep(20);
  session(store, openRun());
  release();
  assert.deepEqual(await first, { status: 409, ok: false, code: 'GRID_LOCKED' });
  assert.deepEqual(await second, { status: 409, ok: false, code: 'GRID_LOCKED' });
  await sleep(50);
  assert.equal(equityReads(), 1, 'nothing of the second reached the solver');
  // Once the run is over, a read is answered.
  session(store, null);
  assert.equal((await json('POST', 'node', { solveId, path: [], revision, equity: true })).status, 200);
});

test('long reads of one solve wait in the service, one at its solver: past as many as a solve has places they are refused LAB_BUSY, the first come answered', async (t) => {
  const { service, spot, solved, made } = lab(t, { limits: undefined });
  const spotId = await spot(RIVER);
  const { solveId, revision } = await solved(spotId, { iterations: 4 });
  const release = made[0].hold();
  const reads = [];
  for (let k = 0; k < 40; k += 1) reads.push(service.node({ solveId, path: [], revision, equity: true }, () => {}).then(() => 'ok', (error) => error.code));
  await sleep(30);
  // One at the solver, the others waiting here (not in the solver's places: a turn or river request would still get one).
  assert.equal(postedOf(made[0], 'node').filter((message) => message.equity).length, 1);
  release();
  const codes = await Promise.all(reads);
  // As many as a solve has places (the one at the solver among them), the first come.
  const answered = LAB_LIMITS.pending;
  assert.deepEqual(codes, [...Array(answered).fill('ok'), ...Array(40 - answered).fill('LAB_BUSY')]);
});

test('a long read out at the solver counts against the places until it is answered: reads that come one by one after it is out are refused past them', async (t) => {
  const { service, spot, solved, made } = lab(t, { limits: undefined });
  const spotId = await spot(RIVER);
  const { solveId, revision } = await solved(spotId, { iterations: 4 });
  const release = made[0].hold();
  const reads = [service.node({ solveId, path: [], revision, equity: true }, () => {}).then(() => 'ok', (error) => error.code)];
  await until(() => postedOf(made[0], 'node').filter((message) => message.equity).length === 1, 'the first read is out');
  // Each in a turn of its own, the first already at the solver.
  for (let k = 0; k < LAB_LIMITS.pending; k += 1) {
    reads.push(service.node({ solveId, path: [], revision, equity: true }, () => {}).then(() => 'ok', (error) => error.code));
    await sleep(2);
  }
  release();
  const codes = await Promise.all(reads);
  assert.deepEqual(codes, [...Array(LAB_LIMITS.pending).fill('ok'), 'LAB_BUSY']);
});

// ---------------------------------------------------------------- equity that would take too long
test('an equity that takes longer than its limit is refused with how long and the limit, over HTTP; the node without it is answered', async (t) => {
  let clock = 0;
  let racing = false;
  const { json, spot, solved } = await served(t, { workers: { now: () => (racing ? (clock += 3000) : clock) } });
  const { solveId, revision } = await solved(await spot(RIVER), { iterations: 4 });
  racing = true;
  const refused = await json('POST', 'node', { solveId, path: [], revision, equity: true });
  racing = false;
  assert.equal(refused.status, 400);
  assert.deepEqual([refused.code, refused.reason, refused.limit], ['LAB_SPEC_INVALID', 'equity-cost', 2000]);
  assert.equal(refused.needed, 3000, JSON.stringify(refused));
  assert.deepEqual(Object.keys(refused).sort(), ['code', 'limit', 'needed', 'ok', 'reason', 'status']);
  const plain = await json('POST', 'node', { solveId, path: [], revision, extra: true });
  assert.equal(plain.status, 200);
  assert.ok(plain.extra.classes.length > 0);
});

test('a turn or river views read refused while a measurement run is open says GRID_LOCKED: its numbers, and any other refusal of it, go through the gate', async (t) => {
  let clock = 0;
  let racing = false;
  const { store, json, spot, solved, made } = await served(t, { workers: { now: () => (racing ? (clock += 3000) : clock) } });
  const { solveId, revision } = await solved(await spot(RIVER), { iterations: 4 });
  session(store, openRun());
  racing = true;
  const refused = await json('POST', 'node', { solveId, path: [], revision, equity: true });
  racing = false;
  assert.deepEqual(refused, { status: 409, ok: false, code: 'GRID_LOCKED' }, 'how long it would take is not said');
  // A refusal found before the solver is asked, of a read with the views, is said inside the gate as well: the child's
  // (another revision), and the service's own before the child is asked (a solve it does not know, r4).
  assert.deepEqual(await json('POST', 'node', { solveId, path: [], revision: revision + 1, extra: true }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  const unknown = `${solveId.slice(0, -1)}${solveId.endsWith('0') ? '1' : '0'}`;
  assert.deepEqual(await json('POST', 'node', { solveId: unknown, path: [], revision, extra: true }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  // (Without the views, a solve it does not know is said as it always was.)
  assert.equal((await json('POST', 'node', { solveId: unknown, path: [] })).code, 'LAB_NOT_FOUND');
  // As before (main's bytes): a node read without the views refused while a run is open is said as it always was.
  assert.deepEqual(await json('POST', 'node', { solveId, path: [9] }), { status: 400, ok: false, code: 'LAB_SPEC_INVALID' });
  // Once the run is over, the same reads are refused with what refused them.
  session(store, null);
  racing = true;
  const open = await json('POST', 'node', { solveId, path: [], revision, equity: true });
  racing = false;
  assert.deepEqual([open.status, open.code, open.reason, open.needed], [400, 'LAB_SPEC_INVALID', 'equity-cost', 3000]);
  assert.equal((await json('POST', 'node', { solveId, path: [], revision: revision + 1, extra: true })).code, 'LAB_STALE');
  assert.equal((await json('POST', 'node', { solveId: unknown, path: [], revision, extra: true })).code, 'LAB_NOT_FOUND');
  assert.ok(made.length > 0);
});

test('an equity refused for its cost, held at the gate while its solve is lost or replaced: how long it would take is not said (r4 of #445 PR-D)', async (t) => {
  for (const what of ['lost', 'replaced']) {
    let clock = 0;
    let racing = false;
    let holding = null;
    const { service, spot, solved, made } = lab(t, { workers: { now: () => (racing ? (clock += 3000) : clock) },
      gate: async (dir, hooks) => { const wait = holding; holding = null; if (wait) await wait; return labGate(dir, hooks); } });
    const spotId = await spot(RIVER);
    const { solveId, revision } = await solved(spotId, { iterations: 4 });
    let open;
    holding = new Promise((resolve) => { open = resolve; });
    racing = true;
    const sent = [];
    const asked = service.node({ solveId, path: [], revision, equity: true }, (payload) => { sent.push(payload); });
    await until(() => holding === null, `${what}: the refusal reaches the gate`);
    racing = false;
    if (what === 'lost') {
      made.at(-1).emit('exit', 1);
      const statusOf = async () => service.status(solveId);
      await until(async () => (await codeOf(statusOf())) === 'LAB_NOT_FOUND' || (await statusOf()).state === 'failed', 'the loss is heard');
    } else {
      // (Another spot's solve takes its place: the same spot's would be the solve that stands.)
      const other = await spot(RIVER);
      assert.notEqual(other, spotId);
      await service.solve({ spotId: other, iterations: 2, replace: solveId });
      assert.equal(await codeOf((async () => service.status(solveId))()), 'LAB_NOT_FOUND');
    }
    open();
    const error = await asked.then(() => null, (refusal) => refusal);
    assert.ok(error, what);
    assert.equal(error.code, 'LAB_NOT_FOUND', `${what}: ${JSON.stringify(error)}`);
    assert.deepEqual([error.reason, error.needed, error.limit], [undefined, undefined, undefined], what);
    assert.deepEqual(sent, [], what);
  }
  // A flop's, held at the gate as its solve goes on past the revision asked about or loses a worker: the same.
  for (const what of ['moved on', 'lost']) {
    let clock = 0;
    let racing = false;
    let holding = null;
    // (Held is the gate's first passage after the equity ran past its limit: the refusal on its way out.)
    const { service, spot, solved, made } = lab(t, { workers: { now: () => (racing ? (clock += 3000) : clock) },
      gate: async (dir, hooks) => { if (clock > 0 && holding) { const wait = holding; holding = null; await wait; } return labGate(dir, hooks); } });
    const spotId = await spot();
    const { solveId } = await solved(spotId, { iterations: 3 });
    const at = (await service.status(solveId)).revision;
    let open;
    holding = new Promise((resolve) => { open = resolve; });
    racing = true;
    const asked = service.node({ solveId, path: [], revision: at, equity: true }, () => {});
    await until(() => holding === null, `${what}: the flop's refusal reaches the gate`);
    racing = false;
    if (what === 'moved on') await solved(spotId, { solveId, iterations: at + 1 });
    else {
      made[0].lose();
      await until(async () => (await service.status(solveId)).state === 'failed', 'the failure is heard');
    }
    open();
    const error = await asked.then(() => null, (refusal) => refusal);
    assert.ok(error && error.code !== 'LAB_SPEC_INVALID', `${what}: ${JSON.stringify(error)}`);
    assert.deepEqual([error.reason, error.needed, error.limit], [undefined, undefined, undefined], what);
    // (What became of it is said: moved on, or failed, r5.)
    assert.equal(error.code, what === 'moved on' ? 'LAB_STALE' : 'LAB_FAILED', what);
  }
  // A solve that stands where it was asked about: the refusal is said with its numbers (the control).
  let clock = 0;
  let racing = false;
  const { service, spot, solved } = lab(t, { workers: { now: () => (racing ? (clock += 3000) : clock) } });
  const { solveId, revision } = await solved(await spot(RIVER), { iterations: 4 });
  racing = true;
  const error = await service.node({ solveId, path: [], revision, equity: true }, () => {}).then(() => null, (refusal) => refusal);
  assert.deepEqual([error?.code, error?.reason, error?.needed], ['LAB_SPEC_INVALID', 'equity-cost', 3000]);
});

// ---------------------------------------------------------------- the flop's trainer (design 7)
test('a flop question: dealt with a flop\'s id, answered once and recorded apart, the same answer again the same reply, another refused', async (t) => {
  const AT = '2026-12-21T05:06:07.000Z';
  const { store, json, ask, spot, solved } = await served(t, { dealSeed: () => 100003, gate: (dir, hooks) => labGate(dir, { ...hooks, clock: () => AT }) });
  const { solveId, revision } = await solved(await spot(), { iterations: 4 });
  const dealt = await json('POST', 'deal', { solveId, revision });
  assert.equal(dealt.status, 200);
  const { question } = dealt;
  assert.match(question.questionId, /^flop-[0-9a-f]{24}$/);
  const first = await ask('POST', 'answer', { questionId: question.questionId, action: 0 });
  assert.equal(first.status, 200, first.text);
  const reply = JSON.parse(first.text);
  assert.equal(reply.recorded, true);
  assert.equal(typeof reply.grade.gapShare === 'number' || reply.grade.comparable === false, true);
  const again = await ask('POST', 'answer', { questionId: question.questionId, action: 0 });
  assert.equal(again.text, first.text, 'the same reply, to the byte');
  const other = await json('POST', 'answer', { questionId: question.questionId, action: 1 });
  assert.deepEqual([other.status, other.code], [409, 'LAB_ANSWERED']);
  const rows = rowsOf(store, 'lab-trainer-flop-icm.json');
  assert.equal(rows.length, 1, 'one row');
  assert.equal(rows[0].at, AT, 'at the time of the gate it was said in');
  assert.deepEqual(rows[0].spot.street, 'flop');
  assert.deepEqual([rows[0].spot.utility, rows[0].spot.depth, rows[0].spot.ante], ['chip', 5, null]);
  assert.equal(fileOf(store, 'lab-trainer.json'), null, 'the record compared over time has nothing of it');
  // The trends count it apart, and only that.
  const trends = await json('POST', 'trainer-history', { period: 'all' });
  assert.deepEqual([trends.flopIcm.answers, trends.flopIcm.flop.totals.answers, trends.flopIcm.flop.totals.excluded.otherVersion, trends.flopIcm.tournament.totals.answers], [1, 1, 0, 0]);
  assert.equal(trends.totals.answers, 0);
  // While a measurement run is open nothing of them is said.
  session(store, openRun());
  assert.deepEqual(await json('POST', 'trainer-history', { period: 'all' }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  session(store, null);
});

test('a flop solve\'s question on the turn has a flop\'s id too; one past the revision it was drawn at, or of a solve replaced, is gone; during a run it is GRID_LOCKED', async (t) => {
  const { store, json, service, spot, solved } = await served(t);
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 4 });
  // Questions until one on the turn comes up (the service draws each with a seed of its own).
  let turn = null;
  for (let k = 0; k < 400 && !turn; k += 1) {
    const { question } = await service.deal({ solveId, revision }, () => {});
    if (question.node.street === 'turn') turn = question;
  }
  assert.ok(turn, 'a question on the turn came up');
  assert.match(turn.questionId, /^flop-/);
  // That very question is answered, and kept apart.
  const graded = await json('POST', 'answer', { questionId: turn.questionId, action: 0 });
  assert.equal(graded.status, 200);
  assert.equal(graded.recorded, true);
  const pending = await service.deal({ solveId, revision }, () => {});
  await solved(spotId, { solveId, iterations: revision + 2 });
  assert.deepEqual(await json('POST', 'answer', { questionId: pending.question.questionId, action: 0 }), { status: 409, ok: false, code: 'LAB_QUESTION_GONE' });
  const later = (await service.status(solveId)).revision;
  const kept = await service.deal({ solveId, revision: later }, () => {});
  // A river solve in its place: the flop's question is gone, and while a run is open it is behind the gate.
  const river = await solved(await spot(RIVER), { iterations: 3, replace: solveId });
  assert.deepEqual(await json('POST', 'answer', { questionId: kept.question.questionId, action: 0 }), { status: 409, ok: false, code: 'LAB_QUESTION_GONE' });
  session(store, openRun());
  assert.deepEqual(await json('POST', 'answer', { questionId: kept.question.questionId, action: 0 }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  assert.deepEqual(await json('POST', 'answer', { questionId: `flop-${'a'.repeat(24)}`, action: 0 }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  session(store, null);
  assert.equal(rowsOf(store, 'lab-trainer-flop-icm.json').length, 1);
  void river;
});

test('two first answers that cross: the same action gets the same grade, another LAB_ANSWERED, and there is one row (a flop question, a tournament turn question)', async (t) => {
  for (const [label, input, ranges, iterations] of [['flop', FLOP, QUICK, 4], ['tournament turn', { ...TURN, depth: 10, icm: ICM }, QUICK, 4]]) {
    for (const actions of [[0, 0], [0, 1]]) {
      const { store, service, spot, solved } = lab(t);
      const { solveId, revision } = await solved(await spot(input, ranges), { iterations });
      // A tournament spot's question carries an id when the page asks for it (`apart`), and only then: as before #445 PR-D, a
      // question of a page that does not ask is graded and has none. A flop's has one either way (no page before asked one).
      const plain = (await service.deal({ solveId, revision }, () => {})).question;
      assert.equal(Object.hasOwn(plain, 'questionId'), label === 'flop', `${label}: asked without apart`);
      const { question } = await service.deal({ solveId, revision, apart: true }, () => {});
      assert.ok(question.questionId, `${label}: the question has an id`);
      const replies = await Promise.all(actions.map((action) => service.answer({ questionId: question.questionId, action }, () => {}).then((reply) => reply, (error) => error.code)));
      if (actions[0] === actions[1]) assert.deepEqual(replies[0], replies[1], label);
      else assert.deepEqual(replies.filter((reply) => reply === 'LAB_ANSWERED').length, 1, `${label}: ${JSON.stringify(replies)}`);
      assert.equal(rowsOf(store, 'lab-trainer-flop-icm.json').length, 1, label);
      assert.equal(fileOf(store, 'lab-trainer.json'), null, label);
      // `apart` is the request's, not the solve's: the next question asked without it is as before.
      const after = (await service.deal({ solveId, revision }, () => {})).question;
      assert.equal(Object.hasOwn(after, 'questionId'), label === 'flop', `${label}: asked without apart after one with it`);
    }
  }
});

test('a tournament spot\'s node says what the pot is worth to the acting player there: of a decision below the root, not the root\'s (dd4)', async (t) => {
  const { service, solved } = lab(t);
  const { spotId } = await service.spot({ seated: 3, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'],
    tree: 'light', depth: 40, icm: { stacks: [40, 10, 40], payouts: [5000, 5000] } }, () => {});
  const status = await solved(spotId, { iterations: 6 });
  const node = await service.node({ solveId: status.solveId, path: [1], revision: status.revision, extra: true }, () => {});
  const player = node.node.player;
  assert.equal(node.extra.potValue, 1.844989);
  assert.equal(Math.round(status.icm.potValues[player] * 1000) / 1000, 1.277);
  assert.equal(node.node.pot, 8.25, 'the pot in chips');
  // A chip spot's node has no pot value of its own: its pot is in chips.
  const chips = await solved((await service.spot(RIVER, () => {})).spotId, { iterations: 3, replace: status.solveId });
  const plain = await service.node({ solveId: chips.solveId, path: [1], revision: chips.revision, extra: true }, () => {});
  assert.equal(Object.hasOwn(plain.extra, 'potValue'), false);
});

// ---------------------------------------------------------------- a played hand's flop decisions (design 8.3)
test('a played hand\'s flop decisions are asked for by street=flop, behind the gate: while a run is open GRID_LOCKED, the replay not read', async (t) => {
  let reads = 0;
  let opening = null;
  const replay = { rulesVersion: 2, blinds: [25, 50], actions: [], handNo: 1 };
  const it = await served(t, { readHand: async () => { reads += 1; if (opening) opening(); return { replay, game: { mode: 'tournament' } }; } });
  const { store, json, ask } = it;
  session(store, openRun());
  assert.deepEqual(await json('GET', 'hand?game=g1&hand=1&street=flop'), { status: 409, ok: false, code: 'GRID_LOCKED' });
  assert.equal(reads, 0, 'the replay was not read');
  // Said wrongly while a run is open: the same.
  assert.deepEqual(await json('GET', 'hand?game=g1&hand=x&street=flop'), { status: 409, ok: false, code: 'GRID_LOCKED' });
  session(store, null);
  assert.deepEqual(await json('GET', 'hand?game=g1&hand=1&street=turn'), { status: 400, ok: false, code: 'USAGE' });
  assert.deepEqual(await json('GET', 'hand?game=g1&hand=1&street=flop&street=flop'), { status: 400, ok: false, code: 'USAGE' });
  const listed = await json('GET', 'hand?game=g1&hand=1&street=flop');
  assert.equal(listed.status, 200);
  assert.deepEqual([listed.tournament, listed.decisions], [true, []]);
  // A run that opens once the replay was read and before the list is said: GRID_LOCKED.
  opening = () => { session(store, openRun()); };
  assert.deepEqual(await json('GET', 'hand?game=g1&hand=1&street=flop'), { status: 409, ok: false, code: 'GRID_LOCKED' });
  opening = null;
  session(store, null);
  void ask;
});

test('a played flop decision\'s spot (street: \'flop\') is made behind the gate: while a run is open GRID_LOCKED, whatever the replay or the tree would say', async (t) => {
  let reads = 0;
  let busy = false;
  let openBefore = null;
  const it = await served(t, { readHand: async () => {
    reads += 1;
    if (openBefore) openBefore();
    if (busy) throw Object.assign(new Error('busy'), { code: 'REPLAY_BUSY' });
    return { replay: { rulesVersion: 2, blinds: [25, 50], actions: [], handNo: 1 } };
  } });
  const { store, json } = it;
  session(store, openRun());
  for (const body of [{ decisionId: 'd-1-flop-6' }, { decisionId: 'd-1-flop-6', tree: 'huge' }, { decisionId: 'd-1-turn-9' }]) {
    busy = false;
    assert.deepEqual(await json('POST', 'hand-spot', { gameId: 'g1', handNo: 1, street: 'flop', ...body }), { status: 409, ok: false, code: 'GRID_LOCKED' }, JSON.stringify(body));
    busy = true;
    assert.deepEqual(await json('POST', 'hand-spot', { gameId: 'g1', handNo: 1, street: 'flop', ...body }), { status: 409, ok: false, code: 'GRID_LOCKED' }, JSON.stringify(body));
  }
  assert.equal(reads, 0, 'the replay was not read');
  // Another street names no flop: refused as main refuses the field it does not know.
  assert.deepEqual(await json('POST', 'hand-spot', { gameId: 'g1', handNo: 1, decisionId: 'd', street: 'turn' }), { status: 400, ok: false, code: 'USAGE' });
  session(store, null);
  // Outside a run: the tree first, then the replay (REPLAY_BUSY said in the gate), then the decision.
  assert.deepEqual(await json('POST', 'hand-spot', { gameId: 'g1', handNo: 1, decisionId: 'd-1-flop-6', street: 'flop', tree: 'huge' }), { status: 400, ok: false, code: 'LAB_SPEC_INVALID' });
  assert.equal(reads, 0);
  busy = true;
  const busyAnswer = await json('POST', 'hand-spot', { gameId: 'g1', handNo: 1, decisionId: 'd-1-flop-6', street: 'flop' });
  assert.equal(busyAnswer.code, 'REPLAY_BUSY');
  // A run that opens as the replay is read, just before it is refused as busy: the refusal is said in the gate, GRID_LOCKED.
  openBefore = () => { session(store, openRun()); };
  assert.deepEqual(await json('POST', 'hand-spot', { gameId: 'g1', handNo: 1, decisionId: 'd-1-flop-6', street: 'flop' }), { status: 409, ok: false, code: 'GRID_LOCKED' });
  assert.deepEqual(await json('GET', 'hand?game=g1&hand=1&street=flop'), { status: 409, ok: false, code: 'GRID_LOCKED' });
  // So says the service itself, the route aside.
  for (const asked of [(send) => it.service.handSpot({ gameId: 'g1', handNo: 1, decisionId: 'd-1-flop-6', street: 'flop', tree: 'minimal' }, send),
    (send) => it.service.handFlop({ gameId: 'g1', handNo: 1 }, send)]) {
    session(store, null);
    const sent = [];
    assert.equal(await codeOf(asked((payload) => { sent.push(payload); })), 'GRID_LOCKED');
    assert.deepEqual(sent, []);
  }
  openBefore = null;
  session(store, null);
  busy = false;
  const missing = await json('POST', 'hand-spot', { gameId: 'g1', handNo: 1, decisionId: 'd-1-flop-6', street: 'flop' });
  assert.equal(missing.status !== 200 || missing.eligible === false, true, JSON.stringify(missing));
});

// ---------------------------------------------------------------- a played flop decision's spot (design 8.1, 8.4)
const PLAYED = (flop, { preflop = { BTN: [['raise', 125]], BB: [['call']] }, holes = {}, board = ['Ks', '9d', '4c', '7h', '2s'], turn = { BB: [['check']], BTN: [['check']] } } = {}) => ({
  hero: 'BTN', holes: { user: ['As', 'Kd'], ...holes }, board, script: { preflop, flop, turn, river: { BB: [['check']], BTN: [['check']] } } });
const CHECKED = (size) => ({ BB: [['check'], ['call']], BTN: [['raise', size]] });
/** The lab's own spot of a played hand's first flop decision it can solve, or the refusal. */
async function playedSpot(t, game, tree, options = {}) {
  const { service } = lab(t, { readHand: async (_gameId, handNo) => ({ replay: game.replays[handNo - 1], ...(options.mode ? { game: { mode: options.mode } } : {}) }), ...options.lab });
  const listed = await service.handFlop({ gameId: game.gameId, handNo: options.handNo ?? 1 }, () => {});
  const row = listed.decisions.find((entry) => entry.street === 'flop' && entry.eligible);
  assert.ok(row, JSON.stringify(listed.decisions));
  const asked = service.handSpot({ gameId: game.gameId, handNo: options.handNo ?? 1, decisionId: row.decisionId, tree, street: 'flop' }, () => {});
  return { service, listed, made: await asked.then((made) => made, (error) => error) };
}
const templateCells = (spec) => layoutOf(prepareKernelSpot(spec, { maxBytes: Infinity }).templateSet, [1, 1]).cells;

test('a played flop decision\'s spot is counted on the templates the solver builds, the size it took among them: a tree the preset count takes can be too large (dd1)', async (t) => {
  const { playScriptedHands } = await import('./helpers/solver-replay-fixture.mjs');
  // 45BB, a single-raised pot of 5.5: the standard tree of it has exactly the most actions a flop spot may have.
  const preset = flopShape({ pot: 5.5, stack: 42.5, tree: { ...TREE_PRESETS.standard }, depth: 45 });
  assert.deepEqual([preset.actions, preset.maxActions, preset.taken], [FLOP_MAX_ACTIONS, FLOP_MAX_ACTIONS, true]);
  const game = await playScriptedHands(newStore(), { startStack: 2250, hands: [PLAYED(CHECKED(90)), PLAYED(CHECKED(130))] });
  // A size the standard tree has: the spot is the tree's own, at the limit, and taken.
  const atLimit = await playedSpot(t, game, 'standard');
  assert.equal(atLimit.made.eligible, true, JSON.stringify(atLimit.made));
  assert.deepEqual([atLimit.made.estimate.actions, atLimit.made.estimate.maxActions], [FLOP_MAX_ACTIONS, FLOP_MAX_ACTIONS]);
  assert.equal(atLimit.made.estimate.actions, templateCells(atLimit.made.spec));
  // A size it does not have is one more branch to solve: too large, though the preset's count would take it.
  const over = await playedSpot(t, game, 'standard', { handNo: 2 });
  assert.deepEqual([over.made.code, over.made.reason, over.made.maxActions, over.made.depth], ['LAB_TOO_LARGE', 'shape', FLOP_MAX_ACTIONS, 45]);
  assert.ok(over.made.actions > FLOP_MAX_ACTIONS, `${over.made.actions}`);
  assert.deepEqual(Object.keys(over.made).filter((key) => !['message', 'stack'].includes(key)).sort(), ['actions', 'code', 'depth', 'maxActions', 'reason']);
  // The light tree of it is taken, counted the same way.
  const light = await playedSpot(t, game, 'light', { handNo: 2 });
  assert.equal(light.made.eligible, true);
  assert.match(light.made.spotId, /^flop-/);
  assert.equal(light.made.estimate.actions, templateCells(light.made.spec));
  assert.ok(light.made.estimate.actions < FLOP_MAX_ACTIONS);
});

test('a played flop decision from deep stacks takes only trees smaller than the standard one of its pot; one that does not fit in memory is refused when it is solved', async (t) => {
  const { playScriptedHands } = await import('./helpers/solver-replay-fixture.mjs');
  // 100BB, a three-bet pot.
  const game = await playScriptedHands(newStore(), { startStack: 5000, hands: [PLAYED(CHECKED(300), { preflop: { BTN: [['raise', 125], ['call']], BB: [['raise', 550]] } })] });
  const deep = await playedSpot(t, game, 'standard');
  assert.deepEqual([deep.made.code, deep.made.reason, deep.made.depth], ['LAB_TOO_LARGE', 'shape', 100]);
  const standardOfPot = flopShape({ pot: 22.5, stack: 89, tree: { ...TREE_PRESETS.standard }, depth: 100 });
  assert.equal(deep.made.maxActions, standardOfPot.actions - 1, 'one less than the standard tree of its pot');
  assert.ok(deep.made.maxActions < FLOP_MAX_ACTIONS);
  const small = await playedSpot(t, game, 'light', { lab: { memory: () => 1 } });
  assert.equal(small.made.eligible, true);
  assert.equal(small.made.estimate.fits, false);
  const refused = await errorOf(small.service.solve({ spotId: small.made.spotId }));
  assert.deepEqual([refused.code, refused.reason, refused.limit], ['LAB_TOO_LARGE', 'memory', 1]);
});

test('a played flop decision\'s spot is made of the public actions up to it and the host\'s own cards: other seats\' cards, the board to come and what came after change nothing', async (t) => {
  const { playScriptedHands } = await import('./helpers/solver-replay-fixture.mjs');
  const one = await playScriptedHands(newStore(), { startStack: 2000, hands: [PLAYED(CHECKED(90))] });
  const others = { a: ['Qh', 'Qc'], b: ['Jh', 'Jc'], c: ['Th', 'Tc'], d: ['6h', '6c'], e: ['5h', '5c'] };
  const seats = Object.keys(one.positions?.[0] ?? {}).filter((id) => id !== 'user');
  const holes = Object.fromEntries(seats.map((id, k) => [id, Object.values(others)[k]]));
  assert.equal(seats.length, 5, 'every other seat is dealt what the test says');
  const two = await playScriptedHands(newStore(), { startStack: 2000, hands: [PLAYED(CHECKED(90), { holes, board: ['Ks', '9d', '4c', 'Ah', '3d'], turn: { BB: [['raise', 100]], BTN: [['call']] } })] });
  const made = [];
  for (const game of [one, two]) made.push((await playedSpot(t, game, 'minimal')).made);
  for (const it of made) assert.equal(it.eligible, true);
  assert.deepEqual([made[1].spec, made[1].hero], [made[0].spec, made[0].hero]);
  // Both contexts the same but for which game it is (r3): nothing of the other seats' cards or of what came after in either.
  const ofHand = ({ gameId, ...rest }) => rest;
  assert.deepEqual(ofHand(made[1].context), ofHand(made[0].context));
  for (const it of made) {
    const said = JSON.stringify([it.spec, it.hero, it.context]);
    for (const card of ['Qh', 'Qc', 'Jh', 'Jc', 'Th', 'Tc', '7h', '2s', 'Ah', '3d']) assert.equal(said.includes(`"${card}"`), false, `${card} is not in the spot`);
  }
});

test('a tournament hand\'s flop decisions are listed as one, and its spot is solved in chips', async (t) => {
  const { playScriptedHands } = await import('./helpers/solver-replay-fixture.mjs');
  const game = await playScriptedHands(newStore(), { startStack: 2000, hands: [PLAYED(CHECKED(90))] });
  const played = await playedSpot(t, game, 'minimal', { mode: 'tournament' });
  assert.equal(played.listed.tournament, true);
  assert.equal(played.made.eligible, true);
  assert.equal(played.made.spec.utility, undefined, 'in chips');
  assert.equal(played.made.spec.icm, undefined);
  const cash = await playedSpot(t, game, 'minimal');
  assert.equal(cash.listed.tournament, false);
  assert.deepEqual(played.made.spec, cash.made.spec);
});

test('a played flop decision\'s spot is solved with its line and the size taken, and the host\'s own hand is read and graded at that decision', async (t) => {
  const { playScriptedHands } = await import('./helpers/solver-replay-fixture.mjs');
  const game = await playScriptedHands(newStore(), { startStack: 2000, hands: [PLAYED({ BB: [['raise', 50]], BTN: [['call']] })] });
  const { service, made } = await playedSpot(t, game, 'minimal');
  assert.equal(made.eligible, true);
  assert.deepEqual(made.hero.hand, ['As', 'Kd']);
  assert.ok(made.spec.line.length > 0, 'the lead it faced is in its line');
  const { solveId } = await service.solve({ spotId: made.spotId, iterations: 3 });
  const status = await until(async () => { const now = await service.status(solveId); return now.state === 'running' || now.state === 'starting' ? null : now; }, 'the solve ends');
  assert.deepEqual([status.state, status.iteration], ['done', 3]);
  const { revision } = status;
  const read = await service.node({ solveId, path: made.hero.path, side: made.hero.side, hand: made.hero.hand, revision, extra: true }, () => {});
  assert.equal(read.node.player, made.hero.side, 'the decision is the host\'s');
  assert.deepEqual(read.node.hand.cards, made.hero.hand);
  assert.ok(read.extra.classes.length > 0);
  const graded = await service.grade({ solveId, path: made.hero.path, side: made.hero.side, hand: made.hero.hand, action: made.hero.action, revision }, () => {});
  assert.equal(graded.grade.action, made.hero.action);
  assert.equal(typeof graded.grade.comparable, 'boolean');
});

test('the health says labViews where the lab is offered and nowhere else, a value passed in is dropped, and the pages that read it before ignore it', async (t) => {
  const health = async (options) => {
    const handle = await startDrillServer({ storeDir: newStore(), token: TOKEN, ...options });
    t.after(() => handle.close());
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/health`, { headers: { 'x-drill-token': TOKEN, connection: 'close' } });
    return (await response.json()).capabilities;
  };
  const { service } = lab(t);
  const offered = await health({ labService: service, health: { capabilities: { labViews: 7 } } });
  assert.deepEqual([offered.solverLab, offered.pushFoldLab, offered.labViews], [1, 1, 1]);
  // (A service without the lab — `labEnabled: false`, as an older one's routes — says neither, whatever was passed in.)
  for (const options of [{ labEnabled: false, health: { capabilities: { labViews: 1, solverLab: 1 } } }, { labService: service, labEnabled: false, health: { capabilities: { labViews: 1 } } }]) {
    const none = await health(options);
    assert.deepEqual([Object.hasOwn(none, 'labViews'), Object.hasOwn(none, 'solverLab')], [false, false], JSON.stringify(options));
  }
  // The study page and the replay page (unchanged by #445) read solverLab and replayLibrary alone: what they make of a health is
  // the same with labViews and without it.
  const { labEntryHref, replayEntryState } = await import('../server/drill-public/drill.js');
  const { labViews: _views, ...before } = offered;
  for (const capabilities of [offered, before]) {
    assert.equal(labEntryHref({ ok: true, capabilities }, 'tok'), '/lab.html#token=tok');
    assert.deepEqual(replayEntryState({ ok: true, capabilities }, 'tok'), { href: '/replay.html#token=tok', message: '', retry: false });
  }
  const replay = fs.readFileSync(new URL('../server/drill-public/replay.js', import.meta.url), 'utf8');
  assert.equal(replay.includes('labViews'), false, 'the replay page does not read it');
});

test('the lab stopped with an equity read out at its solver and another waiting behind it: both are answered, and the stop is not held up by them', async (t) => {
  const { service, spot, solved, made } = lab(t);
  const { solveId, revision } = await solved(await spot(TURN, QUICK), { iterations: 4 });
  const equityReads = () => postedOf(made[0], 'node').filter((message) => message.equity).length;
  made[0].hold();
  const settle = (promise) => promise.then(() => 'answered', (error) => error.code ?? 'failed');
  const first = settle(service.node({ solveId, path: [], revision, extra: true, equity: true }, () => {}));
  await until(() => equityReads() === 1, 'the first read is out');
  const second = settle(service.node({ solveId, path: [], revision, extra: true, equity: true }, () => {}));
  await sleep(20);
  const started = Date.now();
  await service.dispose();
  assert.ok(Date.now() - started < 5000, `the stop took ${Date.now() - started} ms`);
  assert.equal(made[0].terminated, true, 'its solver ended');
  const said = await Promise.race([Promise.all([first, second]), sleep(5000).then(() => 'still waiting')]);
  assert.notEqual(said, 'still waiting');
  // (Refused, as a flop's read would be: a read with the views says its refusal inside the gate, and a closed lab has no gate
  // to pass, so whether a run is open cannot be said — STUDY_BUSY.)
  assert.deepEqual(said, ['STUDY_BUSY', 'STUDY_BUSY']);
  assert.equal(equityReads(), 1, 'the one waiting was not sent to a solver');
});

test('a flop question drawn at a revision is answered at it after the solve was told to go on and stopped before another iteration', async (t) => {
  // (The job waits at `pause` before each iteration once `gate` is set: the stop is heard there, and no iteration follows.)
  let gate = null;
  const { store, service, spot, solved, made } = lab(t, { workers: { pause: () => gate ?? Promise.resolve() } });
  const spotId = await spot();
  const { solveId, revision } = await solved(spotId, { iterations: 4 });
  const { question } = await service.deal({ solveId, revision }, () => {});
  const nodeAt = async () => { let said = null; await service.node({ solveId, path: [], revision, extra: true, equity: true }, (payload) => { said = payload; }); return JSON.stringify([said.node, said.extra, said.equity]); };
  // (A grade at that revision too, of the question's hand where it was dealt: nothing of it is recorded. It is not asked for
  // before the stop, so the one after is computed then, and held against the same grade of another service's solve of the same
  // spot to the same revision: the kernel's values do not depend on the run, r5.)
  const gradeOf = async (on, id) => { let said = null; await on.grade({ solveId: id, path: question.path, side: question.side, hand: question.hand, action: 0, revision }, (payload) => { said = payload; }); return JSON.stringify(said.grade); };
  const gradeAt = () => gradeOf(service, solveId);
  const reference = lab(t);
  const referred = await reference.solved(await reference.spot(), { iterations: 4 });
  assert.equal(referred.revision, revision);
  const graded = await gradeOf(reference.service, referred.solveId);
  const before = await nodeAt();
  assert.ok(JSON.parse(before)[2]?.classes?.length > 0 && JSON.parse(graded) !== null);
  let open;
  gate = new Promise((resolve) => { open = resolve; });
  await service.solve({ spotId, solveId, iterations: 50 });
  await until(() => made[0].types().includes('more'), 'told to go on');
  const stopping = service.stop(solveId).catch((error) => error);
  await until(() => made[0].said.some((message) => message.ok && message.result?.status && made[0].posted.some((sent) => sent.type === 'stop' && sent.id === message.id)), 'the stop heard');
  gate = null;
  open();
  await stopping;
  const status = await until(async () => { const now = await service.status(solveId); return now.state === 'running' || now.state === 'starting' ? null : now; }, 'the solve stands');
  assert.equal(status.revision, revision, 'no iteration since the question was drawn');
  // The strategy and the values are those the question was drawn from, byte for byte (r3), and so are the equities and a
  // grade computed after the stop (r4, r5).
  assert.equal(await nodeAt(), before);
  assert.equal(await gradeAt(), graded);
  const reply = await service.answer({ questionId: question.questionId, action: 0 }, () => {});
  assert.ok(reply.grade, JSON.stringify(reply));
  assert.equal(rowsOf(store, 'lab-trainer-flop-icm.json').length, 1);
});
