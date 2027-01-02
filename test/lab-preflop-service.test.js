// The lab service and its HTTP routes for a preflop solve (#498 PR-B1, DESIGN §11). The solver child is the product's job in
// this process: it picks its job by the first message as the child does (tools/lab-solver-child.js), and the preflop job runs the
// real runner on stand-in workers that run the real worker handler (test/helpers/preflop-workers.mjs). A postflop solve is the
// postflop job on stand-in kernels, as in test/lab-flop-service.test.js.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { createLabService, LAB_LIMITS, PREFLOP_ICM_DEADLINE_FACTOR, preflopDeadlineMs } from '../tools/lab-service.js';
import { createPushFoldLab, PUSHFOLD_LIMITS } from '../tools/pushfold-lab-service.js';
import { createLabJob, createLabSolve } from '../tools/lab-solver-job.js';
import { createPreflopJob } from '../tools/lab-solver-preflop-job.js';
import { startDrillServer } from '../tools/drill-server.js';
import { labGate } from '../tools/drill-cli.js';
import { labDescriptor, labSpecOf, labUtilityOf, preflopLabRequest } from '../training/preflop-solver/request.js';
import { estimatePreflopBytes } from '../training/preflop-solver/footprint.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { encodeResult } from '../training/preflop-solver/result.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { HEADER_BYTES, tableSpec } from '../training/pushfold/allin-format.js';
import { pushFoldTablesStatus } from '../tools/pushfold-tables.js';
import { writeCachedResult } from '../tools/preflop-cache.js';
import { solverThreads } from '../tools/solver-resources.js';
import { icmResults } from './helpers/preflop-icm-results.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { fakeWorkers } from './helpers/fake-solver-worker.mjs';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';
import { admissionHere, heldAdmissions } from './helpers/preflop-admissions.mjs';
import { startAdmission } from '../tools/lab-preflop-admission.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-preflop-token';
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 5 };
const PUSH_FOLD = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
const HU = { seats: 2, stacksBb: [15, 15], anteBbPercent: 0, payouts: null };
const META = ['code', 'elapsedMs', 'iteration', 'limitMs', 'maxIterations', 'phase', 'solveId', 'specHash', 'state'];
const SUMMARY = ['abstraction', 'anteBbPercent', 'claim', 'converged', 'ev', 'exploitability', 'gainTarget', 'gains', 'iterations', 'positions', 'root', 'seats', 'specHash', 'stacksBb', 'stopReason', 'utility'];
// (#498 PR-B2b) a heads-up request in prize money: ICM, its values in prize-equivalent big blinds
const HU_ICM = { ...HU, payouts: [6000, 4000] };
const ICM_UTILITY = { kind: 'icm', prizes: [6000, 4000], outcome: 'icm-outcome-v1' };
const pin = (name) => fs.readFileSync(new URL(`../training/data/${name}`, import.meta.url), 'utf8').split(/\s+/)[0];
const PINS = { pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') };
const hashOf = (body, gainTarget = 0.009) => labSpecOf(preflopLabRequest(body), { pins: PINS, gainTarget }).hash;
const tableBytes = (table) => HEADER_BYTES + tableSpec(table).cells * tableSpec(table).recordBytes;
/** What a solve of `body` on `threads` threads is let have: 1.7 times its estimate (#498 PR-B2a, DESIGN §12.5). */
function allowanceOf(body, threads) {
  const request = preflopLabRequest(body);
  const { spec, tables } = labSpecOf(request, { pins: PINS });
  // (a request in prize money: its model holds the ICM arrays too — #498 PR-B2b)
  return Math.ceil(1.7 * estimatePreflopBytes(spec, tables, labDescriptor(body.seats, { pair: tableBytes(2), triple: tableBytes(3) }, { icm: request.prizes !== undefined }), { threads }).total);
}
/** The bytes of a finished heads-up result of `body` (solved here, in this thread; in prize money for a body with prizes). */
function resultBytes(body, change = null) {
  const request = preflopLabRequest(body);
  const { spec, tables } = labSpecOf(request, { pins: PINS });
  const model = jointModel(2, { pair: pairSource(openAllin2(fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url)), PINS.pair)) }, { pair: PINS.pair }, { icm: request.prizes !== undefined });
  const solver = createPreflopSolver(spec, tables, model);
  while (!solver.step(25).done);
  const result = solver.result();
  if (change !== null) change(result);
  return encodeResult(result);
}

const stores = createOwnedTempDir('lab-preflop');
const fresh = (name) => fs.mkdtempSync(path.join(stores, `${name}-`));
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(found, what = 'it happens', ms = 20_000) {
  const end = Date.now() + ms;
  for (;;) { const got = await found(); if (got) return got; if (Date.now() > end) throw new Error(`not in time: ${what}`); await sleep(3); }
}
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const errorOf = async (promise) => { try { await promise; } catch (error) { return error; } throw new Error('nothing was refused'); };
const binaries = (dir) => (fs.existsSync(dir) ? fs.readdirSync(dir, { recursive: true }).map(String).filter((name) => name.endsWith('.bin')) : []);
const lossFiles = (dir) => binaries(dir).filter((name) => name.includes('node-loss'));
/** The files of the cache folder but those of what the nodes of a result lose (#626), of which there is none without its result. */
function cacheFiles(dir) {
  const files = binaries(dir).filter((name) => !name.includes('node-loss'));
  const names = new Set(files.map((name) => path.basename(name)));
  assert.deepEqual(lossFiles(dir).filter((name) => !names.has(path.basename(name))), [], 'losses without their result');
  return files;
}
const ticks = async (n = 4) => { for (let k = 0; k < n; k += 1) await new Promise((resolve) => { setImmediate(resolve); }); };

/**
 * Solver children in this process. Each picks its job by the first message it is told, as the real child does: a `preflopStart`
 * the preflop job (or `preflopJob(post)`, a stand-in), anything else the postflop job. `old` makes every child one of before B1
 * (the postflop job alone). Per child: `posted`, `said`, `hold(filter)` (what it says that `filter` takes waits until let out, and
 * `holding()` is how many wait; let out with `{ late: true }`, they reach the service even once the child is gone, as messages
 * already on their way can),
 * `lose()` (it dies), `unconfirmed` (its end is never confirmed).
 */
function children({ preflopJob = null, old = false } = {}) {
  const made = [];
  const createWorker = () => {
    const worker = new EventEmitter();
    const kernels = fakeWorkers();
    let job = null;
    const held = [];
    let filter = null;
    const deliver = (message, sent, late = false) => { if (worker.terminated && !late) return; worker.said.push(message); worker.emit('message', message); sent?.(); };
    const post = (message, sent) => {
      const copy = structuredClone(message);
      setImmediate(() => { if (filter?.(copy)) held.push([copy, sent]); else deliver(copy, sent); });
    };
    const choose = (first) => {
      if (!old && first.type === 'preflopStart') return preflopJob ? preflopJob(post, worker) : createPreflopJob({ post, createWorker: fakeWorkerFactory() });
      return createLabJob({ post, makeSolve: async (spec, resources) => createLabSolve(spec, { ...resources, createWorker: kernels.createWorker }) });
    };
    Object.assign(worker, {
      posted: [], said: [], terminated: false, unconfirmed: false, terminateCalls: 0,
      postMessage(message) {
        const copy = structuredClone(message);
        worker.posted.push(copy);
        setImmediate(() => { if (worker.terminated) return; job ??= choose(copy); job.handle(copy); });
      },
      async terminate() {
        worker.terminateCalls += 1;
        if (worker.unconfirmed) return new Promise(() => {});
        worker.terminated = true;
        setImmediate(() => worker.emit('exit', 1));
        return 1;
      },
      unref() {},
      hold(take) { filter = take; return ({ late = false } = {}) => { filter = null; for (const [message, sent] of held.splice(0)) deliver(message, sent, late); }; },
      holding: () => held.length,
      lose() { worker.terminated = true; worker.emit('exit', 1); },
      types: () => worker.posted.map(({ type }) => type),
    });
    made.push(worker);
    return worker;
  };
  return { createWorker, made };
}
// A stand-in preflop job that answers its start and then says nothing more (a solve that runs for as long as the test wants).
const stalled = (post) => {
  let notices = 0;
  return { handle(message) {
    if (message.type === 'threads') { notices += 1; post({ event: 'heard', notices }); return; }
    if (message.type === 'preflopStart') post({ id: message.id, ok: true, result: { status: { phase: 'iterating', iteration: 0, maxIterations: 3000, elapsedMs: 1 } }, notices });
    else post({ id: message.id, ok: false, code: 'LAB_NOT_READY', notices });
  } };
};
// The postflop solves and the push/fold solve, stood in for (no thread): a push/fold solve that runs until it is replaced. A thread
// that is `unconfirmed` is never confirmed gone by its termination; `confirm()` has it exit.
function stillPushFold(limits = PUSHFOLD_LIMITS) {
  const threads = [];
  const pushFold = createPushFoldLab({ limits, statusOf: () => ({ pair: 'present', triple: 'missing', tripleFile: '', build: [] }), load: () => undefined, makeThread: () => {
    const thread = Object.assign(new EventEmitter(), { posted: [], ended: 0, unconfirmed: false, unref() {},
      postMessage(message) { thread.posted.push(message.type); if (message.type === 'start') setImmediate(() => thread.emit('message', { id: message.id, ok: true, result: { progress: { state: 'running', iteration: 1 } } })); },
      async terminate() { thread.ended += 1; if (thread.unconfirmed) return new Promise(() => {}); setImmediate(() => thread.emit('exit', 1)); return 1; },
      confirm() { thread.unconfirmed = false; thread.emit('exit', 1); } });
    threads.push(thread);
    return thread;
  } });
  return { pushFold, threads };
}

/**
 * A lab on a store of its own with a cache folder of its own. `gate.closed` says that a measurement run is open; `gate.busy` how many
 * tries more find the drill lock held (LOCKED), `gate.whileBusy()` what happens as one does; `gate.before(pass)` is waited for before
 * the pass of that number is asked.
 */
function lab(t, { solver = {}, pushFoldLimits = PUSHFOLD_LIMITS, ...options } = {}) {
  const store = options.store ?? fresh('store');
  const cache = options.preflopCacheDir ?? fresh('cache');
  const kids = children(solver);
  const gate = { closed: false, passed: 0, closeAfter: null, busy: 0, whileBusy: null, before: null };
  const { pushFold, threads: pfThreads } = stillPushFold(pushFoldLimits);
  const service = createLabService({ storeDir: store, createWorker: kids.createWorker, threads: () => 2, playing: () => false, maxThreads: 8, pushFold, preflopCacheDir: cache, makeAdmission: admissionHere,
    gate: async (dir, hooks) => {
      await gate.before?.(gate.passed + 1);
      if (gate.busy > 0) { gate.busy -= 1; gate.whileBusy?.(); throw Object.assign(new Error('the drill lock is held'), { code: 'LOCKED' }); }
      if (gate.closed) throw Object.assign(new Error('a run is open'), { code: 'GRID_LOCKED' });
      const out = await labGate(dir, hooks);
      gate.passed += 1;
      if (gate.passed === gate.closeAfter) gate.closed = true;
      return out;
    },
    ...options });
  t.after(() => service.dispose().catch(() => {}));
  const said = [];
  const send = Object.assign((payload) => { said.push(structuredClone(payload)); }, { refuse: (error) => { said.push({ refused: error.code }); } });
  // (Only a done solve's state passes the gate, with its summary: one that is locked is done.)
  const state = async (solveId) => {
    try { return (await service.preflopStatus(solveId, () => {})).preflop.state; } catch (error) { if (error.code === 'GRID_LOCKED') return 'done'; throw error; }
  };
  const over = (solveId) => until(async () => !['starting', 'running', 'finishing'].includes(await state(solveId)), 'the solve is over');
  return { store, cache, service, made: kids.made, gate, pfThreads, said, send, state, over };
}
/** The same behind the study server. */
async function served(t, options) {
  const it = lab(t, options);
  const handle = await startDrillServer({ storeDir: it.store, token: TOKEN, labService: it.service });
  t.after(() => handle.close());
  const json = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': TOKEN, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, ...JSON.parse(await response.text()) };
  };
  return { ...it, json };
}

// ---------------------------------------------------------------- a solve, its result and the cache
test('a heads-up solve: started with metadata, over with a summary and nodes through the gate, kept and cached, the same request a hit', async (t) => {
  const it = await served(t);
  const started = await it.json('POST', 'preflop-solve', HU);
  assert.equal(started.status, 200);
  assert.deepEqual(Object.keys(started.preflop).sort(), META);
  assert.equal(started.preflop.specHash, hashOf(HU));
  assert.match(started.preflop.solveId, /^preflop-[0-9a-f]{24}$/);
  assert.equal(started.preflop.state, 'starting');
  assert.equal(started.preflop.limitMs, LAB_LIMITS.preflop.deadlineMs.headsUp);
  const { solveId } = started.preflop;
  // what the child was told: the request, its hash, the pair table, the threads and its allowance
  const [start] = it.made[0].posted;
  assert.equal(start.type, 'preflopStart');
  assert.deepEqual(start.request, { seats: 2, stacks: [1500, 1500], ante: 0, gainTarget: 0.009 });
  // (#498 PR-B2b implementation review r4) B2a's message key for key, in its order: a chip start carries nothing more
  assert.deepEqual(Object.keys(start), ['id', 'type', 'request', 'specHash', 'tables', 'deadlineMs', 'workers', 'active', 'maxBytes']);
  assert.deepEqual(Object.keys(start.request), ['seats', 'stacks', 'ante', 'gainTarget']);
  assert.equal(start.specHash, hashOf(HU));
  assert.deepEqual(Object.keys(start.tables), ['pair']);
  assert.equal(start.tables.pair.sha256, PINS.pair);
  assert.deepEqual([start.workers, start.active, start.deadlineMs], [2, 2, LAB_LIMITS.preflop.deadlineMs.headsUp]);
  assert.equal(start.maxBytes, allowanceOf(HU, 2));
  // what the page is told of the tab
  assert.deepEqual(it.service.presets().preflop, { seats: { min: 2, max: 9 }, stacksBb: { min: 15, max: 100 }, ante: { min: 10, max: 100 },
    deadlines: { headsUp: 60_000, more: 480_000, graceMs: 60_000 } });
  await it.over(solveId);
  const done = await it.json('GET', `preflop-solve?id=${solveId}`);
  assert.equal(done.status, 200);
  assert.equal(done.preflop.state, 'done');
  assert.deepEqual(Object.keys(done.summary).sort(), SUMMARY);
  assert.deepEqual([done.summary.seats, done.summary.stacksBb, done.summary.anteBbPercent, done.summary.positions], [2, [15, 15], 0, ['SB', 'BB']]);
  assert.equal(done.summary.specHash, hashOf(HU));
  assert.equal(done.summary.converged, true);
  // (#498 PR-B2b) chip EV says so, and has no clipping figures
  assert.deepEqual(done.summary.utility, { kind: 'chip' });
  assert.equal(done.preflop.iteration, done.summary.iterations);
  // its child is ended once it is committed; the result is in the cache
  await until(() => it.made[0].terminated, 'the child is ended');
  assert.equal(cacheFiles(it.cache).length, 1);
  const root = await it.json('POST', 'preflop-node', { id: solveId, node: 0 });
  assert.equal(root.status, 200);
  assert.deepEqual([root.node.index, root.node.position, root.node.history], [0, 'SB', '']);
  assert.equal(Object.keys(root.node.classes).length, 169);
  const child = root.node.actions.find((action) => action.child !== null);
  assert.equal((await it.json('POST', 'preflop-node', { id: solveId, node: child.child })).node.position, 'BB');
  assert.deepEqual(await it.json('POST', 'preflop-node', { id: solveId, node: 99_999 }), { status: 400, ok: false, code: 'LAB_SPEC_INVALID' });
  // the same request again: a new id, done, nothing made; with no view on record (no chart is read)
  const again = await it.json('POST', 'preflop-solve', HU);
  assert.equal(again.preflop.state, 'done');
  assert.notEqual(again.preflop.solveId, solveId);
  assert.equal(it.made.length, 1);
  assert.deepEqual((await it.json('GET', `preflop-solve?id=${again.preflop.solveId}`)).summary, done.summary);
  // nothing is recorded: neither chart exposure file (the ledger and the drill's window) nor the trainer's answer log
  for (const name of ['grid-exposure-log.json', 'grid-exposures.json', 'lab-trainer.json']) {
    assert.equal(fs.existsSync(path.join(it.store, '.training', name)), false, name);
  }
  // another service on the same cache folder reads it from the disk
  const other = lab(t, { preflopCacheDir: it.cache });
  const hit = await other.service.preflopSolve(HU, () => {});
  assert.equal(hit.preflop.state, 'done');
  assert.equal(other.made.length, 0);
  const summary = await other.service.preflopStatus(hit.preflop.solveId, () => {});
  assert.deepEqual(summary.summary, done.summary);
});

test('what is not taken is refused before anything else, with its reason; an invalid request as such; nothing is made', async (t) => {
  const it = await served(t);
  const cases = [
    // (#498 PR-B2b) prizes that pay every seat the same: nothing to solve (ICM values every seat at 0), however they are named
    [{ ...HU, payouts: [5000, 5000] }, 422, { code: 'PREFLOP_UNSUPPORTED', reason: 'icm-flat' }],
    [{ seats: 4, stacksBb: [15, 15, 15, 15], anteBbPercent: 0, payouts: [2500, 2500, 2500, 2500] }, 422, { code: 'PREFLOP_UNSUPPORTED', reason: 'icm-flat' }],
    // a preset the seats do not fit, and a structure that is not one
    [{ ...HU, payouts: 'sng-50-30-20' }, 400, { code: 'PAYOUTS_INVALID' }],
    [{ seats: 8, stacksBb: Array(8).fill(15), anteBbPercent: 0, payouts: 'mtt-ft-9' }, 400, { code: 'PAYOUTS_INVALID' }],
    [{ ...HU, stacksBb: [15.001, 15.001] }, 400, { code: 'LAB_SPEC_INVALID' }],
    [{ ...HU, stacksBb: [14.99, 14.99] }, 400, { code: 'LAB_SPEC_INVALID' }],
    [{ ...HU, anteBbPercent: 9 }, 400, { code: 'LAB_SPEC_INVALID' }],
    [{ ...HU, anteBbPercent: 101 }, 400, { code: 'LAB_SPEC_INVALID' }],
    [{ ...HU, payouts: [4000, 6000] }, 400, { code: 'PAYOUTS_INVALID' }],
  ];
  for (const [body, status, answer] of cases) assert.deepEqual(await it.json('POST', 'preflop-solve', body), { status, ok: false, ...answer }, JSON.stringify(body));
  // the stored record of a structure is not a request's payouts: a shape the route refuses
  assert.deepEqual(await it.json('POST', 'preflop-solve', { ...HU, payouts: { presetId: 'custom', shares: [6000, 4000] } }), { status: 400, ok: false, code: 'USAGE' });
  assert.equal(it.made.length, 0);
  // winner-take-all is chip EV, however it is named: the same spec, and nothing of ICM in the start
  for (const payouts of ['winner-take-all', [10000]]) assert.equal(hashOf({ ...HU, payouts }), hashOf(HU), JSON.stringify(payouts));
  const wta = await it.json('POST', 'preflop-solve', { ...HU, payouts: 'winner-take-all' });
  assert.equal(wta.preflop.specHash, hashOf(HU));
  assert.equal(it.made.length, 1);
  assert.deepEqual(it.made[0].posted[0].request, { seats: 2, stacks: [1500, 1500], ante: 0, gainTarget: 0.009 });
});

test('B2a: a heads-up solve of two stacks: told to the child seat by seat, over with the summary of its stacks, cached under its own spec', async (t) => {
  // #498 PR-B2a (DESIGN §12.2, §12.8 S7): 100 and 15 BB, the per-seat request through the service and the real job. (Heads up,
  // every all-in end here follows a shove; the new mixed end of three or more seats is classified by the stacks tests' S2 and
  // valued, in its side pots, by the P2 tests' S4.)
  const it = await served(t);
  const body = { ...HU, stacksBb: [100, 15] };
  const hashes = [hashOf(body), hashOf({ ...HU, stacksBb: [15, 100] }), hashOf({ ...HU, stacksBb: [100, 100] }), hashOf(HU)];
  assert.equal(new Set(hashes).size, 4, 'the stacks and their seats are in the spec hash');
  const started = await it.json('POST', 'preflop-solve', body);
  assert.equal(started.status, 200);
  assert.equal(started.preflop.specHash, hashes[0]);
  const [start] = it.made[0].posted;
  assert.deepEqual(start.request, { seats: 2, stacks: [10000, 1500], ante: 0, gainTarget: 0.009 });
  assert.equal(start.maxBytes, allowanceOf(body, 2));
  await it.over(started.preflop.solveId);
  const done = await it.json('GET', `preflop-solve?id=${started.preflop.solveId}`);
  assert.equal(done.preflop.state, 'done', JSON.stringify(done.preflop));
  assert.deepEqual([done.summary.seats, done.summary.stacksBb, done.summary.positions], [2, [100, 15], ['SB', 'BB']]);
  assert.equal(done.summary.specHash, hashes[0]);
  assert.ok(done.summary.abstraction.includes('tree-v2'), JSON.stringify(done.summary.abstraction));
  assert.ok(Math.abs(done.summary.ev[0] + done.summary.ev[1]) <= 1e-9, 'chip EV adds up to zero');
  assert.equal(cacheFiles(it.cache).length, 1);
  const root = await it.json('POST', 'preflop-node', { id: started.preflop.solveId, node: 0 });
  assert.deepEqual([root.status, root.node.position], [200, 'SB']);
  // the equal stacks of the deep seat are another solve
  const deep = await it.json('POST', 'preflop-solve', { ...HU, stacksBb: [100, 100] });
  assert.notEqual(deep.preflop.state, 'done');
  assert.equal(it.made.length, 2);
});

test('B2b: a heads-up solve in prize money: told to the child with its utility and a deadline twice a chip solve\'s, over with a summary of its utility and clipping figures, held, cached and read back for its utility alone', async (t) => {
  // #498 PR-B2b (DESIGN §13.2, §13.7, §13.8; §13.10 O12, O19): the real job, the real worker handler.
  const it = await served(t);
  const hash = hashOf(HU_ICM);
  assert.notEqual(hash, hashOf(HU), 'chip EV and ICM of the same stacks are two specs');
  const started = await it.json('POST', 'preflop-solve', HU_ICM);
  assert.equal(started.status, 200);
  assert.equal(started.preflop.specHash, hash);
  assert.equal(PREFLOP_ICM_DEADLINE_FACTOR, 2);
  assert.equal(started.preflop.limitMs, 2 * LAB_LIMITS.preflop.deadlineMs.headsUp);
  // what the child was told: the utility of the request (and a chip start, B2a's message, has none: the first test)
  const [start] = it.made[0].posted;
  assert.deepEqual(start.request, { seats: 2, stacks: [1500, 1500], ante: 0, gainTarget: 0.009, utility: ICM_UTILITY });
  assert.deepEqual(start.request.utility, labUtilityOf([6000, 4000]));
  assert.equal(start.deadlineMs, 2 * LAB_LIMITS.preflop.deadlineMs.headsUp);
  // what it is let have counts the model's ICM arrays
  assert.equal(start.maxBytes, allowanceOf(HU_ICM, 2));
  assert.ok(allowanceOf(HU_ICM, 2) > allowanceOf(HU, 2));
  await it.over(started.preflop.solveId);
  const done = await it.json('GET', `preflop-solve?id=${started.preflop.solveId}`);
  assert.equal(done.preflop.state, 'done', JSON.stringify(done.preflop));
  assert.equal(done.summary.specHash, hash);
  assert.deepEqual(Object.keys(done.summary).sort(), [...SUMMARY, 'icmClip'].sort());
  assert.deepEqual(done.summary.utility, ICM_UTILITY);
  // heads-up: no flop end of three seats, nothing to clip
  assert.deepEqual([done.summary.icmClip.flopMass, done.summary.icmClip.clippedShare, done.summary.icmClip.cells], [0, null, 0]);
  assert.equal(done.summary.abstraction[0], 'icm-outcome-v1');
  assert.ok(Math.abs(done.summary.ev[0] + done.summary.ev[1]) <= 1e-9, 'the change of prize value adds up to zero');
  await until(() => it.made[0].terminated, 'the child is ended');
  assert.equal(cacheFiles(it.cache).length, 1);
  assert.equal((await it.json('POST', 'preflop-node', { id: started.preflop.solveId, node: 0 })).status, 200);
  // its content is locked by a measurement run, as a chip result's is
  it.gate.closed = true;
  for (const [method, route, body] of [['GET', `preflop-solve?id=${started.preflop.solveId}`], ['POST', 'preflop-node', { id: started.preflop.solveId, node: 0 }]]) {
    assert.deepEqual(await it.json(method, route, body), { status: 409, ok: false, code: 'GRID_LOCKED' }, route);
  }
  it.gate.closed = false;
  // the same request: a hit of the same summary, nothing made
  const again = await it.json('POST', 'preflop-solve', HU_ICM);
  assert.deepEqual([again.preflop.state, again.preflop.specHash, it.made.length], ['done', hash, 1]);
  assert.deepEqual((await it.json('GET', `preflop-solve?id=${again.preflop.solveId}`)).summary, done.summary);
  // another service on the same cache folder, holding nothing (every read of a summary or a node goes to the disk): a hit for the
  // same request, its summary, utility and clipping figures with it, and its nodes
  const other = lab(t, { preflopCacheDir: it.cache, limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 0 } } });
  const hit = await other.service.preflopSolve(HU_ICM, () => {});
  assert.deepEqual([hit.preflop.state, other.made.length], ['done', 0]);
  assert.deepEqual((await other.service.preflopStatus(hit.preflop.solveId, () => {})).summary, done.summary);
  assert.equal((await other.service.preflopNode({ id: hit.preflop.solveId, node: 0 }, () => {})).node.index, 0);
  // chip EV of the same stacks, and other prizes, are not it: each is a solve of its own, (implementation review r1) solved to its
  // end and committed beside it in the same cache folder
  const summaries = new Map([[hash, done.summary]]);
  const OTHER = { ...HU, payouts: [7000, 3000] };
  for (const body of [HU, OTHER]) {
    const third = lab(t, { preflopCacheDir: it.cache });
    const answer = await third.service.preflopSolve(body, () => {});
    assert.deepEqual([answer.preflop.specHash, third.made.length], [hashOf(body), 1], JSON.stringify(body.payouts));
    assert.notEqual(answer.preflop.specHash, hash);
    await third.over(answer.preflop.solveId);
    const finished = await third.service.preflopStatus(answer.preflop.solveId, () => {});
    assert.equal(finished.preflop.state, 'done', JSON.stringify(body.payouts));
    assert.deepEqual(finished.summary.utility, body.payouts === null ? { kind: 'chip' } : labUtilityOf(body.payouts), JSON.stringify(body.payouts));
    assert.equal(Object.hasOwn(finished.summary, 'icmClip'), body.payouts !== null, JSON.stringify(body.payouts));
    summaries.set(hashOf(body), finished.summary);
  }
  assert.equal(cacheFiles(it.cache).length, 3);
  // read back from the disk alone, each request has its own result: its summary, its utility, its nodes
  const reader = lab(t, { preflopCacheDir: it.cache, limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 0 } } });
  for (const body of [HU_ICM, HU, OTHER]) {
    const back = await reader.service.preflopSolve(body, () => {});
    assert.deepEqual([back.preflop.state, back.preflop.specHash, reader.made.length], ['done', hashOf(body), 0], JSON.stringify(body.payouts));
    assert.deepEqual((await reader.service.preflopStatus(back.preflop.solveId, () => {})).summary, summaries.get(hashOf(body)), JSON.stringify(body.payouts));
    assert.equal((await reader.service.preflopNode({ id: back.preflop.solveId, node: 0 }, () => {})).node.index, 0, JSON.stringify(body.payouts));
  }
});

test('B2b: the deadline of a solve, by its seats and its utility: two seats\' or more seats\', and twice that in prize money', () => {
  // (a three-seat start needs the user's built table, which the suite does not have: the deadline is checked here, and its use by a
  // start in the heads-up tests that follow and, for three seats in chips and in prize money, in the test run with PF_ALLIN3_FILE set —
  // "the committed three-seat table with a byte more or a byte less …")
  const icm = labUtilityOf([5000, 3000, 2000]);
  const limits = LAB_LIMITS.preflop;
  assert.deepEqual([2, 3, 6, 9].map((seats) => preflopDeadlineMs(limits, seats, undefined)), [60_000, 480_000, 480_000, 480_000]);
  assert.deepEqual([2, 3, 6, 9].map((seats) => preflopDeadlineMs(limits, seats, icm)), [120_000, 960_000, 960_000, 960_000]);
  // the limits given, not the defaults
  const quickLimits = { ...limits, deadlineMs: { headsUp: 60, more: 90 } };
  assert.deepEqual([preflopDeadlineMs(quickLimits, 2, icm), preflopDeadlineMs(quickLimits, 4, icm), preflopDeadlineMs(quickLimits, 4, undefined)], [120, 180, 90]);
});

test('B2b: a solve in prize money has twice a chip solve\'s deadline: the watchdog, the replies, and the absolute deadline a result is committed by', async (t) => {
  // the watchdog: a child that never answers is ended at twice the deadline and its grace (a chip solve's would be at 90 ms)
  const silent = lab(t, { solver: { preflopJob: () => ({ handle() {} }) }, limits: quick(60, 30) });
  const at = performance.now();
  const { solveId, limitMs } = (await silent.service.preflopSolve(HU_ICM, () => {})).preflop;
  assert.equal(limitMs, 120);
  await silent.over(solveId);
  assert.ok(performance.now() - at >= 145, 'not before twice the deadline and its grace');
  const meta = (await silent.service.preflopStatus(solveId, () => {})).preflop;
  assert.deepEqual([meta.state, meta.code], ['failed', 'LAB_TIMEOUT']);
  // the replies: a start answered after a chip solve's deadline and grace, within its own, stands
  const slow = lab(t, { solver: { preflopJob: (post) => ({ handle(message) { if (message.type === 'preflopStart') setTimeout(() => stalled(post).handle(message), 110); } }) },
    limits: quick(60, 30) });
  const late = (await slow.service.preflopSolve(HU_ICM, () => {})).preflop.solveId;
  await until(async () => (await slow.state(late)) === 'running');
  assert.equal(slow.made[0].posted[0].deadlineMs, 120);
  // the absolute deadline, on the service's clock from the start: a result let out at the end of twice the deadline and its grace is
  // committed, one a millisecond past it is not
  const { deadlineMs: { headsUp }, graceMs } = LAB_LIMITS.preflop;
  for (const [when, committed] of [[2 * headsUp + graceMs, true], [2 * headsUp + graceMs + 1, false]]) {
    let clock = 0;
    const it = lab(t, { monotonic: () => clock });
    const id = (await it.service.preflopSolve(HU_ICM, () => {})).preflop.solveId;
    const release = it.made[0].hold((message) => message.result?.bytes !== undefined);
    await until(async () => (await it.state(id)) === 'finishing');
    await until(() => it.made[0].holding() === 1, 'the result is held');
    clock = when;
    release();
    await it.over(id);
    const over = (await it.service.preflopStatus(id, () => {})).preflop;
    assert.deepEqual([over.state, over.code], committed ? ['done', null] : ['failed', 'LAB_TIMEOUT'], String(when));
    assert.equal(cacheFiles(it.cache).length, committed ? 1 : 0, String(when));
  }
});

test('B2b: a result in prize money is committed only for the request it answers: a chip result for an ICM request, an ICM result for a chip request and one whose clipping figures do not hold together are not', async (t) => {
  // (the spec hash covers the utility; checkResult's own refusals of a utility or clipping figures that are not the spec's are the
  // pure layer's tests, test/preflop-solver-icm-view.test.js)
  const chipBytes = resultBytes(HU);
  const icmBytes = resultBytes(HU_ICM);
  // (implementation review r1) the right spec hash, model and utility, clipping figures that do not hold together: the commit's
  // own check of the figures, not the hash, refuses it
  const oddBytes = resultBytes(HU_ICM, (result) => { Object.assign(result.icmClip, { flopMass: 0, clippedMass: 0.125, clippedShare: null, correction: 0.05 }); });
  for (const [label, body, bytes, state] of [['a chip result asked in prize money', HU_ICM, chipBytes, 'failed'], ['an ICM result asked as chip EV', HU, icmBytes, 'failed'],
    ['an ICM result of the right hash whose clipping figures do not hold together', HU_ICM, oddBytes, 'failed'], ['the right one', HU_ICM, icmBytes, 'done']]) {
    const answering = (post) => ({ handle(message) {
      if (message.type === 'preflopStart') { post({ id: message.id, ok: true, result: { status: { phase: 'preparing', iteration: 0, maxIterations: 3000, elapsedMs: 0 } }, notices: 0 }); post({ event: 'done', status: { phase: 'encoding', iteration: 150, maxIterations: 3000, elapsedMs: 5 }, notices: 0 }); }
      if (message.type === 'result') post({ id: message.id, ok: true, result: { bytes }, notices: 0 });
    } });
    const it = lab(t, { solver: { preflopJob: answering } });
    const { solveId } = (await it.service.preflopSolve(body, () => {})).preflop;
    await it.over(solveId);
    const meta = (await it.service.preflopStatus(solveId, () => {})).preflop;
    assert.deepEqual([meta.state, meta.code], state === 'done' ? ['done', null] : ['failed', 'LAB_FAILED'], label);
    assert.equal(cacheFiles(it.cache).length, state === 'done' ? 1 : 0, label);
  }
});

// (implementation review r2) the round-trip tests above solve heads-up, whose clipping figures are all 0; figures that are not 0
// (a three-seat start needs the user's built table, so a committed result is stood in for, its figures whole) reach the summary as
// they are: over HTTP, from the disk alone, and not past a measurement run
test('B2b: clipping figures that are not 0 reach the summary as they are: over HTTP, read back from the disk alone, and locked by a measurement run', async (t) => {
  const clip = {
    cells: 4, keys: [{ key: 'k1', cells: 3, weight: 0.25 }, { key: 'k2', cells: 1, weight: 0.125 }], flopMass: 0.25, clippedMass: 0.0005, clippedShare: 0.0005 / 0.25, correction: 0.0015,
  };
  const figures = { cells: 4, flopMass: 0.25, clippedMass: 0.0005, clippedShare: 0.0005 / 0.25, correction: 0.0015 };
  const bytes = resultBytes(HU_ICM, (result) => { result.icmClip = structuredClone(clip); });
  const answering = (post) => ({ handle(message) {
    if (message.type === 'preflopStart') { post({ id: message.id, ok: true, result: { status: { phase: 'preparing', iteration: 0, maxIterations: 3000, elapsedMs: 0 } }, notices: 0 }); post({ event: 'done', status: { phase: 'encoding', iteration: 150, maxIterations: 3000, elapsedMs: 5 }, notices: 0 }); }
    if (message.type === 'result') post({ id: message.id, ok: true, result: { bytes }, notices: 0 });
  } });
  const it = await served(t, { solver: { preflopJob: answering } });
  const { solveId } = (await it.json('POST', 'preflop-solve', HU_ICM)).preflop;
  await it.over(solveId);
  const done = await it.json('GET', `preflop-solve?id=${solveId}`);
  assert.equal(done.preflop.state, 'done');
  assert.deepEqual(done.summary.icmClip, figures, 'over HTTP');
  assert.equal(cacheFiles(it.cache).length, 1);
  it.gate.closed = true;
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${solveId}`), { status: 409, ok: false, code: 'GRID_LOCKED' }, 'locked');
  it.gate.closed = false;
  // another service holding nothing: the same figures from the disk
  const reader = lab(t, { preflopCacheDir: it.cache, limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 0 } } });
  const hit = await reader.service.preflopSolve(HU_ICM, () => {});
  assert.deepEqual([hit.preflop.state, reader.made.length], ['done', 0]);
  assert.deepEqual((await reader.service.preflopStatus(hit.preflop.solveId, () => {})).summary.icmClip, figures, 'from the disk');
  reader.gate.closed = true;
  assert.equal(await codeOf(reader.service.preflopStatus(hit.preflop.solveId, () => {})), 'GRID_LOCKED', 'locked on the disk reader');
});

// (implementation review r3) Clipping happens at three-seat flop ends only: a three-seat result in prize money that clipped (solved here
// on a synthetic source of three classes, its blocks widened to the lab's classes and its hashes the lab request's — all the cache
// checks of a result — since a three-seat solve needs the user's built table) reaches the summary with its figures, read from the
// disk by a service on the HTTP route and by another holding nothing, and not past a measurement run.
test('B2b: a three-seat result in prize money that clipped reaches the summary with its figures, from the disk over HTTP and alone, locked by a measurement run', async (t) => {
  const THREE_ICM = { seats: 3, stacksBb: [15, 22, 18], anteBbPercent: 0, payouts: 'sng-50-30-20' };
  const request = preflopLabRequest(THREE_ICM);
  const { hash, identity } = labSpecOf(request, { pins: PINS });
  const { result: solvedHere } = icmResults().three;
  const C = identity.classes;
  const nodes = solvedHere.nodes;
  const edges = nodes.reduce((sum, node) => sum + node.actions.length, 0);
  const strategy = new Float64Array(edges * C);
  let start = 0;
  for (const node of nodes) { strategy.fill(1 / node.actions.length, start * C, (start + node.actions.length) * C); start += node.actions.length; }
  const result = { ...solvedHere, hashes: { ...solvedHere.hashes, spec: hash, model: identity }, strategy,
    ownReach: new Float64Array(nodes.length * C).fill(1), cfMass: new Float64Array(nodes.length * C), classValue: new Float64Array(nodes.length * C) };
  assert.deepEqual(result.utility, labUtilityOf(request.prizes));
  const { keys, ...figures } = result.icmClip;
  // (not vacuous: it clipped)
  assert.ok(figures.cells > 0 && figures.clippedMass > 0 && figures.correction > 0 && figures.clippedShare > 0, JSON.stringify(figures));
  const it = await served(t);
  assert.equal(writeCachedResult(hash, encodeResult(result), { dir: it.cache }), true);
  const { solveId } = (await it.json('POST', 'preflop-solve', THREE_ICM)).preflop;
  const done = await it.json('GET', `preflop-solve?id=${solveId}`);
  assert.deepEqual([done.preflop.state, done.summary.seats, done.summary.utility.kind, it.made.length], ['done', 3, 'icm', 0]);
  assert.deepEqual(done.summary.icmClip, figures, 'over HTTP');
  it.gate.closed = true;
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${solveId}`), { status: 409, ok: false, code: 'GRID_LOCKED' }, 'locked');
  it.gate.closed = false;
  const reader = lab(t, { preflopCacheDir: it.cache, limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 0 } } });
  const hit = await reader.service.preflopSolve(THREE_ICM, () => {});
  assert.deepEqual([hit.preflop.state, reader.made.length], ['done', 0]);
  assert.deepEqual((await reader.service.preflopStatus(hit.preflop.solveId, () => {})).summary.icmClip, figures, 'from the disk');
  reader.gate.closed = true;
  assert.equal(await codeOf(reader.service.preflopStatus(hit.preflop.solveId, () => {})), 'GRID_LOCKED', 'locked on the disk reader');
});

test('the routes: shapes, ids of one kind on the routes of another, the place a start asks for', async (t) => {
  const it = await served(t);
  const id = `preflop-${'a'.repeat(24)}`;
  const usage = { status: 400, ok: false, code: 'USAGE' };
  for (const [method, route, body] of [
    ['POST', 'preflop-solve', { ...HU, stacksBb: [15] }], ['POST', 'preflop-solve', { ...HU, more: 1 }], ['POST', 'preflop-solve', { seats: 2, stacksBb: [15, 15], payouts: null }],
    ['POST', 'preflop-solve', { ...HU, anteBbPercent: 1.5 }], ['POST', 'preflop-solve', { ...HU, replace: 'x' }], ['POST', 'preflop-solve', { ...HU, seats: 10 }],
    ['POST', 'preflop-node', { id, node: -1 }], ['POST', 'preflop-node', { id, node: 100_000 }], ['POST', 'preflop-node', { id: 'a'.repeat(24), node: 0 }], ['POST', 'preflop-node', { id }],
    ['POST', 'preflop-stop', { id: 'a'.repeat(24) }], ['GET', `preflop-solve?id=${'a'.repeat(24)}`], ['GET', `preflop-solve?id=${id}&id=${id}`],
    // a preflop id where a postflop or push/fold solve's goes
    ['GET', `solve?id=${id}`], ['GET', `pushfold-solve?id=${id}`], ['POST', 'stop', { solveId: id }], ['POST', 'node', { solveId: id, path: [] }],
    ['POST', 'deal', { solveId: id }], ['POST', 'grade', { solveId: id, path: [], side: 0, hand: ['As', 'Ad'], action: 0, revision: 1 }], ['POST', 'pushfold-stop', { id }],
    ['POST', 'pushfold-node', { id, key: 'x' }], ['POST', 'solve', { spotId: id }],
    // locks set by hand and their basis (#487 PR-C) are a turn or river spot's: no field of a preflop start, and a preflop id is no spot
    ['POST', 'preflop-solve', { ...HU, locks: [{ path: [], frequencies: null }] }], ['POST', 'preflop-solve', { ...HU_ICM, basis: { revision: 1 } }],
    ['POST', 'solve', { spotId: id, locks: [{ path: [], frequencies: null }] }],
  ]) assert.deepEqual(await it.json(method, route, body), usage, `${method} ${route} ${JSON.stringify(body)}`);
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${id}`), { status: 404, ok: false, code: 'LAB_NOT_FOUND' });
  assert.deepEqual(await it.json('POST', 'preflop-stop', { id }), { status: 404, ok: false, code: 'LAB_NOT_FOUND' });
  assert.deepEqual(await it.json('POST', 'preflop-node', { id, node: 0 }), { status: 404, ok: false, code: 'LAB_NOT_FOUND' });
  // a preflop id is a place a start may ask for: of a postflop solve, of a push/fold solve, of a preflop solve (each in the place of
  // the one before, which it names)
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  const riverId = (await it.json('POST', 'solve', { spotId: river, iterations: 1000, replace: id })).solve.solveId;
  const pfId = (await it.json('POST', 'pushfold-solve', { ...PUSH_FOLD, replace: riverId })).pushfold.id;
  const preId = (await it.json('POST', 'preflop-solve', { ...HU, stacksBb: [16, 16], replace: pfId })).preflop.solveId;
  assert.equal((await it.json('POST', 'pushfold-solve', { ...PUSH_FOLD, replace: preId })).status, 200);
  assert.equal((await it.json('POST', 'solve', { spotId: river, iterations: 1, replace: id })).code, 'LAB_OCCUPIED');
  assert.equal(it.made.length, 2);
});

test('a child of before B1 answers the start as a request it does not know: the solve failed, nothing is cached, and once it is gone the next solve stands', async (t) => {
  const it = await served(t, { solver: { old: true } });
  const started = await it.json('POST', 'preflop-solve', HU);
  assert.deepEqual([started.status, started.preflop.state], [200, 'starting']);
  const failed = await until(async () => { const got = await it.json('GET', `preflop-solve?id=${started.preflop.solveId}`); return got.preflop.state === 'failed' ? got : null; });
  assert.deepEqual([failed.preflop.code, failed.summary], ['LAB_FAILED', undefined]);
  // its answer, not the deadline: the child said LAB_SPEC_INVALID
  assert.deepEqual(it.made[0].said.map((m) => [m.id, m.ok, m.code]), [[1, false, 'LAB_SPEC_INVALID']]);
  await until(() => it.made[0].terminated, 'its child is ended');
  assert.deepEqual(cacheFiles(it.cache), []);
  assert.deepEqual(await it.json('POST', 'preflop-node', { id: started.preflop.solveId, node: 0 }), { status: 500, ok: false, code: 'LAB_FAILED' });
  // the place is free: a river solve starts on a child of its own
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  const riverStart = await it.json('POST', 'solve', { spotId: river, iterations: 1 });
  assert.deepEqual([riverStart.status, riverStart.solve.state], [200, 'running']);
  assert.equal(it.made.length, 2);
});

// ---------------------------------------------------------------- the place it shares with the other kinds
test('a live preflop solve holds the place: told of as which it is, and how far, with no value; replaced only when named, and then it leaves no record', async (t) => {
  const it = await served(t, { solver: { preflopJob: stalled } });
  const { solveId } = (await it.json('POST', 'preflop-solve', HU)).preflop;
  await until(async () => (await it.state(solveId)) === 'running');
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  const occupied = await it.json('POST', 'solve', { spotId: river, iterations: 1 });
  assert.deepEqual(occupied, { status: 409, ok: false, code: 'LAB_OCCUPIED', solve: { solveId, kind: 'preflop', state: 'running' } });
  assert.deepEqual((await it.json('POST', 'pushfold-solve', PUSH_FOLD)).solve, { solveId, kind: 'preflop', state: 'running' });
  assert.deepEqual((await it.json('POST', 'preflop-solve', { ...HU, stacksBb: [20, 20] })).solve, { solveId, kind: 'preflop', state: 'running' });
  // the same request is that solve
  assert.equal((await it.json('POST', 'preflop-solve', { ...HU, replace: `preflop-${'b'.repeat(24)}` })).preflop.solveId, solveId);
  assert.equal(it.made.length, 1);
  // what is told of it while it runs: metadata alone
  const live = await it.json('GET', `preflop-solve?id=${solveId}`);
  assert.deepEqual(Object.keys(live).sort(), ['ok', 'preflop', 'status']);
  assert.deepEqual(Object.keys(live.preflop).sort(), META);
  // (as its start was answered: the child's status, field by field)
  assert.deepEqual([live.preflop.phase, live.preflop.iteration, live.preflop.maxIterations, live.preflop.state], ['iterating', 0, 3000, 'running']);
  assert.deepEqual(await it.json('POST', 'preflop-node', { id: solveId, node: 0 }), { status: 409, ok: false, code: 'LAB_NOT_READY' });
  // replaced by a river solve that names it: gone, and no record of it
  assert.equal((await it.json('POST', 'solve', { spotId: river, iterations: 1, replace: solveId })).status, 200);
  assert.equal(it.made[0].terminated, true);
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${solveId}`), { status: 404, ok: false, code: 'LAB_NOT_FOUND' });
});

test('a preflop start replaces a river or a push/fold solve only when it names it, once its own checks pass', async (t) => {
  const it = await served(t, { solver: { preflopJob: stalled } });
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  const riverId = (await it.json('POST', 'solve', { spotId: river, iterations: 1000 })).solve.solveId;
  const occupied = await it.json('POST', 'preflop-solve', HU);
  assert.equal(occupied.code, 'LAB_OCCUPIED');
  assert.equal(occupied.solve.solveId, riverId);
  // a start that is refused for itself leaves the river solve alone: no table, too large
  const tables = fresh('tables');
  const noTriple = lab(t, { pushFoldTablesDir: tables });
  const riverThere = (await noTriple.service.spot(RIVER, () => {})).spotId;
  const there = (await noTriple.service.solve({ spotId: riverThere, iterations: 1000 })).solveId;
  const missing = await errorOf(noTriple.service.preflopSolve({ seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 0, payouts: null, replace: there }, () => {}));
  assert.deepEqual([missing.code, missing.table], ['PFLAB_TABLE_MISSING', 'triple']);
  fs.writeFileSync(path.join(tables, 'allin3-v1.bin'), 'short');
  const wrong = await errorOf(noTriple.service.preflopSolve({ seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 0, payouts: null, replace: there }, () => {}));
  assert.deepEqual([wrong.code, wrong.table], ['PFLAB_TABLE_MISMATCH', 'triple']);
  assert.equal((await noTriple.service.status(there)).solveId, there);
  // the pair table not of its size: refused for it, heads-up too, and the river solve is left as it is
  const noPair = lab(t, { preflopTableStatus: (options) => ({ ...pushFoldTablesStatus(options), pair: 'missing' }) });
  const riverHere = (await noPair.service.spot(RIVER, () => {})).spotId;
  const here = (await noPair.service.solve({ spotId: riverHere, iterations: 1000 })).solveId;
  const noTwo = await errorOf(noPair.service.preflopSolve({ ...HU, replace: here }, () => {}));
  assert.deepEqual([noTwo.code, noTwo.table], ['PFLAB_TABLE_MISSING', 'pair']);
  assert.deepEqual([(await noPair.service.status(here)).solveId, noPair.made.length, noPair.made[0].terminateCalls], [here, 1, 0]);
  // (a push/fold solve holds the place here: a postflop solve would not fit in so little either)
  const small = lab(t, { memory: () => 1000 });
  const kept = (await small.service.pushfoldSolve(PUSH_FOLD)).pushfold.id;
  const large = await errorOf(small.service.preflopSolve({ ...HU, replace: kept }, () => {}));
  assert.deepEqual([large.code, large.reason, large.limit], ['LAB_TOO_LARGE', 'memory', 1000]);
  assert.ok(large.needed > 1000);
  assert.deepEqual([small.pfThreads.length, small.pfThreads[0].ended], [1, 0]);
  assert.equal(small.made.length, 0);
  // named: the river solve is ended and the preflop solve starts
  const started = await it.json('POST', 'preflop-solve', { ...HU, replace: riverId });
  assert.equal(started.preflop.state, 'starting');
  assert.equal(it.made[0].terminated, true);
  assert.deepEqual(await it.json('GET', `solve?id=${riverId}`), { status: 404, ok: false, code: 'LAB_NOT_FOUND' });
  // a push/fold solve likewise; and a preflop solve in its place
  const pf = await it.json('POST', 'pushfold-solve', { ...PUSH_FOLD, replace: started.preflop.solveId });
  assert.equal(pf.status, 200);
  const preAgain = await it.json('POST', 'preflop-solve', { ...HU, replace: pf.pushfold.id });
  assert.equal(preAgain.preflop.state, 'starting');
  assert.equal(it.pfThreads[0].ended, 1);
});

test('a river solve with locks set by hand and a preflop solve in prize money share the place: a hit leaves the locks as they are, a start replaces them only by name, and no lock is made of a preflop solve', async (t) => {
  const it = await served(t, { solver: { preflopJob: stalled } });
  const settled = (solveId) => until(async () => { const { solve } = await it.json('GET', `solve?id=${solveId}`); return solve.state === 'done' ? solve : null; }, 'the river solve stands');
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  const basis = await settled((await it.json('POST', 'solve', { spotId: river, iterations: 5 })).solve.solveId);
  const root = (await it.json('POST', 'node', { solveId: basis.solveId, path: [], revision: basis.revision })).node;
  const frequencies = root.actions.map((_, a) => (a === 0 ? 1 : 0));
  const locks = [{ path: [], frequencies }];
  const made = await it.json('POST', 'solve', { spotId: river, iterations: 5, replace: basis.solveId, locks, basis: { revision: basis.revision } });
  assert.equal(made.status, 200, JSON.stringify(made));
  const locked = await settled(made.solve.solveId);
  const facts = async () => { const { node, locked: told } = await it.json('POST', 'node', { solveId: locked.solveId, path: [], revision: locked.revision }); return [node.locked, told.nodes]; };
  const [, child] = it.made;
  const heard = child.types();
  // a preflop start that does not name it: told which decisions are locked, not at what frequencies
  const occupied = await it.json('POST', 'preflop-solve', HU_ICM);
  assert.deepEqual([occupied.status, occupied.code, occupied.solve.solveId, occupied.solve.locks], [409, 'LAB_OCCUPIED', locked.solveId, { paths: [[]], nodes: 1 }]);
  assert.doesNotMatch(JSON.stringify(occupied), /frequencies|strategy|lockBases|hash/);
  // a result in prize money that is there already takes nothing, though the start names the locked solve
  const cached = { ...HU_ICM, stacksBb: [16, 15] };
  writeCachedResult(hashOf(cached), resultBytes(cached), { dir: it.cache });
  const hit = await it.json('POST', 'preflop-solve', { ...cached, replace: locked.solveId });
  assert.deepEqual([hit.preflop.state, hit.preflop.limitMs], ['done', null]);
  assert.deepEqual([child.terminateCalls, child.types(), it.made.length], [0, heard, 2]);
  assert.deepEqual(await facts(), [true, 1]);
  // named by a start that is to be solved: the locked solve is over, and the preflop child is told nothing of the locks
  const started = await it.json('POST', 'preflop-solve', { ...HU_ICM, replace: locked.solveId });
  assert.equal(started.preflop.state, 'starting');
  assert.equal(child.terminated, true);
  assert.deepEqual(await it.json('GET', `solve?id=${locked.solveId}`), { status: 404, ok: false, code: 'LAB_NOT_FOUND' });
  const preflop = started.preflop.solveId;
  await until(async () => (await it.state(preflop)) === 'running');
  const [start] = it.made[2].posted;
  assert.deepEqual([start.type, start.request.utility, Object.hasOwn(start, 'locks')], ['preflopStart', ICM_UTILITY, false]);
  // no lock is made of a preflop solve, new or kept, and it is not let go of for one
  const stale = { status: 409, ok: false, code: 'LAB_STALE', reason: 'lock-basis' };
  for (const [replace, asked] of [[preflop, { locks, basis: { revision: 1 } }], [preflop, { locks: [{ path: [], frequencies: null }] }], [locked.solveId, { locks, basis: { revision: locked.revision } }]]) {
    assert.deepEqual(await it.json('POST', 'solve', { spotId: river, replace, ...asked }), stale);
  }
  assert.deepEqual([await it.state(preflop), it.made[2].terminateCalls, it.made[2].types(), it.made.length], ['running', 0, ['preflopStart'], 3]);
});

test('with a preflop solve in the place: a push/fold start without its table and a flop start too large leave it; a river start refused for its size has ended it first (main\'s orders)', async (t) => {
  let memory = 16 * 2 ** 30;
  const it = lab(t, { solver: { preflopJob: stalled }, memory: () => memory });
  const preId = (await it.service.preflopSolve(HU, () => {})).preflop.solveId;
  await until(async () => (await it.state(preId)) === 'running');
  // push/fold: its table is checked before the place is cleared (the stand-in has no three-seat table)
  const noTable = await errorOf(it.service.pushfoldSolve({ seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null, replace: preId }));
  assert.equal(noTable.code, 'PFLAB_TABLE_MISSING');
  assert.deepEqual([it.pfThreads.length, it.made.length, it.made[0].terminateCalls, await it.state(preId)], [0, 1, 0, 'running']);
  // flop: what it may take is looked at before the place is cleared
  memory = 1000;
  const spot = (await it.service.spot(FLOP, () => {})).spotId;
  const flop = (await it.service.editSpot({ spotId: spot, ranges: QUICK }, () => {})).spotId;
  const tooLarge = await errorOf(it.service.solve({ spotId: flop, iterations: 10, replace: preId }));
  assert.equal(tooLarge.code, 'LAB_TOO_LARGE');
  assert.deepEqual([it.made.length, it.made[0].terminateCalls, await it.state(preId)], [1, 0, 'running']);
  // turn and river: the place is cleared first, what the new solve may take after (its child is made and refuses it): so the
  // preflop solve is gone, and so is the start
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  it.made[0].unconfirmed = true;
  const refusing = errorOf(it.service.solve({ spotId: river, iterations: 10, replace: preId }));
  await until(() => it.made[0].terminateCalls === 1, 'the preflop child is asked to end');
  await ticks(8);
  assert.equal(it.made.length, 1, 'no river child while the preflop one is not confirmed gone');
  it.made[0].lose();
  const refused = await refusing;
  assert.equal(refused.code, 'LAB_TOO_LARGE');
  assert.deepEqual([it.made.length, it.made[1].types()[0]], [2, 'start'], 'the river solve\'s child, made after the preflop one ended');
  // (a solve that was replaced is not kept, as before: unknown)
  assert.equal(await codeOf(it.service.preflopStatus(preId, () => {})), 'LAB_NOT_FOUND');
});

test('a child not confirmed gone keeps every start from making another, a preflop one in either direction (LAB_STUCK)', async (t) => {
  const it = lab(t, { solver: { preflopJob: stalled }, limits: { ...LAB_LIMITS, terminateMs: 15 } });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  it.made[0].unconfirmed = true;
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  assert.equal(await codeOf(it.service.solve({ spotId: river, iterations: 1, replace: solveId })), 'LAB_STUCK');
  assert.equal(it.made.length, 1);
  assert.equal(await codeOf(it.service.preflopSolve({ ...HU, stacksBb: [20, 20] }, () => {})), 'LAB_STUCK');
  assert.equal(await codeOf(it.service.pushfoldSolve(PUSH_FOLD)), 'LAB_STUCK');
  assert.equal(it.made.length, 1);
  it.made[0].unconfirmed = false;
  // the other way: a postflop child not confirmed gone keeps a preflop start, named or not, from making a child
  const other = lab(t, { limits: { ...LAB_LIMITS, terminateMs: 15 } });
  const riverThere = (await other.service.spot(RIVER, () => {})).spotId;
  const riverId = (await other.service.solve({ spotId: riverThere, iterations: 1000 })).solveId;
  other.made[0].unconfirmed = true;
  assert.equal(await codeOf(other.service.preflopSolve({ ...HU, replace: riverId }, () => {})), 'LAB_STUCK');
  assert.equal(other.made[0].terminateCalls, 1);
  assert.equal(await codeOf(other.service.preflopSolve(HU, () => {})), 'LAB_STUCK');
  assert.equal(other.made.length, 1);
  other.made[0].unconfirmed = false;
});

test('a push/fold thread not confirmed gone keeps a preflop start, named or not, from making a child (LAB_STUCK); once it has gone, the same start makes one', async (t) => {
  const it = lab(t, { solver: { preflopJob: stalled }, pushFoldLimits: { ...PUSHFOLD_LIMITS, terminateMs: 15 } });
  const { pushfold } = await it.service.pushfoldSolve(PUSH_FOLD);
  it.pfThreads[0].unconfirmed = true;
  assert.equal(await codeOf(it.service.preflopSolve({ ...HU, replace: pushfold.id }, () => {})), 'LAB_STUCK');
  assert.equal(await codeOf(it.service.preflopSolve(HU, () => {})), 'LAB_STUCK');
  assert.equal(it.made.length, 0);
  assert.ok(it.pfThreads[0].ended >= 1, 'it was asked to end');
  // the control: once the thread has gone, the same start makes its child
  it.pfThreads[0].confirm();
  const started = await it.service.preflopSolve({ ...HU, replace: pushfold.id }, () => {});
  assert.equal(started.preflop.state, 'starting');
  assert.equal(it.made.length, 1);
});

test('a child whose end was not confirmed and then exits is gone as it exits: the next start does not wait for the termination\'s limit', async (t) => {
  const it = lab(t, { solver: { preflopJob: stalled }, limits: { ...LAB_LIMITS, terminateMs: 60_000 } });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  it.made[0].unconfirmed = true;
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  const at = performance.now();
  const starting = it.service.solve({ spotId: river, iterations: 1, replace: solveId });
  await ticks(4);
  it.made[0].emit('exit', 1);
  await starting;
  assert.ok(performance.now() - at < 10_000, 'it went on as the child exited');
  assert.equal(it.made.length, 2);
});

// ---------------------------------------------------------------- deadlines and the game
const quick = (deadline, grace, more = {}) => ({ ...LAB_LIMITS, ...more, preflop: { ...LAB_LIMITS.preflop, deadlineMs: { headsUp: deadline, more: deadline }, graceMs: grace } });

test('one deadline from the start: a child that never answers is ended at the deadline and its grace, a slow one within it is not', async (t) => {
  const silent = lab(t, { solver: { preflopJob: () => ({ handle() {} }) }, limits: quick(60, 30) });
  const at = performance.now();
  const { solveId } = (await silent.service.preflopSolve(HU, () => {})).preflop;
  await silent.over(solveId);
  assert.ok(performance.now() - at >= 85, 'not before the deadline and its grace');
  const meta = (await silent.service.preflopStatus(solveId, () => {})).preflop;
  assert.deepEqual([meta.state, meta.code], ['failed', 'LAB_TIMEOUT']);
  await until(() => silent.made[0].terminated);
  // the postflop reply limit is not this solve's: a start answered after it, within the solve's deadline, stands
  const slow = lab(t, { solver: { preflopJob: (post) => ({ handle(message) { if (message.type === 'preflopStart') setTimeout(() => stalled(post).handle(message), 120); } }) },
    limits: quick(400, 100, { replyMs: 20 }) });
  const late = (await slow.service.preflopSolve(HU, () => {})).preflop.solveId;
  await until(async () => (await slow.state(late)) === 'running');
});

test('a result that comes past the absolute deadline is not committed, even before the deadline\'s timer has run; one within its grace is', async (t) => {
  const { deadlineMs: { headsUp }, graceMs } = LAB_LIMITS.preflop;
  // when the held result is let out, on the service's clock from the start: just past the deadline (in the grace), at the end of
  // the grace, and a millisecond past it
  for (const [at, committed] of [[headsUp + 1, true], [headsUp + graceMs, true], [headsUp + graceMs + 1, false]]) {
    let clock = 0;
    const it = lab(t, { monotonic: () => clock });
    const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
    const release = it.made[0].hold((message) => message.result?.bytes !== undefined);
    await until(async () => (await it.state(solveId)) === 'finishing');
    await until(() => it.made[0].holding() === 1, 'the result is held');
    clock = at;
    release();
    await it.over(solveId);
    const meta = (await it.service.preflopStatus(solveId, () => {})).preflop;
    assert.deepEqual([meta.state, meta.code], committed ? ['done', null] : ['failed', 'LAB_TIMEOUT'], String(at));
    assert.equal(cacheFiles(it.cache).length, committed ? 1 : 0, String(at));
  }
});

test('a failure heard past the absolute deadline is the solve\'s timeout, whatever it was, even before the deadline\'s timer has run; one heard at its end keeps its code', async (t) => {
  const { deadlineMs: { headsUp }, graceMs } = LAB_LIMITS.preflop;
  // How it fails: the child ends (the relay's exit), the child says it failed (with a code of the solve's own), the start is refused,
  // the result is refused once the child said it was done.
  const ways = {
    'the child ends': { kept: 'LAB_FAILED', job: stalled, fail: (it) => it.made[0].lose() },
    'the child says it failed': { kept: 'LAB_TOO_LARGE', job: stalled, fail: (it, say) => say({ event: 'failed', code: 'LAB_TOO_LARGE', status: { phase: 'iterating', iteration: 25, maxIterations: 3000, elapsedMs: 9 }, notices: 0 }) },
    'its start is refused': { kept: 'LAB_FAILED', job: null, fail: (it, say, refuse) => refuse() },
    'its result is refused': { kept: 'LAB_FAILED', job: null, result: true, fail: (it, say, refuse) => refuse() },
  };
  for (const [how, { kept, job, result = false, fail }] of Object.entries(ways)) {
    // when it is heard, on the service's clock from the start: at the end of the grace, and a millisecond past it
    for (const [at, code] of [[headsUp + graceMs, kept], [headsUp + graceMs + 1, 'LAB_TIMEOUT']]) {
      const what = `${how}, at ${at}`;
      let clock = 0;
      let say = null;
      let refuse = null;
      const it = lab(t, { monotonic: () => clock, solver: { preflopJob: (post) => {
        say = post;
        if (job) return job(post);
        return { handle(message) {
          if (message.type === 'preflopStart' && result) {
            post({ id: message.id, ok: true, result: { status: { phase: 'iterating', iteration: 0, maxIterations: 3000, elapsedMs: 0 } }, notices: 0 });
            post({ event: 'done', status: { phase: 'encoding', iteration: 150, maxIterations: 3000, elapsedMs: 5 }, notices: 0 });
          } else if (message.type === 'preflopStart' || message.type === 'result') refuse = () => post({ id: message.id, ok: false, code: 'LAB_FAILED', notices: 0 });
        } };
      } } });
      const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
      if (job) await until(async () => (await it.state(solveId)) === 'running', `${what}: it runs`);
      else await until(() => refuse !== null, `${what}: the request is with the child`);
      clock = at;
      fail(it, say, refuse);
      await it.over(solveId);
      const meta = (await it.service.preflopStatus(solveId, () => {})).preflop;
      assert.deepEqual([meta.state, meta.code], ['failed', code], what);
      assert.equal(await codeOf(it.service.preflopNode({ id: solveId, node: 0 }, () => {})), code, `${what}: no node`);
      assert.equal(cacheFiles(it.cache).length, 0, `${what}: nothing cached`);
      // once the child's end is confirmed, the next start makes a child
      await until(() => it.made[0].terminated, `${what}: the child is gone`);
      assert.equal((await it.service.preflopSolve({ ...HU, stacksBb: [16, 16] }, () => {})).preflop.state, 'starting', what);
      assert.equal(it.made.length, 2, what);
    }
  }
});

test('a game of this store: one thread from the start when it is there; noticed later, told to the child for its next request', async (t) => {
  let playing = true;
  const it = lab(t, { solver: { preflopJob: stalled }, playing: () => playing, limits: { ...LAB_LIMITS, gameEveryMs: 20 } });
  await it.service.preflopSolve(HU, () => {});
  assert.deepEqual([it.made[0].posted[0].workers, it.made[0].posted[0].active], [2, 1]);
  await sleep(80);
  assert.deepEqual(it.made[0].types(), ['preflopStart'], 'nothing to tell while it stays');
  playing = false;
  await until(() => it.made[0].posted.some((m) => m.type === 'threads' && m.active === 2), 'the game ended');
  playing = true;
  await until(() => it.made[0].posted.some((m, k) => k > 1 && m.type === 'threads' && m.active === 1), 'a game began');
  // without a game at the start: all the threads
  const free = lab(t, { solver: { preflopJob: stalled } });
  await free.service.preflopSolve(HU, () => {});
  assert.equal(free.made[0].posted[0].active, 2);
});

// ---------------------------------------------------------------- commit, stop, and what is shown
test('a result held while the solve is stopped, replaced, ended or lost goes nowhere, chip or in prize money; a stop is answered as the solve is', async (t) => {
  // (implementation review r1: a result in prize money too)
  for (const [how, body] of ['stop', 'replace', 'dispose', 'lose', 'error'].flatMap((x) => [[x, HU], [x, HU_ICM]])) {
    const it = lab(t);
    const { solveId } = (await it.service.preflopSolve(body, () => {})).preflop;
    const release = it.made[0].hold((message) => message.result?.bytes !== undefined);
    await until(async () => (await it.state(solveId)) === 'finishing');
    // (the result's bytes are made and held, on their way)
    await until(() => it.made[0].holding() === 1, 'the result is held');
    let place = null;
    if (how === 'stop') assert.equal(it.service.preflopStop(solveId).preflop.state, 'stopped');
    if (how === 'replace') { const river = (await it.service.spot(RIVER, () => {})).spotId; place = (await it.service.solve({ spotId: river, iterations: 1, replace: solveId })).solveId; }
    if (how === 'dispose') await it.service.dispose();
    if (how === 'lose') it.made[0].lose();
    if (how === 'error') it.made[0].emit('error', new Error('injected'));
    // what was on its way reaches the service after all
    release({ late: true });
    await ticks(8);
    assert.equal(it.made[0].said.filter((message) => message.result?.bytes !== undefined).length, 1, `${how}: the bytes were told`);
    assert.deepEqual(cacheFiles(it.cache), [], how);
    if (how === 'stop') {
      assert.deepEqual((await it.service.preflopStatus(solveId, () => {})), { preflop: { ...it.service.preflopStop(solveId).preflop } });
      assert.equal(await codeOf(it.service.preflopNode({ id: solveId, node: 0 }, () => {})), 'LAB_NOT_FOUND');
    }
    if (how === 'replace') assert.equal(await codeOf(it.service.preflopStatus(solveId, () => {})), 'LAB_NOT_FOUND');
    if (how === 'lose' || how === 'error') assert.deepEqual((await it.service.preflopStatus(solveId, () => {})).preflop.code, 'LAB_FAILED');
    if (how === 'dispose') continue;
    // nothing of it was kept anywhere: the same request is solved again, by a child of its own
    const made = it.made.length;
    const again = (await it.service.preflopSolve({ ...body, ...(place ? { replace: place } : {}) }, () => {})).preflop;
    assert.notEqual(again.solveId, solveId, how);
    assert.equal(again.state, 'starting', `${how}: not a hit`);
    assert.equal(it.made.length, made + 1, how);
    assert.equal(it.made.at(-1).types()[0], 'preflopStart');
  }
  // a stop once it is done, and again: done
  const it = lab(t);
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  await it.over(solveId);
  assert.equal(it.service.preflopStop(solveId).preflop.state, 'done');
  assert.equal(it.service.preflopStop(solveId).preflop.state, 'done');
  // a stopped solve has no content even after another solve commits the same spec to the cache it reads
  const stopped = lab(t, { preflopCacheDir: it.cache, solver: { preflopJob: stalled } });
  const halted = (await stopped.service.preflopSolve({ ...HU, stacksBb: [16, 16] }, () => {})).preflop.solveId;
  assert.equal(stopped.service.preflopStop(halted).preflop.state, 'stopped');
  const other = (await it.service.preflopSolve({ ...HU, stacksBb: [16, 16] }, () => {})).preflop.solveId;
  await it.over(other);
  assert.equal(cacheFiles(it.cache).length, 2);
  assert.equal(await codeOf(stopped.service.preflopNode({ id: halted, node: 0 }, () => {})), 'LAB_NOT_FOUND');
  assert.deepEqual(await stopped.service.preflopStatus(halted, () => {}), { preflop: stopped.service.preflopStop(halted).preflop });
});

test('a cache that cannot be written leaves the solve done, its summary shown from what is held', async (t) => {
  const file = path.join(fresh('notadir'), 'file');
  fs.writeFileSync(file, 'x');
  const it = lab(t, { preflopCacheDir: file });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  await it.over(solveId);
  const shown = await it.service.preflopStatus(solveId, () => {});
  assert.equal(shown.preflop.state, 'done');
  assert.equal(shown.summary.specHash, hashOf(HU));
});

test('the summary and the nodes are locked while a measurement run is open; a start, its state and a stop are not', async (t) => {
  const it = await served(t);
  const { solveId } = (await it.json('POST', 'preflop-solve', HU)).preflop;
  await it.over(solveId);
  assert.equal((await it.json('POST', 'preflop-node', { id: solveId, node: 0 })).status, 200);
  it.gate.closed = true;
  const LOCKED = { status: 409, ok: false, code: 'GRID_LOCKED' };
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${solveId}`), LOCKED);
  assert.deepEqual(await it.json('POST', 'preflop-node', { id: solveId, node: 0 }), LOCKED);
  // a hit is metadata: it is said; its content is locked
  const hit = await it.json('POST', 'preflop-solve', HU);
  assert.equal(hit.preflop.state, 'done');
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${hit.preflop.solveId}`), LOCKED);
  assert.equal((await it.json('POST', 'preflop-stop', { id: solveId })).preflop.state, 'done');
  const other = await it.json('POST', 'preflop-solve', { ...HU, stacksBb: [16, 16] });
  assert.equal(other.preflop.state, 'starting');
  await it.over(other.preflop.solveId);
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${other.preflop.solveId}`), LOCKED);
  it.gate.closed = false;
  assert.equal((await it.json('GET', `preflop-solve?id=${other.preflop.solveId}`)).summary.stacksBb[0], 16);
});

test('a summary or a node that waits for the drill lock is said only if no run opened while it waited (LOCKED, then GRID_LOCKED)', async (t) => {
  const it = await served(t);
  const { solveId } = (await it.json('POST', 'preflop-solve', HU)).preflop;
  await it.over(solveId);
  for (const [name, ask] of [['summary', () => it.json('GET', `preflop-solve?id=${solveId}`)], ['node', () => it.json('POST', 'preflop-node', { id: solveId, node: 0 })]]) {
    // a run opens while it waits for the lock: what it waits to say is not said
    it.gate.busy = 1;
    it.gate.whileBusy = () => { it.gate.closed = true; };
    assert.deepEqual(await ask(), { status: 409, ok: false, code: 'GRID_LOCKED' }, name);
    assert.equal(it.gate.busy, 0, `${name}: it waited`);
    it.gate.closed = false;
    // none opens: it is said once the lock is had
    it.gate.busy = 1;
    it.gate.whileBusy = null;
    const said = await ask();
    assert.equal(said.status, 200, name);
    assert.ok(name === 'summary' ? said.summary : said.node, name);
  }
});

test('the summary of a record is of its own request, however its result is found: held, read back from the cache, or a hit', async (t) => {
  const it = await served(t, { limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 1 } } });
  const ids = [];
  for (const body of [HU, { ...HU, stacksBb: [16, 16] }, { ...HU, anteBbPercent: 50 }]) {
    const { solveId } = (await it.service.preflopSolve(body, () => {})).preflop;
    await it.over(solveId);
    ids.push([solveId, body]);
  }
  // one result is held: the others are read back from the cache
  for (const [solveId, body] of ids) {
    const { summary } = await it.service.preflopStatus(solveId, () => {});
    assert.deepEqual([summary.stacksBb, summary.anteBbPercent, summary.specHash], [body.stacksBb, body.anteBbPercent, hashOf(body)]);
  }
  // a hit of a request that is not the default's (a stack to the hundredth, an ante), read again once another result is held
  const odd = { ...HU, stacksBb: [16.01, 16.01], anteBbPercent: 50 };
  const cold = (await it.service.preflopSolve(odd, () => {})).preflop.solveId;
  await it.over(cold);
  const hit = (await it.service.preflopSolve(odd, () => {})).preflop;
  assert.deepEqual([hit.state, hit.solveId === cold], ['done', false], 'a hit, a record of its own');
  await it.over((await it.service.preflopSolve({ ...HU, stacksBb: [17, 17] }, () => {})).preflop.solveId);
  for (const solveId of [hit.solveId, cold]) {
    const { summary } = await it.service.preflopStatus(solveId, () => {});
    assert.deepEqual([summary.stacksBb, summary.anteBbPercent, summary.specHash], [odd.stacksBb, 50, hashOf(odd)]);
  }
  // a result that is neither held nor cached any more is gone
  for (const name of fs.readdirSync(it.cache, { recursive: true })) { const file = path.join(it.cache, String(name)); if (fs.statSync(file).isFile()) fs.rmSync(file); }
  assert.deepEqual(await it.json('GET', `preflop-solve?id=${ids[0][0]}`), { status: 404, ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' });
  assert.deepEqual(await it.json('POST', 'preflop-node', { id: ids[0][0], node: 0 }), { status: 404, ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' });
});

test('a failed solve has no content even once another solve commits the same spec', async (t) => {
  const it = lab(t);
  const failed = (await it.service.preflopSolve(HU, () => {})).preflop.solveId;
  it.made[0].lose();
  await until(async () => (await it.state(failed)) === 'failed', 'it failed');
  const other = (await it.service.preflopSolve(HU, () => {})).preflop.solveId;
  await it.over(other);
  assert.equal(cacheFiles(it.cache).length, 1);
  const status = await it.service.preflopStatus(failed, () => {});
  assert.deepEqual([status.preflop.state, status.preflop.code, status.summary], ['failed', 'LAB_FAILED', undefined]);
  assert.equal(await codeOf(it.service.preflopNode({ id: failed, node: 0 }, () => {})), 'LAB_FAILED');
});

// ---------------------------------------------------------------- a request about a flop, gate by gate (DESIGN §11.2, §11.4)
const QUICK = [{ AA: 1 }, { KK: 1 }];
const LOCKED_ANSWER = { status: 409, ok: false, code: 'GRID_LOCKED' };
/** A served lab with a flop solve that runs (its spot QUICK), and the HU result in its cache when `cached`. */
async function withFlop(t, { cached = false, solver = {} } = {}) {
  const cache = fresh('cache');
  if (cached) { const first = lab(t, { preflopCacheDir: cache }); const { solveId } = (await first.service.preflopSolve(HU, () => {})).preflop; await first.over(solveId); }
  const it = await served(t, { preflopCacheDir: cache, solver });
  const spot = (await it.service.spot(FLOP, () => {})).spotId;
  const flop = (await it.service.editSpot({ spotId: spot, ranges: QUICK }, () => {})).spotId;
  const flopId = (await it.service.solve({ spotId: flop, iterations: 1000 })).solveId;
  await until(async () => (await it.service.status(flopId)).state === 'running', 'the flop runs');
  return { ...it, flop, flopId };
}

test('a preflop start that names a flop: a run that opens after any of its gates finds no more done than up to that gate, and the answer is said in the gate', async (t) => {
  // Gates: the entrance; its turn; once what it is let have is reckoned; the flop let go of; after it is gone; then what is said (a run
  // that opens after that one finds the answer out). What is done by the time the run opens:
  const wanted = ['', '', '', 'flop ended', 'flop ended, preflop made'];
  const seen = [];
  for (let k = 1; k <= wanted.length; k += 1) {
    const it = await withFlop(t);
    it.gate.passed = 0;
    it.gate.closeAfter = k;
    const answer = await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId });
    await ticks(8);
    const flopChild = it.made[0];
    const done = [flopChild.terminateCalls > 0 ? 'flop ended' : null, it.made.length > 1 ? 'preflop made' : null].filter(Boolean).join(', ');
    seen.push(done);
    assert.deepEqual(answer, LOCKED_ANSWER, `the run opens after gate ${k}`);
    if (it.made.length > 1) assert.equal(it.made[1].types()[0], 'preflopStart');
  }
  assert.deepEqual(seen, wanted);
  // a gate that stays open: all of it, said in the sixth
  const it = await withFlop(t);
  it.gate.passed = 0;
  const answer = await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId });
  assert.deepEqual([answer.status, answer.preflop.state, it.gate.passed], [200, 'starting', 6]);
});

test('a preflop start that names a flop, whose solve is over by the time its answer is said in the last gate: the answer keeps the deadline (the solve was started); a hit\'s has none', async (t) => {
  const it = await withFlop(t);
  it.gate.passed = 0;
  // (the sixth pass says the answer: by then the preflop solve has ended, and its child is let go)
  it.gate.before = async (pass) => { if (pass === 6) await until(() => it.made.length > 1 && it.made[1].terminateCalls > 0, 'the preflop solve is over', 60_000); };
  const answer = await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId });
  it.gate.before = null;
  assert.deepEqual([answer.status, answer.preflop.state, answer.preflop.limitMs, it.gate.passed], [200, 'done', 60_000, 6]);
  const hit = await it.json('POST', 'preflop-solve', HU);
  assert.deepEqual([hit.status, hit.preflop.state, hit.preflop.limitMs], [200, 'done', null]);
  assert.notEqual(hit.preflop.solveId, answer.preflop.solveId);
});

test('a child not confirmed gone keeps a flop start and a preflop start from making another, in either direction (LAB_STUCK); once it is gone the start stands', async (t) => {
  // a flop solve's child: a preflop start in its place
  const it = await withFlop(t);
  it.made[0].unconfirmed = true;
  assert.equal(await codeOf(it.service.preflopSolve({ ...HU, replace: it.flopId }, () => {})), 'LAB_STUCK');
  assert.deepEqual([it.made.length, it.made[0].terminateCalls], [1, 1]);
  it.made[0].lose();
  const started = await it.json('POST', 'preflop-solve', HU);
  assert.deepEqual([started.status, started.preflop.state, it.made.length], [200, 'starting', 2]);
  // a preflop solve's child: a flop start in its place
  const other = await withFlop(t, { solver: { preflopJob: stalled } });
  const preId = (await other.json('POST', 'preflop-solve', { ...HU, replace: other.flopId })).preflop.solveId;
  await until(async () => (await other.state(preId)) === 'running');
  const child = other.made.at(-1);
  child.unconfirmed = true;
  const made = other.made.length;
  assert.equal(await codeOf(other.service.solve({ spotId: other.flop, iterations: 2, replace: preId })), 'LAB_STUCK');
  assert.deepEqual([other.made.length, child.terminateCalls], [made, 1], 'no child beside the one not confirmed gone');
  child.lose();
  const flopAgain = await other.json('POST', 'solve', { spotId: other.flop, iterations: 2, replace: preId });
  assert.deepEqual([flopAgain.status, other.made.length], [200, made + 1]);
});

test('a flop start in the place of a preflop solve asks the gate before it ends it: a run that opens after its turn leaves the preflop solve as it was', async (t) => {
  const it = await withFlop(t, { solver: { preflopJob: stalled } });
  // a preflop solve in the place of the flop's (the gate open), then a flop start in its place
  const preId = (await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId })).preflop.solveId;
  await until(async () => (await it.state(preId)) === 'running');
  const madeBefore = it.made.length;
  it.gate.passed = 0;
  it.gate.closeAfter = 2;
  assert.deepEqual(await it.json('POST', 'solve', { spotId: it.flop, iterations: 2, replace: preId }), LOCKED_ANSWER);
  await ticks(8);
  assert.equal(await it.state(preId), 'running', 'the preflop solve is not ended');
  assert.equal(it.made.at(-1).terminateCalls, 0);
  assert.equal(it.made.length, madeBefore);
  // with the gate open it is ended, and the flop solve starts
  it.gate.closed = false;
  it.gate.closeAfter = null;
  const started = await it.json('POST', 'solve', { spotId: it.flop, iterations: 2, replace: preId });
  assert.equal(started.status, 200);
  assert.equal(it.made.at(-2).terminateCalls, 1);
  assert.equal(await codeOf(it.service.preflopStatus(preId, () => {})), 'LAB_NOT_FOUND');
});

test('a hit and the same live solve, asked for in a flop\'s place: said in the gate, the flop solve left as it is', async (t) => {
  const it = await withFlop(t, { cached: true });
  const hit = await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId });
  assert.deepEqual([hit.status, hit.preflop.state], [200, 'done']);
  assert.equal((await it.service.status(it.flopId)).state, 'running');
  assert.equal(it.made.length, 1);
  it.gate.closed = true;
  assert.deepEqual(await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId }), LOCKED_ANSWER);
  // (and a start that names no flop is a hit all the same, outside the gate)
  assert.equal((await it.json('POST', 'preflop-solve', HU)).preflop.state, 'done');
  it.gate.closed = false;
  // the same live solve: the one in the place, said in the gate
  const live = await withFlop(t, { solver: { preflopJob: stalled } });
  const preId = (await live.json('POST', 'preflop-solve', { ...HU, replace: live.flopId })).preflop.solveId;
  assert.equal((await live.json('POST', 'preflop-solve', { ...HU, replace: `flop-${'e'.repeat(24)}` })).preflop.solveId, preId);
  live.gate.closed = true;
  assert.deepEqual(await live.json('POST', 'preflop-solve', { ...HU, replace: `flop-${'e'.repeat(24)}` }), LOCKED_ANSWER);
});

test('a hit, the same live solve and a place another solve holds, asked for in a flop\'s place: said in the gate, whichever gate a run opens after', async (t) => {
  const STALE = `flop-${'e'.repeat(24)}`;
  // Each case: how its fixture is made, and the request (each names a flop, so each answer is said in the gate).
  const cases = {
    hit: { make: () => withFlop(t, { cached: true }), body: (it) => ({ ...HU, replace: it.flopId }), status: 200 },
    // (the flop solve is let go of here: the place is the preflop solve's, and it is that one that is left as it is)
    live: {
      make: async () => {
        const it = await withFlop(t, { solver: { preflopJob: stalled } });
        it.placeId = (await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId })).preflop.solveId;
        await until(async () => (await it.state(it.placeId)) === 'running');
        return it;
      },
      body: () => ({ ...HU, replace: STALE }), status: 200,
    },
    // (another spec, naming a flop that is not the one in the place: the place is told of, as LAB_OCCUPIED)
    occupied: { make: () => withFlop(t), body: () => ({ ...HU, stacksBb: [20, 20], replace: STALE }), status: 409 },
  };
  for (const [name, { make, body, status }] of Object.entries(cases)) {
    // the gates there are, with none closing: the answer is said in the last one
    const open = await make();
    const made = open.made.length;
    open.gate.passed = 0;
    const answer = await open.json('POST', 'preflop-solve', body(open));
    assert.equal(answer.status, status, name);
    if (name === 'occupied') assert.equal(answer.code, 'LAB_OCCUPIED');
    const gates = open.gate.passed;
    // the entrance, its turn, and the one the answer is said in: all three are asked whatever the case; and one more once what it is
    // let have is reckoned, for one that gets that far
    assert.equal(gates, name === 'occupied' ? 4 : 3, `${name}: the entrance, its turn and the answer's`);
    assert.equal(open.made.length, made, `${name}: nothing is made`);
    // the answer, or the refusal, is written while the drill lock is held (as everything of a flop is)
    const told = await make();
    const heard = [];
    const lockHeld = () => fs.existsSync(path.join(told.store, '.training', 'drill.lock.d'));
    const send = Object.assign((payload) => { heard.push({ said: payload.preflop?.state ?? null, locked: lockHeld() }); },
      { refuse: (error) => { heard.push({ said: error.code, locked: lockHeld() }); } });
    await told.service.preflopSolve(body(told), send).catch(() => {});
    assert.deepEqual(heard, [{ said: name === 'occupied' ? 'LAB_OCCUPIED' : name === 'hit' ? 'done' : 'running', locked: true }], `${name}: said once, in the gate`);
    // a run that opens after any gate but the last: locked, and nothing of the flop solve or the place changes
    for (let k = 1; k < gates; k += 1) {
      const it = await make();
      const before = it.made.length;
      it.gate.passed = 0;
      it.gate.closeAfter = k;
      assert.deepEqual(await it.json('POST', 'preflop-solve', body(it)), LOCKED_ANSWER, `${name}: the run opens after gate ${k} of ${gates}`);
      await ticks(8);
      // (the run is over again, to look: a flop's state passes the gate too)
      it.gate.closed = false;
      it.gate.closeAfter = null;
      if (it.placeId) assert.equal(await it.state(it.placeId), 'running', `${name}: the preflop solve in the place is left as it is`);
      else assert.equal((await it.service.status(it.flopId)).state, 'running', `${name}: the flop solve is left as it is`);
      assert.equal(it.made.length, before);
      assert.equal(it.made.at(-1).terminateCalls, 0);
    }
  }
});

// ---------------------------------------------------------------- what a child says, and what is let in
test('a failure the child tells keeps its code when it is one of the solve\'s own, LAB_FAILED otherwise; a node of it is refused with that code', async (t) => {
  for (const [said, kept] of [['LAB_TIMEOUT', 'LAB_TIMEOUT'], ['LAB_TOO_LARGE', 'LAB_TOO_LARGE'], ['PFLAB_TABLE_MISMATCH', 'PFLAB_TABLE_MISMATCH'], ['LAB_BUSY', 'LAB_FAILED'], ['OTHER', 'LAB_FAILED']]) {
    const failing = (post) => ({ handle(message) { if (message.type === 'preflopStart') { post({ id: message.id, ok: true, result: { status: { phase: 'iterating', iteration: 0, maxIterations: 3000, elapsedMs: 0 } }, notices: 0 }); post({ event: 'failed', code: said, status: { phase: 'iterating', iteration: 25, maxIterations: 3000, elapsedMs: 9 }, notices: 0 }); } } });
    const it = lab(t, { solver: { preflopJob: failing } });
    const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
    await it.over(solveId);
    const meta = (await it.service.preflopStatus(solveId, () => {})).preflop;
    assert.deepEqual([meta.state, meta.code, meta.iteration, meta.phase], ['failed', kept, 25, null], said);
    assert.equal(await codeOf(it.service.preflopNode({ id: solveId, node: 0 }, () => {})), kept, said);
    await until(() => it.made[0].terminated);
  }
});

test('a result that is not the one asked for is not committed: another spec\'s, or bytes that are no result', async (t) => {
  const other = resultBytes({ ...HU, stacksBb: [16, 16] });
  const mine = resultBytes(HU);
  for (const [label, bytes, state] of [['another spec', other, 'failed'], ['no result', new Uint8Array([1, 2, 3]), 'failed'], ['none', undefined, 'failed'], ['the right one', mine, 'done']]) {
    const answering = (post) => ({ handle(message) {
      if (message.type === 'preflopStart') { post({ id: message.id, ok: true, result: { status: { phase: 'preparing', iteration: 0, maxIterations: 3000, elapsedMs: 0 } }, notices: 0 }); post({ event: 'done', status: { phase: 'encoding', iteration: 150, maxIterations: 3000, elapsedMs: 5 }, notices: 0 }); }
      if (message.type === 'result') post({ id: message.id, ok: true, result: { bytes }, notices: 0 });
    } });
    const it = lab(t, { solver: { preflopJob: answering } });
    const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
    await it.over(solveId);
    const meta = (await it.service.preflopStatus(solveId, () => {})).preflop;
    assert.deepEqual([meta.state, meta.code], state === 'done' ? ['done', null] : ['failed', 'LAB_FAILED'], label);
    assert.equal(cacheFiles(it.cache).length, state === 'done' ? 1 : 0, label);
  }
});

test('the last eight records are kept; a held result not read for a while is let go of', async (t) => {
  const it = lab(t, { limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, keptIdleMs: 40 } } });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  await it.over(solveId);
  const hits = [];
  for (let k = 0; k < 8; k += 1) hits.push((await it.service.preflopSolve(HU, () => {})).preflop.solveId);
  assert.equal(await codeOf(it.service.preflopStatus(solveId, () => {})), 'LAB_NOT_FOUND', 'the ninth record pushed the first out');
  assert.equal((await it.service.preflopStatus(hits[0], () => {})).preflop.state, 'done');
  // held while it is read: the cache can go
  for (const name of fs.readdirSync(it.cache, { recursive: true })) { const file = path.join(it.cache, String(name)); if (fs.statSync(file).isFile()) fs.rmSync(file); }
  assert.equal((await it.service.preflopStatus(hits[1], () => {})).summary.specHash, hashOf(HU));
  await sleep(80);
  const gone = await errorOf(it.service.preflopStatus(hits[1], () => {}));
  assert.deepEqual([gone.code, gone.reason], ['LAB_NOT_FOUND', 'gone']);
});

test('the checks of a start come in their order: the tables there, then the memory, then the tables read; on as many threads as fit', async (t) => {
  const THREE = { seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 0, payouts: null };
  const tables = fresh('tables');
  // no table and too little memory: the table first
  const tight = lab(t, { pushFoldTablesDir: tables, memory: () => 1000 });
  assert.equal(await codeOf(tight.service.preflopSolve(THREE, () => {})), 'PFLAB_TABLE_MISSING');
  // a table of the right size that is not the committed one: the memory first, then the table as it is read
  const file = path.join(tables, 'allin3-v1.bin');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, tableBytes(3));
  assert.equal(await codeOf(tight.service.preflopSolve(THREE, () => {})), 'LAB_TOO_LARGE');
  const roomy = lab(t, { pushFoldTablesDir: tables });
  const read = await errorOf(roomy.service.preflopSolve(THREE, () => {}));
  assert.deepEqual([read.code, read.table], ['PFLAB_TABLE_MISMATCH', 'triple']);
  assert.equal(roomy.made.length + tight.made.length, 0);
  // The pair table, which comes with the repository, is looked at by its size first too, at every seat count (heads-up included):
  // a file of the wrong size is never read, and nothing of the memory is reckoned for it.
  const asked = [];
  const pairGone = (options) => { asked.push(options); return { ...pushFoldTablesStatus(options), pair: 'missing' }; };
  for (const body of [HU, THREE]) {
    const broken = lab(t, { pushFoldTablesDir: tables, memory: () => 1000, preflopTableStatus: pairGone });
    const refused = await errorOf(broken.service.preflopSolve(body, () => {}));
    assert.deepEqual([refused.code, refused.table], ['PFLAB_TABLE_MISSING', 'pair'], `${body.seats} seats`);
    assert.equal(broken.made.length, 0);
  }
  assert.deepEqual(asked, [{ dir: tables }, { dir: tables }], 'the status is asked of the folder the service reads the tables from');
  // the threads: as many as fit, from those there are down to one
  const two = allowanceOf(HU, 2);
  const one = allowanceOf(HU, 1);
  assert.ok(two > one);
  for (const [limit, workers] of [[two, 2], [two - 1, 1], [one, 1]]) {
    const it = lab(t, { memory: () => limit, solver: { preflopJob: stalled } });
    await it.service.preflopSolve(HU, () => {});
    assert.deepEqual([it.made[0].posted[0].workers, it.made[0].posted[0].maxBytes], [workers, workers === 2 ? two : one], String(limit));
  }
  const none = await errorOf(lab(t, { memory: () => one - 1 }).service.preflopSolve(HU, () => {}));
  assert.deepEqual([none.code, none.needed, none.limit], ['LAB_TOO_LARGE', one, one - 1]);
});

// (implementation review r2) A start waits for its admission, and another start for its turn. A
// nine-seat solve in prize money made its end-state values (the ICM of every outcome of every end) anew for every holder of
// every thread count it tried: seconds where a chip admission takes a fraction of one. It makes them once.
test('B2b: a nine-seat admission in prize money tries its thread counts on end-state values made once, near what a chip one takes', async (t) => {
  const tables = fresh('tables');
  const file = path.join(tables, 'allin3-v1.bin');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, tableBytes(3));
  const NINE = { seats: 9, stacksBb: Array(9).fill(100), anteBbPercent: 100, payouts: null };
  const NINE_ICM = { ...NINE, payouts: 'mtt-ft-9' };
  const needed = new Map([[NINE, allowanceOf(NINE, 1)], [NINE_ICM, allowanceOf(NINE_ICM, 1)]]);
  // five counts tried, none fits: refused with what one thread needs
  const refusal = async (body) => {
    const it = lab(t, { pushFoldTablesDir: tables, memory: () => 1000, threads: () => 5 });
    const started = performance.now();
    const refused = await errorOf(it.service.preflopSolve(body, () => {}));
    const ms = performance.now() - started;
    assert.deepEqual([refused.code, refused.needed, it.made.length], ['LAB_TOO_LARGE', needed.get(body), 0]);
    return ms;
  };
  // the least of two each, in turn (a busy machine slows both)
  const chip = [];
  const icm = [];
  for (let k = 0; k < 2; k += 1) { chip.push(await refusal(NINE)); icm.push(await refusal(NINE_ICM)); }
  const [c, i] = [Math.min(...chip), Math.min(...icm)];
  t.diagnostic(`admission of nine seats on five counts: chip ${chip.map(Math.round)} ms, prize money ${icm.map(Math.round)} ms`);
  assert.ok(i < 2.5 * c, `the admission in prize money took ${Math.round(i)} ms, in chips ${Math.round(c)} ms`);
});

// (#498 PR-B2b, the coordinator's ruling on B10, DESIGN §13.6) A nine-seat ICM estimate counts its workers' native bytes: on a limit that
// one thread's allowance passes by a byte the solve is refused, with what one thread needs and the limit. It counts its ordering rows no
// more once its workers run (#581): the limit of a machine of 8 GiB, which that allowance passed before, is one it fits.
test('B2b: a nine-seat solve in prize money is refused with what one thread needs and the limit when that is a byte too much', async (t) => {
  const tables = fresh('tables');
  const file = path.join(tables, 'allin3-v1.bin');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, tableBytes(3));
  const NINE_ICM = { seats: 9, stacksBb: Array(9).fill(100), anteBbPercent: 100, payouts: 'mtt-ft-9' };
  const needed = allowanceOf(NINE_ICM, 1);
  assert.ok(needed <= 0.4 * 8 * 1024 ** 3, `${needed} bytes`);
  const it = lab(t, { pushFoldTablesDir: tables, memory: () => needed - 1, threads: () => 5 });
  const refused = await errorOf(it.service.preflopSolve(NINE_ICM, () => {}));
  assert.deepEqual([refused.code, refused.reason, refused.needed, refused.limit, it.made.length], ['LAB_TOO_LARGE', 'memory', needed, needed - 1, 0]);
  // on that byte more it passes the memory and is refused only when the table, a sparse file of the right size, is read
  const fits = lab(t, { pushFoldTablesDir: tables, memory: () => needed, threads: () => 5 });
  const passed = await errorOf(fits.service.preflopSolve(NINE_ICM, () => {}));
  assert.deepEqual([passed.code, passed.table, fits.made.length], ['PFLAB_TABLE_MISMATCH', 'triple', 0]);
  // a chip solve of the same table is admitted on one thread's allowance of before (its estimate has no native bytes): it passes the
  // memory and is refused only when the table, a sparse file of the right size, is read (the closed check of PR-B2b: the control
  // names the step it reaches, and the allowance is pinned to its bytes of 189b77e1)
  // (#626: and 1.7 times the 24 bytes of each of its 14,500 nodes)
  const CHIP_ONE_THREAD = 2812776178 + 591600;
  assert.equal(allowanceOf({ ...NINE_ICM, payouts: null }, 1), CHIP_ONE_THREAD);
  const chip = lab(t, { pushFoldTablesDir: tables, memory: () => CHIP_ONE_THREAD, threads: () => 5 });
  const read = await errorOf(chip.service.preflopSolve({ ...NINE_ICM, payouts: null }, () => {}));
  assert.deepEqual([read.code, read.table, chip.made.length], ['PFLAB_TABLE_MISMATCH', 'triple', 0]);
});

// ---------------------------------------------------------------- what a start is let have, reckoned on a thread of its own (#614)
// A start waits for it with its turn held; whatever else the lab is asked is answered meanwhile, and its timers run.
const OTHER = { ...HU, stacksBb: [20, 20] };
const threadsTold = (child) => child.types().filter((type) => type === 'threads').length;
/** A folder whose three-seat table is of the right size and not the committed one. */
const sparseTriple = () => {
  const tables = fresh('tables');
  const file = path.join(tables, 'allin3-v1.bin');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, tableBytes(3));
  return tables;
};
const outOfMemory = (admission) => { admission.emit('error', Object.assign(new Error('out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' })); admission.die(); };
const pendingOf = (promise) => { const seen = { over: false }; promise.then((value) => { Object.assign(seen, { over: true, value }); }, (error) => { Object.assign(seen, { over: true, error }); }); return seen; };
/** A lab whose admissions are held, with a preflop solve of HU that runs in the place. */
async function heldLab(t, options = {}) {
  const { held, makeAdmission } = heldAdmissions();
  const it = lab(t, { solver: { preflopJob: stalled }, makeAdmission, ...options });
  const first = it.service.preflopSolve(HU, () => {});
  await until(() => held.length === 1, 'its admission is asked');
  held[0].finish();
  const liveId = (await first).preflop.solveId;
  await until(async () => (await it.state(liveId)) === 'running', 'the live solve runs');
  return { ...it, held, liveId };
}

test('#614: while a start waits for its admission, the state of the live solve, a node of a finished one, a stop and a hit are answered', async (t) => {
  const it = await heldLab(t);
  const DONE = { ...HU, stacksBb: [25, 25] };
  assert.equal(writeCachedResult(hashOf(DONE), resultBytes(DONE), { dir: it.cache }), true);
  const start = pendingOf(it.service.preflopSolve({ ...OTHER, replace: it.liveId }, () => {}));
  await until(() => it.held.length === 2, 'the admission is asked');
  assert.equal(await it.state(it.liveId), 'running');
  const hit = (await it.service.preflopSolve(DONE, () => {})).preflop;
  assert.equal(hit.state, 'done');
  assert.equal((await it.service.preflopNode({ id: hit.solveId, node: 0 }, () => {})).node.history, '');
  assert.ok(await it.service.presets({}, () => {}));
  assert.equal((await it.service.preflopStop(it.liveId)).preflop.state, 'stopped');
  assert.deepEqual([start.over, it.made.length], [false, 1], 'and the start waits all the while');
  it.held[1].finish();
  await until(() => start.over, 'the start is answered');
  assert.deepEqual([start.value.preflop.state, it.made.length, it.made[1].posted[0].type], ['starting', 2, 'preflopStart']);
});

test('#614: starts are admitted one at a time, in the order they came: no other admission is asked while one is reckoned', async (t) => {
  const it = await heldLab(t);
  const second = pendingOf(it.service.preflopSolve({ ...OTHER, replace: it.liveId }, () => {}));
  const third = pendingOf(it.service.preflopSolve({ ...HU, stacksBb: [30, 30], replace: it.liveId }, () => {}));
  await until(() => it.held.length === 2, 'the first of the two is asked');
  await ticks(8);
  assert.deepEqual([it.held.length, second.over, third.over], [2, false, false]);
  it.held[1].finish();
  await until(() => second.over && it.held.length === 3, 'the next is asked once the first is answered');
  assert.deepEqual(it.held.slice(1).map(({ question }) => question.spec.stacks), [[2000, 2000], [3000, 3000]]);
  it.held[2].finish();
  await until(() => third.over, 'and is answered in turn');
  // (the place is the second's by now, and the third named the one before it)
  assert.deepEqual([third.error?.code, third.error?.solve?.solveId], ['LAB_OCCUPIED', second.value.preflop.solveId]);
});

test('#614: the admission is asked with the threads there are and the memory limit, each read once, as the start\'s turn comes', async (t) => {
  const { held, makeAdmission } = heldAdmissions();
  const read = { memory: 0 };
  let count = null;
  const threads = new Promise((resolve) => { count = resolve; });
  const it = lab(t, { makeAdmission, solver: { preflopJob: stalled }, threads: () => threads, memory: () => { read.memory += 1; return 2 ** 40; } });
  read.memory = 0;
  const start = it.service.preflopSolve(HU, () => {});
  await until(() => held.length === 1, 'the admission is asked');
  assert.deepEqual([held[0].question.most, held[0].question.limit, read.memory], [solverThreads(), 2 ** 40, 1]);
  // the lookup answers while it is reckoned: the start is made with the count that was asked about
  count(solverThreads() + 1);
  await threads;
  await ticks();
  held[0].finish();
  await start;
  assert.deepEqual([it.made[0].posted[0].workers, it.made[0].posted[0].maxBytes, read.memory], [solverThreads(), allowanceOf(HU, solverThreads()), 1]);
});

test('#614: an admission that fails, is too large or finds its table gone leaves the live solve as it was; the next start is made', async (t) => {
  let limit = 2 ** 40;
  let present = true;
  const it = await heldLab(t, { memory: () => limit });
  const again = async (settle) => {
    const at = it.held.length;
    const start = pendingOf(it.service.preflopSolve({ ...OTHER, replace: it.liveId }, () => {}));
    await until(() => it.held.length === at + 1, 'the admission is asked');
    settle(it.held[at]);
    await until(() => start.over, 'the start is answered');
    return start;
  };
  assert.equal((await again(outOfMemory)).error.code, 'LAB_FAILED');
  limit = 1000;
  const large = (await again((admission) => admission.finish())).error;
  assert.deepEqual([large.code, large.reason, large.needed, large.limit], ['LAB_TOO_LARGE', 'memory', allowanceOf(OTHER, 1), 1000]);
  limit = 2 ** 40;
  assert.deepEqual([await it.state(it.liveId), it.made.length, it.made[0].terminateCalls], ['running', 1, 0]);
  assert.equal((await again((admission) => admission.finish())).value.preflop.state, 'starting');
  assert.equal(it.made.length, 2);
  // three seats: the table was there as the start came, and is not by the time it is read
  const tables = fresh('tables');
  const file = path.join(tables, 'allin3-v1.bin');
  fs.writeFileSync(file, '');
  fs.truncateSync(file, tableBytes(3));
  const three = await heldLab(t, { pushFoldTablesDir: tables });
  const start = pendingOf(three.service.preflopSolve({ seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 0, payouts: null, replace: three.liveId }, () => {}));
  await until(() => three.held.length === 2, 'the admission is asked');
  fs.unlinkSync(file);
  three.held[1].finish();
  await until(() => start.over, 'the start is answered');
  assert.deepEqual([start.error.code, start.error.table, await three.state(three.liveId)], ['PFLAB_TABLE_MISSING', 'triple', 'running']);
});

test('#614: a result of the same spec committed while its admission is reckoned is the answer, and the live solve it named is left running', async (t) => {
  const it = await heldLab(t);
  const start = it.service.preflopSolve({ ...OTHER, replace: it.liveId }, () => {});
  await until(() => it.held.length === 2, 'the admission is asked');
  assert.equal(writeCachedResult(hashOf(OTHER), resultBytes(OTHER), { dir: it.cache }), true);
  it.held[1].finish();
  const { preflop } = await start;
  assert.deepEqual([preflop.state, preflop.limitMs, await it.state(it.liveId), it.made.length], ['done', null, 'running', 1]);
});

test('#614: the live solve is over by the time the admission is: the start takes the place', async (t) => {
  for (const ends of [async (it) => { await it.service.preflopStop(it.liveId); }, async (it) => { it.made[0].lose(); }]) {
    const it = await heldLab(t);
    const start = it.service.preflopSolve({ ...OTHER, replace: it.liveId }, () => {});
    await until(() => it.held.length === 2, 'the admission is asked');
    await ends(it);
    it.held[1].finish();
    assert.equal((await start).preflop.state, 'starting');
    assert.equal(it.made.length, 2);
  }
});

test('#614: the lab is closed while an admission is reckoned: its thread is ended, the start is refused, nothing is made', async (t) => {
  const it = await heldLab(t);
  const start = pendingOf(it.service.preflopSolve({ ...OTHER, replace: it.liveId }, () => {}));
  await until(() => it.held.length === 2, 'the admission is asked');
  await it.service.dispose();
  await ticks();
  assert.deepEqual([start.error?.code, it.held[1].asked, it.made.length], ['LAB_NOT_FOUND', 1, 1]);
  // a thread that is not seen to end: the start is refused all the same and the closing says so; a later one, once it is gone, does not
  let thread = null;
  const stuck = lab(t, { makeAdmission: (question) => startAdmission(question, { terminateMs: 5, makeThread: () => { thread = Object.assign(new EventEmitter(), { unref() {}, terminate: () => new Promise(() => {}) }); return thread; } }) });
  const waiting = pendingOf(stuck.service.preflopSolve(HU, () => {}));
  await until(() => thread !== null, 'the admission is asked');
  const closing = pendingOf(stuck.service.dispose());
  await until(() => closing.over && waiting.over, 'both are over');
  assert.deepEqual([closing.error?.code, waiting.error?.code, stuck.made.length], ['LAB_FAILED', 'LAB_NOT_FOUND', 0]);
  assert.equal(await codeOf(stuck.service.dispose()), 'LAB_FAILED', 'it is there still');
  thread.emit('exit', 1);
  await stuck.service.dispose();
});

test('#614: an admission\'s thread that was not seen to end keeps the next preflop start from asking another (LAB_STUCK), until it has gone', async (t) => {
  const threads = [];
  const makeAdmission = (question) => startAdmission(question, { deadlineMs: 5, terminateMs: 5, makeThread: () => { threads.push(Object.assign(new EventEmitter(), { asked: 0, unref() {}, terminate() { threads[0].asked += 1; return new Promise(() => {}); } })); return threads.at(-1); } });
  const it = lab(t, { makeAdmission, solver: { preflopJob: stalled } });
  assert.equal(await codeOf(it.service.preflopSolve(HU, () => {})), 'LAB_FAILED', 'it took too long, and did not end');
  assert.equal(await codeOf(it.service.preflopSolve(HU, () => {})), 'LAB_STUCK');
  assert.deepEqual([threads.length, threads[0].asked, it.made.length], [1, 2, 0], 'it is asked to end again, and nothing is made beside it');
  threads[0].emit('exit', 1);
  const start = pendingOf(it.service.preflopSolve(HU, () => {}));
  await until(() => threads.length === 2, 'once it has gone, the next is asked');
  threads[1].emit('message', { threads: 1, allowance: 1000, factors: null });
  threads[1].emit('exit', 0);
  await until(() => start.over, 'the start is answered');
  assert.deepEqual([start.value?.preflop.state, it.made.length], ['starting', 1]);
});

test('#614: the lab closes while a start waits for the thread of an earlier one to be gone: once it is, no other is made', async (t) => {
  const threads = [];
  const makeAdmission = (question) => startAdmission(question, { deadlineMs: 5, terminateMs: 200, makeThread: () => { threads.push(Object.assign(new EventEmitter(), { asked: 0, unref() {}, terminate() { this.asked += 1; return new Promise(() => {}); } })); return threads.at(-1); } });
  const it = lab(t, { makeAdmission, solver: { preflopJob: stalled } });
  assert.equal(await codeOf(it.service.preflopSolve(HU, () => {})), 'LAB_FAILED');
  const start = pendingOf(it.service.preflopSolve(HU, () => {}));
  await until(() => threads[0].asked === 2, 'the start asks it to end again');
  const closing = pendingOf(it.service.dispose());
  await ticks();
  threads[0].emit('exit', 1);
  await until(() => start.over && closing.over, 'both are over');
  assert.deepEqual([start.error?.code, closing.error, threads.length, it.made.length], ['LAB_NOT_FOUND', undefined, 1, 0]);
});

test('#614: the lab closes while the live solve takes its time to end: an admission\'s thread that ends meanwhile without an answer has nothing reckoned by the closing service', async (t) => {
  let reckoned = 0;
  let thread = null;
  let first = true;
  const makeAdmission = (question) => {
    if (first) { first = false; return admissionHere(question); }
    return startAdmission(question, { reckon: () => { reckoned += 1; return { threads: 1, allowance: 1, factors: null }; }, makeThread: () => { thread = Object.assign(new EventEmitter(), { unref() {}, terminate: () => new Promise(() => {}) }); return thread; } });
  };
  const it = lab(t, { makeAdmission, solver: { preflopJob: stalled } });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  await until(async () => (await it.state(solveId)) === 'running', 'the live solve runs');
  let gone = null;
  it.made[0].terminate = () => new Promise((resolve) => { gone = () => { it.made[0].terminated = true; it.made[0].emit('exit', 1); resolve(1); }; });
  const start = pendingOf(it.service.preflopSolve({ ...OTHER, replace: solveId }, () => {}));
  await until(() => thread !== null, 'the admission is asked');
  const closing = pendingOf(it.service.dispose());
  await until(() => gone !== null, 'the live solve is asked to end');
  thread.emit('exit', 1);
  await ticks();
  gone();
  await until(() => start.over && closing.over, 'both are over');
  assert.deepEqual([reckoned, start.error?.code, closing.error, it.made.length], [0, 'LAB_NOT_FOUND', undefined, 1]);
});

test('#614: a game that starts while an admission is reckoned is heard of by the live solve, a preflop\'s and a flop\'s, before the admission is over', async (t) => {
  let game = false;
  const limits = { ...LAB_LIMITS, gameEveryMs: 5 };
  {
    const it = await heldLab(t, { playing: () => game, limits });
    const start = pendingOf(it.service.preflopSolve({ ...OTHER, replace: it.liveId }, () => {}));
    await until(() => it.held.length === 2, 'the admission is asked');
    assert.equal(threadsTold(it.made[0]), 0);
    const heard = it.made[0].hold((message) => message.event === 'heard');
    game = true;
    await until(() => threadsTold(it.made[0]) === 1, 'the preflop solve is told of the game');
    assert.deepEqual([it.made[0].posted.at(-1), start.over], [{ type: 'threads', active: 1 }, false]);
    // (told nothing more until it has said it heard: the timer's rule, while the admission is reckoned too)
    game = false;
    await sleep(40);
    assert.equal(threadsTold(it.made[0]), 1);
    heard();
    await until(() => threadsTold(it.made[0]) === 2, 'then it is told that the game is over');
    game = true;
    it.held[1].finish();
    await until(() => start.over, 'the start is answered');
    // (and the solve it makes begins on one thread, as the game is there)
    assert.equal(it.made[1].posted[0].active, 1);
  }
  game = false;
  const { held, makeAdmission } = heldAdmissions();
  const { it, flopId, child } = await runningFlop(t, { playing: () => game, limits, makeAdmission });
  const start = pendingOf(it.service.preflopSolve({ ...HU, replace: flopId }, () => {}));
  await until(() => held.length === 1, 'the admission is asked');
  const release = child.hold((message) => message.event === 'progress'); // (its own progress is not what tells of the game)
  await ticks();
  assert.equal(threadsTold(child), 0);
  game = true;
  await until(() => threadsTold(child) === 1, 'the flop solve is told of the game');
  assert.equal(start.over, false);
  outOfMemory(held[0]);
  await until(() => start.over, 'the start is answered');
  assert.equal(start.error?.code, 'LAB_FAILED');
  release();
  assert.equal((await it.service.status(flopId)).state, 'running');
});

test('#614: a start whose thread cannot be had (files of another version on the disk) is reckoned by the service itself, as before', async (t) => {
  const it = lab(t, { solver: { preflopJob: stalled }, makeAdmission: (question) => startAdmission(question, { makeThread: () => { const thread = Object.assign(new EventEmitter(), { unref() {}, terminate: async () => 1 });
    setImmediate(() => { thread.emit('error', Object.assign(new Error('Cannot find module'), { code: 'ERR_MODULE_NOT_FOUND' })); thread.emit('exit', 1); }); return thread; } }) });
  await it.service.preflopSolve(HU, () => {});
  assert.deepEqual([it.made[0].posted[0].workers, it.made[0].posted[0].maxBytes], [2, allowanceOf(HU, 2)]);
});

test('#614: a start that names a flop passes the gate once its admission is over: a run open by then is all that is said, admitted or not', async (t) => {
  for (const limit of [2 ** 40, 1000]) {
    const { held, makeAdmission } = heldAdmissions();
    let memory = 2 ** 40;
    const { it, flopId } = await runningFlop(t, { makeAdmission, memory: () => memory, limits: LAB_LIMITS });
    memory = limit;
    const heard = [];
    const send = Object.assign((payload) => { heard.push(payload); }, { refuse: (error) => { heard.push([error.code, fs.existsSync(path.join(it.store, '.training', 'drill.lock.d'))]); } });
    const start = pendingOf(it.service.preflopSolve({ ...HU, replace: flopId }, send));
    await until(() => held.length === 1, 'the admission is asked');
    it.gate.closed = true;
    held[0].finish();
    await until(() => start.over, 'the start is answered');
    assert.deepEqual([start.error?.code, it.made.length, it.made[0].terminateCalls, heard.filter(([code]) => code !== 'GRID_LOCKED')], ['GRID_LOCKED', 1, 0, []], String(limit));
    it.gate.closed = false;
    assert.equal((await it.service.status(flopId)).state, 'running');
    if (limit !== 1000) continue;
    // with no run open, that it is too large is said in that gate, while the drill lock is held
    const again = pendingOf(it.service.preflopSolve({ ...HU, replace: flopId }, send));
    await until(() => held.length === 2, 'the admission is asked');
    held[1].finish();
    await until(() => again.over, 'the start is answered');
    assert.deepEqual([again.error?.code, again.error?.needed, heard.at(-1)], ['LAB_TOO_LARGE', allowanceOf(HU, 1), ['LAB_TOO_LARGE', true]]);
  }
});

test('#614: a nine-seat admission in prize money on its own thread: the lab answers, over HTTP, all the while it is reckoned', async (t) => {
  const NINE_ICM = { seats: 9, stacksBb: Array(9).fill(100), anteBbPercent: 100, payouts: 'mtt-ft-9' };
  let limit = 2 ** 50;
  let looks = 0;
  const it = await served(t, { makeAdmission: undefined, pushFoldTablesDir: sparseTriple(), solver: { preflopJob: stalled }, threads: () => 5, memory: () => limit, limits: { ...LAB_LIMITS, gameEveryMs: 5 }, playing: () => { looks += 1; return false; } });
  const needed = allowanceOf(NINE_ICM, 1);
  const live = (await it.json('POST', 'preflop-solve', HU)).preflop.solveId;
  await until(async () => (await it.state(live)) === 'running', 'the live solve runs');
  limit = 1000;
  looks = 0;
  const startedAt = performance.now();
  const start = pendingOf(it.json('POST', 'preflop-solve', { ...NINE_ICM, replace: live }).then((answer) => ({ ...answer, looks, ms: performance.now() - startedAt })));
  const waits = [];
  while (!start.over) {
    const at = performance.now();
    const { status, preflop } = await it.json('GET', `preflop-solve?id=${live}`);
    assert.deepEqual([status, preflop.state], [200, 'running']);
    if (!start.over) waits.push(performance.now() - at);
    await sleep(5);
  }
  const { ms, code } = start.value;
  t.diagnostic(`nine-seat admission in prize money: ${Math.round(ms)} ms, ${waits.length} states asked and answered in it, the slowest in ${Math.round(Math.max(...waits))} ms; ${start.value.looks} looks for a game`);
  assert.deepEqual([start.value.status, code, start.value.needed, start.value.limit], [413, 'LAB_TOO_LARGE', needed, 1000]);
  // (on main none is answered before the start is, and no look is had but its own, between its steps)
  assert.ok(waits.length >= 5 && start.value.looks >= 5, `${waits.length} answers, ${start.value.looks} looks`);
  assert.ok(Math.max(...waits) < Math.max(1000, ms / 2), 'each in a second');
});
// ---------------------------------------------------------------- the factors an earlier solve decomposed (#614)
const FOUR = { seats: 4, stacksBb: [15, 15, 15, 15], anteBbPercent: 100, payouts: null };
/** A preflop job that runs until it is ended, and says the factors it is asked for (`says(asked)` its events, or those it made). */
const decomposing = (says = ({ key }) => [{ key, bytes: madeOf(key) }]) => (post) => {
  const job = stalled(post);
  return { handle(message) {
    job.handle(message);
    if (message.type === 'preflopStart' && message.factors?.bytes === null) for (const said of says(message.factors)) post({ event: 'factors', ...said, notices: 0 });
  } };
};
const CHIP_FACTORS = 8 * (3 * 169 * 169 * 16 + 2 * 169 * 16);
const madeOf = (key, length = CHIP_FACTORS) => new Uint8Array(length).fill(parseInt(key.slice(0, 2), 16));
const pins = new Map(); // (what stands for the pinned factors of a key here)
const factorsPin = (key) => { if (!pins.has(key)) pins.set(key, createHash('sha256').update(madeOf(key)).digest('hex')); return pins.get(key); };
/** A lab that solves four seats or more on stand-in tables (the three-seat one does not come with the repository). */
const factorsLab = (t, preflopJob, options = {}) => lab(t, { solver: { preflopJob }, preflopTableStatus: () => ({ pair: 'present', triple: 'present' }),
  loadPreflopTables: () => ({ pair: { bytes: Uint8Array.of(2), sha256: PINS.pair }, triple: { bytes: Uint8Array.of(3), sha256: PINS.triple } }), factorsPin, ...options });
const factorsFiles = (it) => cacheFiles(it.cache).filter((name) => String(name).includes('factors'));
async function startedOn(it, body, replace = undefined) {
  const at = it.made.length;
  const { solveId } = (await it.service.preflopSolve({ ...body, ...(replace ? { replace } : {}) }, () => {})).preflop;
  await until(() => it.made[at]?.posted.length > 0, 'the start is posted');
  await until(async () => (await it.state(solveId)) === 'running', 'the solve runs');
  return { solveId, message: it.made[at].posted[0], child: it.made[at] };
}

test('#614: the factors a solve decomposed are kept, and every later solve that wants the same ones is given them, whatever its stacks, ante and seats', async (t) => {
  const it = factorsLab(t, decomposing());
  const first = await startedOn(it, FOUR);
  assert.match(first.message.factors.key, /^[0-9a-f]{64}$/);
  assert.equal(first.message.factors.bytes, null);
  await until(() => factorsFiles(it).length === 1, 'they are kept');
  const second = await startedOn(it, { seats: 6, stacksBb: [100, 40, 40, 25, 60, 15], anteBbPercent: 10, payouts: null }, first.solveId);
  assert.deepEqual([second.message.factors.key, Buffer.compare(second.message.factors.bytes, madeOf(first.message.factors.key))], [first.message.factors.key, 0]);
  await ticks(8);
  assert.deepEqual(second.child.said.filter(({ event }) => event === 'factors'), []);
  // another service, on the same folder
  const other = factorsLab(t, decomposing(), { preflopCacheDir: it.cache });
  assert.equal(Buffer.compare((await startedOn(other, FOUR)).message.factors.bytes, madeOf(first.message.factors.key)), 0);
  // prize money wants others; two seats decompose nothing, and their start is the message it was
  const icm = await startedOn(it, { ...FOUR, payouts: 'sng-50-30-20' }, second.solveId);
  assert.notEqual(icm.message.factors.key, first.message.factors.key);
  assert.equal(icm.message.factors.bytes, null);
  const two = await startedOn(it, HU, icm.solveId);
  assert.deepEqual(Object.keys(two.message).sort(), ['active', 'deadlineMs', 'id', 'maxBytes', 'request', 'specHash', 'tables', 'type', 'workers']);
});

test('#614: factors kept in a broken file are not given to a solve: it is asked for its own, which take their place', async (t) => {
  const it = factorsLab(t, decomposing());
  const first = await startedOn(it, FOUR);
  await until(() => factorsFiles(it).length === 1, 'they are kept');
  const file = path.join(it.cache, factorsFiles(it)[0]);
  const whole = fs.readFileSync(file);
  const broken = Buffer.from(whole);
  broken[5000] ^= 1;
  fs.writeFileSync(file, broken);
  const second = await startedOn(it, { ...FOUR, stacksBb: [20, 20, 20, 20] }, first.solveId);
  assert.equal(second.message.factors.bytes, null);
  await until(() => fs.existsSync(file) && fs.readFileSync(file).equals(whole), 'they are kept again');
});

test('#614: what is said of the factors is kept only as it was asked: under that key, the pinned bytes, once, by the solve in the place', async (t) => {
  const says = {
    'another key': ({ key }) => [{ key: 'f'.repeat(64), bytes: madeOf(key) }],
    'another key, with its own pinned bytes': () => [{ key: 'f'.repeat(64), bytes: madeOf('f'.repeat(64)) }],
    'another length': ({ key }) => [{ key, bytes: madeOf(key, CHIP_FACTORS - 8) }],
    'one byte other': ({ key }) => { const bytes = madeOf(key); bytes[CHIP_FACTORS - 1] ^= 1; return [{ key, bytes }]; },
    'no bytes': ({ key }) => [{ key, bytes: 'factors' }],
    nothing: () => [], // a child of before
  };
  for (const [what, said] of Object.entries(says)) {
    const it = factorsLab(t, decomposing(said));
    const { solveId, child } = await startedOn(it, FOUR);
    await until(() => child.said.filter(({ event }) => event === 'factors').length === said({ key: 'a' }).length, 'it says what it says');
    assert.deepEqual([factorsFiles(it), await it.state(solveId)], [[], 'running'], what);
  }
  // said twice: the first is kept
  const twice = factorsLab(t, decomposing(({ key }) => [{ key, bytes: madeOf(key) }, { key, bytes: madeOf('00') }]));
  const { message, child } = await startedOn(twice, FOUR);
  await until(() => child.said.filter(({ event }) => event === 'factors').length === 2, 'both are said');
  const [name] = factorsFiles(twice);
  assert.equal(fs.readFileSync(path.join(twice.cache, name)).at(-1), parseInt(message.factors.key.slice(0, 2), 16));
  // said again, or by a child that was given them: not written, though they are the pinned ones
  const again = factorsLab(t, (post) => {
    const job = stalled(post);
    return { handle(message) {
      job.handle(message);
      if (message.type === 'preflopStart') for (let k = 0; k < 2; k += 1) post({ event: 'factors', key: message.factors.key, bytes: madeOf(message.factors.key), notices: 0 });
    } };
  });
  const asked = (await again.service.preflopSolve(FOUR, () => {})).preflop.solveId;
  let said = 0;
  const second = again.made[0].hold(({ event }) => event === 'factors' && (said += 1) === 2);
  await until(() => again.made[0].holding() === 1 && factorsFiles(again).length === 1, 'the first is kept, the second waits');
  const file = path.join(again.cache, factorsFiles(again)[0]);
  const taken = () => { const bytes = fs.readFileSync(file); fs.unlinkSync(file); return bytes; };
  const kept = taken();
  second();
  await ticks(8);
  assert.deepEqual(factorsFiles(again), []);
  fs.writeFileSync(file, kept);
  const given = (await again.service.preflopSolve({ ...FOUR, stacksBb: [20, 20, 20, 20], replace: asked }, () => {})).preflop.solveId;
  const both = again.made[1].hold(({ event }) => event === 'factors');
  await until(() => again.made[1].holding() === 2, 'it is about to say what it was given');
  assert.equal(Buffer.compare(again.made[1].posted[0].factors.bytes, madeOf(again.made[1].posted[0].factors.key)), 0);
  taken();
  both();
  await ticks(8);
  assert.deepEqual([factorsFiles(again), await again.state(given)], [[], 'running']);
  // by a solve that was stopped meanwhile: let be
  const stopped = factorsLab(t, decomposing());
  const { solveId } = (await stopped.service.preflopSolve(FOUR, () => {})).preflop;
  const release = stopped.made[0].hold((said) => said.event === 'factors');
  await until(() => stopped.made[0].holding() === 1, 'it is about to say them');
  await stopped.service.preflopStop(solveId);
  release({ late: true });
  await ticks(8);
  assert.deepEqual(factorsFiles(stopped), []);
});

test('#614: whole factors that are not the pinned ones are not given to a solve, and nothing is asked of a child for a key without a pin', async (t) => {
  const it = factorsLab(t, decomposing());
  const first = await startedOn(it, FOUR);
  await until(() => factorsFiles(it).length === 1, 'they are kept');
  // (as an earlier program, or this one with other rules under the same versions, might have left them)
  const other = factorsLab(t, decomposing(), { preflopCacheDir: it.cache, factorsPin: () => 'e'.repeat(64) });
  assert.equal((await startedOn(other, FOUR)).message.factors.bytes, null);
  await ticks(8);
  assert.deepEqual(factorsFiles(it), []);
  const none = factorsLab(t, decomposing(), { factorsPin: () => undefined });
  assert.equal(Object.hasOwn((await startedOn(none, FOUR)).message, 'factors'), false);
  assert.match(first.message.factors.key, /^[0-9a-f]{64}$/);
});

test('#614: a cache that cannot be written leaves the solve as it is, its factors asked for again by the next', async (t) => {
  const it = factorsLab(t, decomposing());
  fs.mkdirSync(path.join(it.cache, 'preflop'), { recursive: true });
  fs.writeFileSync(path.join(it.cache, 'preflop', 'factors'), 'in the way');
  const { solveId, child } = await startedOn(it, FOUR);
  await until(() => child.said.some(({ event }) => event === 'factors'), 'they are said');
  assert.deepEqual([factorsFiles(it), await it.state(solveId)], [[], 'running']);
  assert.equal((await startedOn(it, { ...FOUR, stacksBb: [20, 20, 20, 20] }, solveId)).message.factors.bytes, null);
});

test('B2b: an admission leaves alone a live solve with no game watch (a turn or river solve): its child is told nothing', async (t) => {
  // a game under way, the watch always due: were a river solve taken for a watched one, its child would be told to go on one thread
  const it = lab(t, { playing: () => true, limits: { ...LAB_LIMITS, gameEveryMs: 0 }, memory: () => 2 ** 50 });
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  await it.service.solve({ spotId: river, iterations: 1000 });
  await until(() => it.made[0]?.posted.length > 0, 'the river solve is started');
  // admitted, its tables read; the place is the river solve's, not named: refused
  assert.equal(await codeOf(it.service.preflopSolve(HU, () => {})), 'LAB_OCCUPIED');
  await ticks();
  assert.equal(it.made.length, 1);
  assert.deepEqual(it.made[0].types().filter((type) => type === 'threads'), []);
});

test('B2b: the threads there are are read once by an admission: a lookup that answers while it runs does not change the start it makes', async (t) => {
  // A cold service: the threads there are are the formula's until the lookup answers. It answers as the admission begins (when the
  // memory is read): the start carries the formula's count all the same, and its allowance is that count's.
  let answer = null;
  const counted = new Promise((resolve) => { answer = resolve; });
  const it = lab(t, { threads: () => counted, memory: () => { answer(solverThreads() + 1); return 2 ** 50; } });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  await until(() => it.made[0]?.posted.length > 0, 'the start is posted');
  const start = it.made[0].posted[0];
  assert.deepEqual([start.type, start.workers, start.maxBytes], ['preflopStart', solverThreads(), allowanceOf(HU, solverThreads())]);
  await it.service.preflopStop(solveId);
  // (the lookup answered: the next start takes its count)
  await it.over(solveId);
  await counted;
  const again = (await it.service.preflopSolve({ ...HU, stacksBb: [20, 20] }, () => {})).preflop;
  await until(() => it.made[1]?.posted.length > 0, 'the second start is posted');
  assert.equal(it.made[1].posted[0].workers, solverThreads() + 1);
  await it.service.preflopStop(again.solveId);
});

test('B2b: an admission leaves alone a river solve that started before the game: its child is told nothing', async (t) => {
  let game = false;
  const it = lab(t, { playing: () => game, limits: { ...LAB_LIMITS, gameEveryMs: 0 }, memory: () => 2 ** 50 });
  const river = (await it.service.spot(RIVER, () => {})).spotId;
  await it.service.solve({ spotId: river, iterations: 1000 });
  await until(() => it.made[0]?.posted.length > 0, 'the river solve is started');
  const [child] = it.made;
  // (on more than one thread: told of a game, it would be told to go on one)
  assert.ok(child.posted[0].workers > 1);
  // (its progress is held: that is the river solve's own way to hear of a game; this is the admission's)
  child.hold((message) => message.event === 'progress');
  await ticks();
  const before = threadsTold(child);
  game = true;
  assert.equal(await codeOf(it.service.preflopSolve(HU, () => {})), 'LAB_OCCUPIED');
  await ticks();
  assert.deepEqual([it.made.length, threadsTold(child)], [1, before]);
});

async function runningFlop(t, options) {
  const it = lab(t, { limits: { ...LAB_LIMITS, gameEveryMs: 0 }, ...options });
  const spot = (await it.service.spot(FLOP, () => {})).spotId;
  const flop = (await it.service.editSpot({ spotId: spot, ranges: QUICK }, () => {})).spotId;
  const flopId = (await it.service.solve({ spotId: flop, iterations: 1000 })).solveId;
  await until(async () => (await it.service.status(flopId)).state === 'running', 'the flop runs');
  return { it, flopId, child: it.made[0] };
}
test('B2b: an admission leaves alone a flop solve that failed and was let go of, still the one in the place', async (t) => {
  let game = false;
  const { it, flopId, child } = await runningFlop(t, { playing: () => game, memory: () => 2 ** 50 });
  assert.ok(child.posted[0].workers > 1);
  child.hold((message) => message.event === 'progress');
  // it fails: asked nothing, it is let go of at once (its child ended, its game timer cleared), and stays the one in the place
  child.emit('message', { event: 'failed', code: 'LAB_FAILED', status: { phase: 'iterating', iteration: 1, maxIterations: 1000, elapsedMs: 1 } });
  await until(() => child.terminated, 'the failed flop\'s child is ended');
  assert.equal((await it.service.status(flopId)).state, 'failed');
  const before = threadsTold(child);
  game = true;
  await codeOf(it.service.preflopSolve(HU, () => {}));
  await ticks();
  assert.equal(threadsTold(child), before);
});

// (implementation review r4) A start that waited for its turn while a result of its spec was committed (by this service's solve, or,
// as here, by another store's service: the cache is the user's, store or not) is answered with that result: the same as it would have
// been had it come a moment later, and nothing is solved again.
test('B2b: a start that waited for its turn while a result of its spec was committed is answered with it, not solved again', async (t) => {
  const it = lab(t, { pushFoldTablesDir: fresh('none') });
  let open = null;
  const held = new Promise((resolve) => { open = resolve; });
  it.gate.before = () => held;
  // first in line: a start that names a flop, held at the gate as its turn comes (it is refused then: no three-seat table here)
  const first = codeOf(it.service.preflopSolve({ seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 0, payouts: null, replace: 'flop-x' }, it.send));
  await ticks();
  // then the heads-up start: no result yet as it comes, so it waits in line
  const second = it.service.preflopSolve(HU, () => {});
  await ticks();
  // meanwhile, the result is committed (as another service would)
  assert.equal(writeCachedResult(hashOf(HU), resultBytes(HU), { dir: it.cache }), true);
  open();
  assert.notEqual(await first, null);
  const { preflop } = await second;
  assert.deepEqual([preflop.state, preflop.limitMs, it.made.length], ['done', null, 0]);
  // (the same as a start that comes now)
  assert.equal((await it.service.preflopSolve(HU, () => {})).preflop.state, 'done');
});

test('B2b: a start that cleared the place while a result of its spec was committed is answered with it as a start that took the place, not solved again', async (t) => {
  const it = lab(t, { solver: { preflopJob: stalled }, limits: { ...LAB_LIMITS, terminateMs: 60_000 } });
  const old = (await it.service.preflopSolve({ ...HU, stacksBb: [20, 20] }, () => {})).preflop.solveId;
  await until(async () => (await it.state(old)) === 'running', 'the solve in the place runs');
  // its child takes its time to be gone once it is asked to
  const [child] = it.made;
  let gone = null;
  const going = new Promise((resolve) => { gone = resolve; });
  child.terminate = async () => { child.terminateCalls += 1; await going; child.terminated = true; return 1; };
  const start = it.service.preflopSolve({ ...HU, replace: old }, () => {});
  await until(() => child.terminateCalls === 1, 'the child in the place is asked to end');
  // meanwhile, the result of the start's spec is committed (as the service of another store, on the same cache, would)
  assert.equal(writeCachedResult(hashOf(HU), resultBytes(HU), { dir: it.cache }), true);
  gone();
  const { preflop } = await start;
  // No child for it: its answer is the result, as a start that took the place and was over at once (its deadline said, as any start
  // that took the place says it), so that the page lets go of what the place held, as for a start.
  assert.deepEqual([preflop.state, preflop.limitMs, it.made.length], ['done', LAB_LIMITS.preflop.deadlineMs.headsUp, 1]);
  assert.equal(await codeOf(it.service.preflopStatus(old, () => {})), 'LAB_NOT_FOUND');
  assert.equal((await it.service.preflopStatus(preflop.solveId, () => {})).summary.seats, 2);
});

// (the closed check of PR-B2b) The same for a start that names a flop solve: its turn asks the gate again once the flop's child is
// gone (the fifth pass), and looks for a committed result after that pass. A result committed while that pass is held is found: the
// answer is it, as a start that took the place, and no preflop child is made. If the run opens at that pass, nothing is made either.
test('B2b: a start that names a flop finds a result committed while the gate after the flop is gone is held, and makes no child; a run open there, nothing', async (t) => {
  for (const open of [false, true]) {
    const it = await withFlop(t);
    it.gate.passed = 0;
    if (open) it.gate.closeAfter = 5;
    it.gate.before = async (pass) => { if (pass === 5) assert.equal(writeCachedResult(hashOf(HU), resultBytes(HU), { dir: it.cache }), true); };
    const answer = await it.json('POST', 'preflop-solve', { ...HU, replace: it.flopId });
    it.gate.before = null;
    assert.deepEqual([it.made.length, it.made[0].terminateCalls > 0], [1, true], `the flop's child alone, ended (run open: ${open})`);
    if (open) {
      assert.deepEqual(answer, LOCKED_ANSWER);
      continue;
    }
    assert.deepEqual([answer.status, answer.preflop.state, answer.preflop.limitMs, it.gate.passed], [200, 'done', LAB_LIMITS.preflop.deadlineMs.headsUp, 6]);
    assert.equal((await it.service.preflopStatus(answer.preflop.solveId, () => {})).summary.seats, 2);
  }
});

// ---------------------------------------------------------------- what is told of a solve, and what is held (mutations that lived)
test('a table that is not of its size by the time it is read is read no further than its size, and refused as not the committed one', async (t) => {
  const THREE = { seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 0, payouts: null };
  const tables = fresh('tables');
  const file = path.join(tables, 'allin3-v1.bin');
  // (its size looked at before it grew: the status says it is there)
  const grown = (options) => ({ ...pushFoldTablesStatus(options), triple: 'present' });
  const it = lab(t, { pushFoldTablesDir: tables, preflopTableStatus: grown });
  // Larger than any file this process reads whole (2 GiB; a sparse file, nothing of it is written): read whole, it could not be
  // read at all (said as missing); read up to its table's size, it is a file of another size.
  fs.writeFileSync(file, '');
  fs.truncateSync(file, 2 ** 31 + 7);
  const large = await errorOf(it.service.preflopSolve(THREE, () => {}));
  assert.deepEqual([large.code, large.table], ['PFLAB_TABLE_MISMATCH', 'triple']);
  // one byte short of it, and none at all
  fs.truncateSync(file, tableBytes(3) - 1);
  assert.equal((await errorOf(it.service.preflopSolve(THREE, () => {}))).code, 'PFLAB_TABLE_MISMATCH');
  fs.truncateSync(file, 0);
  assert.equal((await errorOf(it.service.preflopSolve(THREE, () => {}))).code, 'PFLAB_TABLE_MISMATCH');
  assert.equal(it.made.length, 0);
});

test('the committed three-seat table with a byte more or a byte less is not it: the read looks one byte past the table, and wants all of it; a start on the table itself carries the deadline of three seats or more, twice that in prize money', { skip: process.env.PF_ALLIN3_FILE ? false : 'set PF_ALLIN3_FILE to the built three-way table to run this check' }, async (t) => {
  const THREE = { seats: 3, stacksBb: [15, 15, 15], anteBbPercent: 0, payouts: null };
  const tables = fresh('tables');
  const file = path.join(tables, 'allin3-v1.bin');
  fs.copyFileSync(process.env.PF_ALLIN3_FILE, file);
  fs.appendFileSync(file, Buffer.from([0]));
  const it = lab(t, { pushFoldTablesDir: tables, preflopTableStatus: (options) => ({ ...pushFoldTablesStatus(options), triple: 'present' }) });
  const longer = await errorOf(it.service.preflopSolve(THREE, () => {}));
  assert.deepEqual([longer.code, longer.table], ['PFLAB_TABLE_MISMATCH', 'triple']);
  // a byte less: its last record (one no deal can reach) is all zero bytes, so a read that filled the rest with zeros would be
  // the committed table byte for byte; it is a file of another size all the same
  fs.copyFileSync(process.env.PF_ALLIN3_FILE, file);
  fs.truncateSync(file, tableBytes(3) - 1);
  const shorter = await errorOf(it.service.preflopSolve(THREE, () => {}));
  assert.deepEqual([shorter.code, shorter.table], ['PFLAB_TABLE_MISMATCH', 'triple']);
  assert.equal(it.made.length, 0);
  // the table itself: read and solved on, with the deadline of three seats or more (said to the page, and to the child)
  fs.copyFileSync(process.env.PF_ALLIN3_FILE, file);
  const started = await it.service.preflopSolve(THREE, () => {});
  assert.equal(started.preflop.state, 'starting');
  assert.equal(it.made.length, 1);
  assert.deepEqual([started.preflop.limitMs, it.made[0].posted[0].deadlineMs], [LAB_LIMITS.preflop.deadlineMs.more, LAB_LIMITS.preflop.deadlineMs.more]);
  assert.notEqual(LAB_LIMITS.preflop.deadlineMs.more, LAB_LIMITS.preflop.deadlineMs.headsUp);
  // (#498 PR-B2b) in prize money, twice that, in its place
  const icm = await it.service.preflopSolve({ ...THREE, payouts: 'sng-50-30-20', replace: started.preflop.solveId }, () => {});
  assert.equal(icm.preflop.state, 'starting');
  assert.deepEqual([icm.preflop.limitMs, it.made[1].posted[0].deadlineMs], [2 * LAB_LIMITS.preflop.deadlineMs.more, 2 * LAB_LIMITS.preflop.deadlineMs.more]);
  assert.deepEqual(it.made[1].posted[0].request.utility, labUtilityOf([5000, 3000, 2000]));
});

test('what a child says of its solve is told field by field: a phase it does not know, or a count that is not a whole number, is not', async (t) => {
  let say;
  const it = lab(t, { solver: { preflopJob: (post) => { say = post; return { handle(message) {
    if (message.type === 'preflopStart') post({ id: message.id, ok: true, result: { status: { phase: 'thinking', iteration: 2.5, maxIterations: -1, elapsedMs: -3, gains: [0.1] } }, notices: 0 });
    else if (message.type !== 'threads') post({ id: message.id, ok: false, code: 'LAB_NOT_READY', notices: 0 });
  } }; } } });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  const told = async () => (await it.service.preflopStatus(solveId, () => {})).preflop;
  await until(async () => (await told()).state === 'running', 'it runs');
  const fields = (meta) => [meta.phase, meta.iteration, meta.maxIterations, meta.elapsedMs];
  assert.deepEqual(fields(await told()), [null, 0, null, null]);
  assert.deepEqual(Object.keys(await told()).sort(), META, 'nothing else it says is told');
  say({ event: 'progress', status: { phase: 'iterating', iteration: 40, maxIterations: 3000, elapsedMs: 12.5 } });
  await until(async () => (await told()).iteration === 40, 'its progress');
  assert.deepEqual(fields(await told()), ['iterating', 40, 3000, 12.5]);
  say({ event: 'progress', status: { phase: 'done', iteration: -1, maxIterations: '3000', elapsedMs: Infinity } });
  await until(async () => (await told()).phase === null, 'the next progress');
  assert.deepEqual(fields(await told()), [null, 0, null, null]);
  say({ event: 'progress', status: { phase: 'encoding', iteration: Number.MAX_SAFE_INTEGER + 2, maxIterations: 3000, elapsedMs: 0 } });
  await until(async () => (await told()).phase === 'encoding', 'the last progress');
  assert.deepEqual(fields(await told()), ['encoding', 0, 3000, 0]);
});

test('a result read is held as the most recent: one read from what is held stays when another comes, and one read back from the cache is held', async (t) => {
  const it = lab(t);
  const solved = async (body) => { const { solveId } = (await it.service.preflopSolve(body, () => {})).preflop; await it.over(solveId); return solveId; };
  const wipe = () => { for (const name of fs.readdirSync(it.cache, { recursive: true })) { const file = path.join(it.cache, String(name)); if (fs.statSync(file).isFile()) fs.rmSync(file); } };
  const summaryOf = async (solveId) => { try { return (await it.service.preflopStatus(solveId, () => {})).summary.specHash; } catch (error) { return error.reason ?? error.code; } };
  const [a, b] = [await solved(HU), await solved({ ...HU, stacksBb: [16, 16] })];
  // two are held (a, then b): reading a makes it the most recent, so the third pushes b out
  assert.equal(await summaryOf(a), hashOf(HU));
  const c = await solved({ ...HU, anteBbPercent: 50 });
  wipe();
  assert.deepEqual([await summaryOf(a), await summaryOf(b), await summaryOf(c)], [hashOf(HU), 'gone', hashOf({ ...HU, anteBbPercent: 50 })]);
  // one held, the other in the cache only: reading it back from the cache holds it
  const it2 = lab(t, { limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 1 } } });
  const first = (await it2.service.preflopSolve(HU, () => {})).preflop.solveId;
  await it2.over(first);
  const second = (await it2.service.preflopSolve({ ...HU, stacksBb: [16, 16] }, () => {})).preflop.solveId;
  await it2.over(second);
  assert.equal((await it2.service.preflopStatus(first, () => {})).summary.specHash, hashOf(HU), 'read back from the cache');
  for (const name of fs.readdirSync(it2.cache, { recursive: true })) { const file = path.join(it2.cache, String(name)); if (fs.statSync(file).isFile()) fs.rmSync(file); }
  assert.equal((await it2.service.preflopStatus(first, () => {})).summary.specHash, hashOf(HU), 'and held');
});

test('a hit is told as the solve it was: its iterations, with no time and no deadline', async (t) => {
  const it = lab(t);
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  await it.over(solveId);
  const { summary } = await it.service.preflopStatus(solveId, () => {});
  const hit = (await it.service.preflopSolve(HU, () => {})).preflop;
  assert.notEqual(hit.solveId, solveId);
  assert.ok(summary.iterations > 0);
  assert.deepEqual([hit.state, hit.iteration, hit.maxIterations, hit.elapsedMs, hit.limitMs, hit.phase, hit.code], ['done', summary.iterations, 3000, null, null, null, null]);
  assert.deepEqual((await it.service.preflopStatus(hit.solveId, () => {})).preflop, hit);
});

test('a start that names no flop hears of a flop solve in the place at once, while a request about the flop holds the turn: nothing is read or made', async (t) => {
  const it = await withFlop(t);
  await until(async () => (await it.service.status(it.flopId)).state === 'done', 'the flop is solved', 60_000);
  // What the flop's child says is held: a request to go on holds the turn.
  const open = it.made[0].hold(() => true);
  const going = codeOf(it.service.solve({ spotId: it.flop, iterations: 1100 }));
  await ticks(8);
  const solvers = it.made.length;
  const answer = await Promise.race([it.json('POST', 'preflop-solve', HU), sleep(1000).then(() => 'still waiting')]);
  assert.notEqual(answer, 'still waiting', 'not behind the turn');
  assert.deepEqual([answer.status, answer.code, answer.solve?.solveId], [409, 'LAB_OCCUPIED', it.flopId]);
  assert.equal(it.made.length, solvers, 'no child was made');
  open();
  await going;
});

test('a result the child refuses to give, once it said it was done, fails the solve at once (LAB_FAILED): nothing waits for the deadline', async (t) => {
  const it = lab(t, { solver: { preflopJob: (post) => ({ handle(message) {
    if (message.type === 'preflopStart') {
      post({ id: message.id, ok: true, result: { status: { phase: 'iterating', iteration: 0, maxIterations: 3000, elapsedMs: 1 } }, notices: 0 });
      post({ event: 'done', status: { phase: 'encoding', iteration: 150, maxIterations: 3000, elapsedMs: 9 } });
    } else if (message.type !== 'threads') post({ id: message.id, ok: false, code: 'LAB_NOT_READY', notices: 0 });
  } }) } });
  const { solveId } = (await it.service.preflopSolve(HU, () => {})).preflop;
  await until(async () => (await it.service.preflopStatus(solveId, () => {})).preflop.state === 'failed', 'it failed', 5000);
  const told = (await it.service.preflopStatus(solveId, () => {})).preflop;
  assert.deepEqual([told.code, told.iteration], ['LAB_FAILED', 150]);
  assert.deepEqual(cacheFiles(it.cache), []);
});

test('a preflop start whose stacks are not one per seat is refused as a shape (USAGE), before the request is read', async (t) => {
  const it = await served(t);
  for (const body of [{ ...HU, seats: 3 }, { ...HU, stacksBb: [15] }, { ...HU, stacksBb: [15, 15, 15] }]) {
    assert.deepEqual(await it.json('POST', 'preflop-solve', body), { status: 400, ok: false, code: 'USAGE' }, JSON.stringify(body));
  }
  assert.equal(it.made.length, 0);
});

// ---- what each decision loses by itself (#626) --------------------------------------------------------------------
/** A child whose answer with the result is changed by `change(result)` on its way: the product's job otherwise. */
const answering = (change) => (post) => createPreflopJob({ createWorker: fakeWorkerFactory(), post(message, sent) {
  if (message.result?.bytes !== undefined) { const result = { ...message.result }; change(result); post({ ...message, result }, sent); } else post(message, sent);
} });
/** Solves HU there and gives its id with the answers of every node (and the summary), as the service says them. */
async function nodesOf(it, solveId) {
  const { summary } = await it.service.preflopStatus(solveId, () => {});
  const nodes = [];
  for (let node = 0; ; node += 1) {
    try { nodes.push((await it.service.preflopNode({ id: solveId, node }, () => {})).node); } catch (error) { assert.equal(error.code, 'LAB_SPEC_INVALID'); break; }
  }
  return { summary, nodes };
}
const solvedOn = async (it, body = HU) => { const { solveId } = (await it.service.preflopSolve(body, () => {})).preflop; await it.over(solveId); assert.equal(await it.state(solveId), 'done'); return solveId; };
const without = ({ summary, nodes }) => ({ summary, nodes: nodes.map(({ reach: _r, loss: _l, ...rest }) => rest) });
const silent = ({ nodes }) => nodes.every((node) => !('reach' in node) && !('loss' in node));

test('#626: each node of a finished solve says what its decision loses and how likely it is come to; held, kept beside the result and read back by another service; in prize money too', async (t) => {
  for (const body of [HU, HU_ICM]) {
    const it = lab(t);
    const solveId = await solvedOn(it, body);
    const first = await nodesOf(it, solveId);
    assert.ok(first.nodes.length > 3);
    // the numbers are the solver's own, divided by the reach
    const request = preflopLabRequest(body);
    const { spec, tables } = labSpecOf(request, { pins: PINS });
    const solver = createPreflopSolver(spec, tables, jointModel(2, { pair: pairSource(openAllin2(fs.readFileSync(new URL('../training/data/allin2-v1.bin', import.meta.url)), PINS.pair)) }, { pair: PINS.pair }, { icm: request.prizes !== undefined }));
    while (!solver.step(25).done);
    const sums = solver.nodeLosses();
    assert.equal(first.nodes.length, sums.length);
    first.nodes.forEach((node, k) => { assert.ok(node.reach > 0 && node.reach <= 1 + 1e-12); assert.equal(node.loss, sums[k] / node.reach); });
    assert.deepEqual([cacheFiles(it.cache).length, lossFiles(it.cache).length], [1, 1]);
    // what is held is the service's own, not the message's: that may be one with the result's bytes, and would be held with them
    const message = it.made[0].said.find(({ result }) => result?.nodeLosses !== undefined);
    message.result.nodeLosses.fill(9);
    assert.deepEqual(await nodesOf(it, solveId), first);
    // another service, from the disk alone: the same answers
    const other = lab(t, { preflopCacheDir: it.cache });
    assert.deepEqual(await nodesOf(other, await solvedOn(other, body)), first);
    assert.equal(other.made.length, 0);
    // and one that holds none: read anew each time
    const bare = lab(t, { preflopCacheDir: it.cache, limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 0 } } });
    const again = await solvedOn(bare, body);
    assert.deepEqual(await nodesOf(bare, again), first);
    fs.rmSync(path.join(it.cache, lossFiles(it.cache)[0]));
    assert.deepEqual(await nodesOf(bare, again), without(first));
  }
});

test('#626: a child that says no losses, or something else in their place, has its solve committed all the same: kept, its summary and nodes whole, and nothing said of a loss', async (t) => {
  const whole = without(await (async () => { const it = lab(t); return nodesOf(it, await solvedOn(it)); })());
  for (const [name, change] of Object.entries({
    'none (a child of before)': (result) => { delete result.nodeLosses; },
    'one short': (result) => { result.nodeLosses = result.nodeLosses.slice(1); },
    'one long': (result) => { result.nodeLosses = Float64Array.of(...result.nodeLosses, 0); },
    'not a number': (result) => { result.nodeLosses = result.nodeLosses.slice(); result.nodeLosses[3] = NaN; },
    'below 0': (result) => { result.nodeLosses = result.nodeLosses.slice(); result.nodeLosses[3] = -1; },
    'of another kind': (result) => { result.nodeLosses = 'losses'; },
  })) {
    const it = lab(t, { solver: { preflopJob: answering(change) } });
    const said = await nodesOf(it, await solvedOn(it));
    assert.ok(silent(said), name);
    assert.deepEqual(said, whole, name);
    assert.deepEqual([cacheFiles(it.cache).length, lossFiles(it.cache).length], [1, 0], name);
  }
});

test('#626: losses that cannot be written, cannot be read or are broken on the disk take nothing else with them', async (t) => {
  // cannot be written: a file where their folder would be. They are said from what is held; the next service has the result alone.
  const cache = fresh('cache');
  fs.mkdirSync(path.join(cache, 'preflop'), { recursive: true });
  fs.writeFileSync(path.join(cache, 'preflop', 'node-loss'), 'in the way');
  const it = lab(t, { preflopCacheDir: cache });
  const held = await nodesOf(it, await solvedOn(it));
  assert.ok(held.nodes.every((node) => Number.isFinite(node.loss)));
  assert.deepEqual([cacheFiles(cache).length, lossFiles(cache).length], [1, 0]);
  const again = async (dir) => { const next = lab(t, { preflopCacheDir: dir }); const said = await nodesOf(next, await solvedOn(next)); assert.equal(next.made.length, 0, 'read, not solved again'); return said; };
  // (a result kept before there were losses is this too: its file is there, theirs is not)
  const alone = await again(cache);
  assert.ok(silent(alone));
  assert.deepEqual(alone, without(held));
  // the result cannot be written and they could be: there is no file of losses without its result
  const barred = fresh('cache');
  fs.mkdirSync(path.join(barred, 'preflop'), { recursive: true });
  fs.writeFileSync(path.join(barred, 'preflop', 'v1'), 'in the way');
  const other = lab(t, { preflopCacheDir: barred });
  assert.deepEqual(await nodesOf(other, await solvedOn(other)), held);
  assert.deepEqual([cacheFiles(barred), lossFiles(barred)], [[], []]);
  // a copy of them that cannot be had, as the result is committed: the solve is done all the same
  let refusals = 0;
  const { slice } = Object.getPrototypeOf(Float64Array.prototype);
  Float64Array.prototype.slice = function sliceOf(...given) {
    if (/\bcommit\b/.test(new Error('where').stack)) { refusals += 1; throw new RangeError('Array buffer allocation failed'); }
    return slice.apply(this, given);
  };
  try {
    const short = lab(t);
    assert.deepEqual(await nodesOf(short, await solvedOn(short)), without(held));
    assert.deepEqual([refusals, cacheFiles(short.cache).length, lossFiles(short.cache).length], [1, 1, 0]);
  } finally { delete Float64Array.prototype.slice; }
  // on a folder that has both: broken, cut short, not to be read (a folder in its place), then gone
  const kept = lab(t);
  await solvedOn(kept);
  const [file] = lossFiles(kept.cache).map((name) => path.join(kept.cache, name));
  const bytes = fs.readFileSync(file);
  assert.deepEqual(await again(kept.cache), held, 'the control: both read');
  const turned = Buffer.from(bytes);
  turned[turned.length - 1] ^= 1;
  for (const [name, spoil] of Object.entries({
    broken: () => fs.writeFileSync(file, turned), 'cut short': () => fs.writeFileSync(file, bytes.subarray(0, bytes.length - 8)), 'not to be read': () => { fs.rmSync(file, { force: true }); fs.mkdirSync(file); }, gone: () => fs.rmSync(file, { recursive: true, force: true }),
  })) {
    spoil();
    assert.deepEqual(await again(kept.cache), without(held), name);
  }
});

test('#626: losses are of the result whose bytes they were kept with: a result let go of has them again when it is read back, and another one under the same spec has none', async (t) => {
  const it = lab(t, { limits: { ...LAB_LIMITS, preflop: { ...LAB_LIMITS.preflop, kept: 1 } } });
  const first = await solvedOn(it);
  const before = await nodesOf(it, first);
  const second = await solvedOn(it, { ...HU, stacksBb: [16, 16] }); // (the first is no longer held)
  const others = await nodesOf(it, second);
  assert.notDeepEqual(others.nodes.map(({ loss }) => loss), before.nodes.map(({ loss }) => loss));
  assert.deepEqual(await nodesOf(it, first), before, 'read back with its own');
  // the same spec, other bytes (as a version that solved it otherwise would leave them): its file takes the place while the other is held
  await nodesOf(it, second);
  assert.equal(writeCachedResult(hashOf(HU), resultBytes(HU, (result) => { result.iterations += 1; }), { dir: it.cache }), true);
  const changed = await nodesOf(it, first);
  assert.equal(changed.summary.iterations, before.summary.iterations + 1, 'the other result');
  assert.ok(silent(changed), 'with no losses of the one before');
});
