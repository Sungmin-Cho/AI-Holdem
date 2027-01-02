// The preflop job of the lab's solver child (#498 PR-B1, DESIGN §11.6), driven without a process: the runner it calls is
// a stand-in the test steps by hand, on a clock of its own, except in the last test, which solves heads-up for real in
// this thread. What it says unasked carries the phase, the iteration and the time only; a solve past its deadline, or
// one that failed, gives no value.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

import { createPreflopJob, PREFLOP_JOB_LIMITS } from '../tools/lab-solver-preflop-job.js';
import {
  labDescriptor, labSpecOf, labUtilityOf, preflopLabRequest,
} from '../training/preflop-solver/request.js';
import { FACTORS_PINS } from '../training/preflop-solver/factors.js';
import { tableModelIdentity } from '../training/preflop-solver/model.js';
import { decodeResult, encodeResult } from '../training/preflop-solver/result.js';
import { createPreflopSolver } from '../training/preflop-solver/solver.js';
import { jointModel } from '../training/preflop-solver/model.js';
import { pairSource } from '../training/pushfold/pf-source.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { fakeWorkerFactory } from './helpers/preflop-workers.mjs';

const data = (name) => new URL(`../training/data/${name}`, import.meta.url);
const pin = (name) => fs.readFileSync(data(name), 'utf8').split(/\s+/)[0];
const PINS = { pair: pin('allin2-v1.sha256'), triple: pin('allin3-v1.sha256') };
const PAIR = fs.readFileSync(data('allin2-v1.bin'));
const REQUEST = preflopLabRequest({ seats: 2, stacksBb: [15, 15] });
const LAB = labSpecOf(REQUEST, { pins: PINS });
// A real result to encode (a short solve of another spec: the job checks the hash of the solve it prepared, not this).
const RESULT = (() => {
  const model = jointModel(2, { pair: pairSource(openAllin2(PAIR, PINS.pair)) }, { pair: PINS.pair });
  const solver = createPreflopSolver({ ...LAB.spec, maxIterations: 25 }, LAB.tables, model);
  solver.step(25);
  return solver.result();
})();
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const STATUS_KEYS = ['elapsedMs', 'iteration', 'maxIterations', 'phase'];

/**
 * The job over a stand-in runner. `steps` how many steps the solve takes (25 iterations each); each waits for the test's
 * `release()`. `onPrepare`, `onStep(n)` and `onResult` run on the clock (`clock.ms`) or throw. `hash` the prepared solve's.
 */
function harness({ steps = 3, hash = LAB.hash, onPrepare = () => {}, onStep = () => {}, onResult = () => {}, startError = null, threads = 2, made = null, factorsPins = undefined, nodeLosses = undefined } = {}) {
  const clock = { ms: 1000 };
  const said = [];
  const calls = [];
  const solver = {
    // (`threads` the workers the runner made; `active` how many compute at once, as the runner says it: its last count, at most its workers)
    hash, threads, set: [], closed: 0, iteration: 0, waiting: null,
    get active() { return Math.min(solver.set.at(-1) ?? threads, threads); },
    step(k) {
      assert.equal(k, PREFLOP_JOB_LIMITS.stepIterations);
      return new Promise((resolve, reject) => {
        solver.waiting = () => {
          solver.waiting = null;
          try {
            solver.iteration += k;
            onStep(solver.iteration / k);
            resolve({ iterations: solver.iteration, done: solver.iteration >= steps * k, converged: solver.iteration >= steps * k });
          } catch (error) { reject(error); }
        };
      });
    },
    async result() { onResult(); return RESULT; },
    setActive(count) { solver.set.push(count); },
    async close() { solver.closed += 1; },
    // (what the solve decomposed, as the runner says it to whoever asked)
    factors: () => made,
    ...(nodeLosses === undefined ? {} : { nodeLosses }),
  };
  let prepared = null;
  const start = (options) => {
    calls.push(options);
    return new Promise((resolve, reject) => {
      prepared = () => {
        prepared = null;
        try {
          if (startError) throw startError;
          onPrepare();
          resolve(solver);
        } catch (error) { reject(error); }
      };
    });
  };
  // (`sent` is called as soon as a message is taken: as the outbox does once it was written)
  const job = createPreflopJob({ post: (message, sent) => { said.push(structuredClone(message)); sent?.(); }, now: () => clock.ms, start, rss: () => 4242, ...(factorsPins === undefined ? {} : { factorsPins }) });
  const begin = (over = {}, receivedAt = undefined) => job.handle({
    id: 1, type: 'preflopStart', request: { ...REQUEST, gainTarget: 0.009 }, specHash: LAB.hash,
    tables: { pair: { bytes: PAIR, sha256: PINS.pair } }, deadlineMs: 60_000, workers: 2, active: 2, maxBytes: 123_456, ...over,
  }, receivedAt);
  const until = async (seen) => {
    for (let k = 0; k < 400 && !said.some(seen); k += 1) await sleep(1);
    const found = said.find(seen);
    assert.ok(found, `it says it (${JSON.stringify(said).slice(0, 400)})`);
    return found;
  };
  const prepare = async () => { for (let k = 0; k < 400 && !prepared; k += 1) await sleep(1); assert.ok(prepared, 'the runner was called'); prepared(); };
  const release = async () => { for (let k = 0; k < 400 && !solver.waiting; k += 1) await sleep(1); assert.ok(solver.waiting, 'a step was asked for'); solver.waiting(); };
  const ended = () => said.some((message) => message.event === 'done' || message.event === 'failed');
  /** Lets every step go until the solve says it ended. */
  const runOut = async () => {
    for (let k = 0; k < 4000 && !ended(); k += 1) { if (solver.waiting) solver.waiting(); else await sleep(1); }
    return until((message) => message.event === 'done' || message.event === 'failed');
  };
  return { job, said, calls, solver, clock, begin, until, prepare, release, runOut, ask: (id, type, extra = {}) => job.handle({ id, type, ...extra }) };
}
const answerTo = (said, id) => said.find((message) => message.id === id);

test('#498 the diagnostic says the workers the runner made and how many computed at the end, not what the solve was let have', async () => {
  // A small tree: the runner made 5 workers of the 8 it was let have; a game was found during the solve (1 at once), and a notice
  // heard once the solve was over changes nothing of what it says.
  const h = harness({ steps: 2, threads: 5 });
  h.begin({ workers: 8, active: 8 });
  await h.prepare();
  await h.release();
  h.job.handle({ type: 'threads', active: 1 });
  await h.runOut();
  h.job.handle({ type: 'threads', active: 8 });
  h.ask(2, 'result');
  const measured = h.said.find((message) => message.event === 'measured');
  assert.deepEqual([measured.threads, measured.active], [5, 1]);
  // with no notice: all the workers it made computed, not the eight it was let have
  const free = harness({ steps: 2, threads: 5 });
  free.begin({ workers: 8, active: 8 });
  await free.prepare();
  await free.runOut();
  free.ask(2, 'result');
  const all = free.said.find((message) => message.event === 'measured');
  assert.deepEqual([all.threads, all.active], [5, 5]);
});

test('a start is answered once the solve is prepared; it runs to the end and gives its bytes when asked', async () => {
  const h = harness();
  h.begin();
  await h.prepare();
  const answer = await h.until((message) => message.id === 1);
  assert.deepEqual(answer, { id: 1, ok: true, result: { status: { phase: 'iterating', iteration: 0, maxIterations: 3000, elapsedMs: 0 } }, notices: 0 });
  // what the runner was given: the spec of the request with the service's target, the admission's descriptor, the bounds
  const [call] = h.calls;
  assert.deepEqual(call.spec, LAB.spec);
  assert.deepEqual(call.tables, LAB.tables);
  assert.deepEqual(call.descriptor, labDescriptor(2, { pair: PAIR.length, triple: 0 }));
  assert.deepEqual([call.maxBytes, call.threads, call.active, call.roundTripMs], [123_456, 2, 2, 60_000]);
  const model = await call.loadModel();
  assert.deepEqual(model.identity, tableModelIdentity({ kind: 'joint2', classes: 169, pins: { pair: PINS.pair } }));
  // before the end: no bytes
  h.ask(2, 'result');
  assert.deepEqual(answerTo(h.said, 2), { id: 2, ok: false, code: 'LAB_NOT_READY', notices: 0 });
  h.clock.ms += 500;
  await h.release();
  await h.until((message) => message.event === 'progress' && message.status.iteration === 25);
  await h.release();
  h.clock.ms += 100; // within PROGRESS_MS of the last one: nothing said
  await h.release();
  const done = await h.until((message) => message.event === 'done');
  assert.deepEqual(done, { event: 'done', status: { phase: null, iteration: 75, maxIterations: 3000, elapsedMs: 600 }, notices: 0 });
  assert.deepEqual(h.said.filter((m) => m.event === 'progress').map((m) => [m.status.phase, m.status.iteration]), [['iterating', 25], ['encoding', 75]]);
  assert.equal(h.solver.closed, 1, 'its solver is let go of once its bytes are made');
  h.ask(3, 'result');
  assert.deepEqual(answerTo(h.said, 3).result.bytes, encodeResult(RESULT));
  // once the result's answer was written: the diagnostic, once (the service ignores it; the acceptance runs read it)
  const at = h.said.findIndex((message) => message.id === 3);
  assert.deepEqual(h.said[at + 1], {
    event: 'measured', maxRssBytes: 4242, threads: 2, active: 2, prepMs: 0, iterateMs: 600, maxStepMs: 500, encodeMs: 0, notices: 0,
  });
  h.ask(4, 'status');
  assert.deepEqual(answerTo(h.said, 4).result, { status: done.status, maxRssBytes: 4242 });
  h.ask(5, 'result');
  assert.equal(h.said.filter((message) => message.event === 'measured').length, 1);
  // what it says carries no gain and no value; every event but the diagnostic carries a status
  assert.deepEqual([...new Set(h.said.filter((m) => m.event && !m.status).map((m) => m.event))], ['measured']);
  for (const message of h.said.filter((m) => m.status)) assert.deepEqual(Object.keys(message.status).sort(), STATUS_KEYS, JSON.stringify(message));
  assert.doesNotMatch(JSON.stringify(h.said.filter((m) => m.id !== 3 && m.id !== 5)), /gains|"ev"|strategy|classValue/);
});

test('#614 the factors of the solve: what the start brings goes to the runner as it is; what the runner decomposed is said once, after the start is answered', async () => {
  const [[key, sha256]] = Object.entries(FACTORS_PINS);
  const factorsSaid = (h) => h.said.filter((message) => message.event === 'factors');
  // asked for, and decomposed here
  const h = harness({ made: { key, bytes: Uint8Array.of(1, 2, 3) } });
  h.begin({ factors: { key, bytes: null } });
  await h.prepare();
  await h.runOut();
  assert.deepEqual(h.calls[0].factors, { key, bytes: null });
  assert.deepEqual(factorsSaid(h), [{ event: 'factors', key, bytes: Uint8Array.of(1, 2, 3), notices: 0 }]);
  assert.ok(h.said.findIndex(({ id }) => id === 1) < h.said.findIndex(({ event }) => event === 'factors') && h.said.findIndex(({ event }) => event === 'factors') < h.said.findIndex(({ event }) => event === 'done'));
  // brought: the pinned ones go to the runner as they are; others, or any for a key without a pin, go as none
  const right = Uint8Array.of(9);
  for (const [bytes, pins, passed] of [[right, { [key]: sha(right) }, right], [right, { [key]: sha256 }, null], [right, {}, null], ['factors', { [key]: sha256 }, null], [null, { [key]: sha(right) }, null]]) {
    const given = harness({ factorsPins: pins });
    given.begin({ factors: { key, bytes } });
    await given.prepare();
    await given.runOut();
    assert.deepEqual([given.calls[0].factors, factorsSaid(given)], [{ key, bytes: passed }, []]);
  }
  // a service of before: it says nothing of them and hears nothing of them
  const before = harness({ made: { key, bytes: Uint8Array.of(1) } });
  before.begin();
  await before.prepare();
  await before.runOut();
  assert.deepEqual([Object.hasOwn(before.calls[0], 'factors'), factorsSaid(before)], [false, []]);
  // what names no factors is as a start without any
  for (const factors of [null, 'factors', {}, { key: 7, bytes: null }, { key: { toString: null }, bytes: right }]) {
    const odd = harness({ made: { key, bytes: right } });
    odd.begin({ factors });
    await odd.prepare();
    await odd.runOut();
    assert.deepEqual([Object.hasOwn(odd.calls[0], 'factors'), factorsSaid(odd), odd.said.at(-1).event], [false, [], 'done']);
  }
  // a solve that fails as it is prepared says none
  const fails = harness({ startError: new Error('no'), made: { key, bytes: Uint8Array.of(1) } });
  fails.begin({ factors: { key, bytes: null } });
  await fails.prepare();
  await fails.until((message) => message.event === 'failed');
  assert.deepEqual(factorsSaid(fails), []);
});

test('a solve of three seats or more has its own deadline: the runner is given it as its round trip, and a preparation and steps past two minutes within it are not cut', async () => {
  // (The service gives a solve of three seats or more 480 seconds: a preparation of 121 seconds and an iteration well past two
  // minutes, a postflop or PR-A bound, end in time; at the deadline itself it is still in time.)
  const MORE = 480_000;
  let h = null;
  h = harness({ steps: 3, onPrepare: () => { h.clock.ms = 1000 + 121_000; }, onStep: (n) => { h.clock.ms = 1000 + [0, 240_000, 400_000, MORE][n]; } });
  h.begin({ deadlineMs: MORE });
  await h.prepare();
  assert.equal((await h.until((message) => message.id === 1)).ok, true, 'prepared in time');
  assert.equal(h.calls[0].roundTripMs, MORE, 'the workers\' round trip is the deadline itself');
  const end = await h.runOut();
  assert.equal(end.event, 'done');
  h.ask(2, 'result');
  assert.ok(answerTo(h.said, 2).result.bytes.length > 0);
  const measured = h.said.find((message) => message.event === 'measured');
  assert.deepEqual([measured.prepMs, measured.iterateMs], [121_000, MORE - 121_000]);
  // the control: the same solve a millisecond past that deadline fails
  let late = null;
  late = harness({ steps: 3, onStep: (n) => { late.clock.ms = 1000 + [0, 240_000, 400_000, MORE + 1][n]; } });
  late.begin({ deadlineMs: MORE });
  await late.prepare();
  const over = await late.runOut();
  assert.deepEqual([over.event, over.code], ['failed', 'LAB_TIMEOUT']);
});

test('past its deadline a solve fails with LAB_TIMEOUT and gives no value: after the preparation, a step or the encoding', async () => {
  // at the deadline itself it is still in time (the positive control of each bound below)
  for (const [where, late] of [['preparation', 0], ['step', 0], ['encoding', 0], ['preparation', 1], ['step', 1], ['encoding', 1]]) {
    let h = null;
    const over = () => { h.clock.ms = 1000 + 60_000 + late; };
    h = harness({ steps: 2, ...(where === 'preparation' ? { onPrepare: over } : where === 'step' ? { onStep: (n) => { if (n === 1) over(); } } : { onResult: over }) });
    h.begin();
    await h.prepare();
    const label = `${where} ${late ? 'past' : 'at'} the deadline`;
    if (!(where === 'preparation' && late)) assert.equal((await h.until((message) => message.id === 1)).ok, true, label);
    const end = await h.runOut();
    if (where === 'step') assert.equal(h.solver.iteration, late ? 25 : 50, `${label}: no step after the one past it`);
    if (!late) { assert.equal(end.event, 'done', label); continue; }
    assert.deepEqual([end.event, end.code, end.status.phase], ['failed', 'LAB_TIMEOUT', null], label);
    if (where === 'preparation') assert.deepEqual(answerTo(h.said, 1), { id: 1, ok: false, code: 'LAB_TIMEOUT', notices: 0 }, label);
    assert.equal(h.said.some((message) => message.event === 'done'), false, label);
    assert.equal(h.solver.closed, 1, label);
    h.ask(2, 'result');
    assert.deepEqual(answerTo(h.said, 2), { id: 2, ok: false, code: 'LAB_FAILED', notices: 0 }, label);
  }
});

test('a worker failure heard past the deadline is the deadline\'s, LAB_TIMEOUT; one heard at it keeps its own code: in the preparation, a step or the result', async () => {
  // (The workers' round trip is the deadline, counted from each request: a worker that stopped answering is heard of only past it.)
  const lost = () => Object.assign(new Error('a worker did not answer in time'), { code: 'PREFLOP_WORKER_FAILED' });
  for (const [where, late] of [['preparation', 0], ['preparation', 1], ['step', 0], ['step', 1], ['result', 0], ['result', 1]]) {
    let h = null;
    const failAt = () => { h.clock.ms = 1000 + 60_000 + late; throw lost(); };
    h = harness({ steps: 2, ...(where === 'preparation' ? { onPrepare: failAt } : where === 'step' ? { onStep: failAt } : { onResult: failAt }) });
    h.begin();
    await h.prepare();
    const code = late ? 'LAB_TIMEOUT' : 'LAB_FAILED';
    const label = `${where}, ${late ? 'past' : 'at'} the deadline`;
    if (where === 'preparation') assert.deepEqual(await h.until((message) => message.id === 1), { id: 1, ok: false, code, notices: 0 }, label);
    const end = await h.runOut();
    assert.deepEqual([end.event, end.code, end.status.phase], ['failed', code, null], label);
    assert.equal(h.said.filter((message) => message.event === 'failed').length, 1, label);
    assert.equal(h.said.some((message) => message.event === 'done'), false, label);
  }
});

test('a result the runner cannot give after its last step fails the solve: no done, no bytes, no diagnostic, its solver let go of', async () => {
  const h = harness({ steps: 2, onResult: () => { throw Object.assign(new Error('a worker ended'), { code: 'PREFLOP_WORKER_LOST' }); } });
  h.begin();
  await h.prepare();
  const end = await h.runOut();
  assert.deepEqual([end.event, end.code, end.status.phase], ['failed', 'LAB_FAILED', null]);
  assert.equal(h.solver.iteration, 50, 'every step was taken');
  assert.equal(h.said.some((message) => message.event === 'done'), false);
  assert.equal(h.said.filter((message) => message.event === 'failed').length, 1);
  assert.equal(h.solver.closed, 1);
  h.ask(2, 'result');
  assert.deepEqual(answerTo(h.said, 2), { id: 2, ok: false, code: 'LAB_FAILED', notices: 0 });
  assert.equal(h.said.some((message) => message.event === 'measured'), false);
  assert.doesNotMatch(JSON.stringify(h.said), /bytes|gains|"ev"|strategy/);
});

test('a start\'s deadline counts from when it was received, not from when the job was given it; its elapsed time too', async () => {
  // Received five seconds before the job had it (the child waited for its watching thread and loaded the job meanwhile): the
  // deadline is 55 s after the job had it. At it, still in time; a millisecond past it, LAB_TIMEOUT with no value.
  for (const late of [0, 1]) {
    let h = null;
    h = harness({ steps: 2, onResult: () => { h.clock.ms = 1000 + 55_000 + late; } });
    h.begin({}, 1000 - 5_000);
    await h.prepare();
    const start = await h.until((message) => message.id === 1);
    assert.equal(start.result.status.elapsedMs, 5_000, 'counted from the receipt');
    const end = await h.runOut();
    if (!late) { assert.deepEqual([end.event, end.status.elapsedMs], ['done', 60_000]); continue; }
    assert.deepEqual([end.event, end.code], ['failed', 'LAB_TIMEOUT']);
    h.ask(2, 'result');
    assert.deepEqual(answerTo(h.said, 2), { id: 2, ok: false, code: 'LAB_FAILED', notices: 0 });
  }
});

test('a solve that fails says so once and gives nothing: too large, a step that fails, a table not the pinned one, another spec', async () => {
  // the runner's admission refused it: nothing was built
  let h = harness({ startError: Object.assign(new Error('the solve needs more'), { code: 'PREFLOP_TOO_LARGE' }) });
  h.begin();
  await h.prepare();
  assert.deepEqual(await h.until((message) => message.id === 1), { id: 1, ok: false, code: 'LAB_TOO_LARGE', notices: 0 });
  assert.deepEqual(h.said.filter((m) => m.event).map((m) => [m.event, m.code]), [['failed', 'LAB_TOO_LARGE']]);
  // a step that failed (a worker lost, a refusal of the runner)
  h = harness({ onStep: () => { throw Object.assign(new Error('a worker ended'), { code: 'PREFLOP_WORKER_LOST' }); } });
  h.begin();
  await h.prepare();
  await h.until((message) => message.id === 1);
  await h.release();
  const failed = await h.until((message) => message.event === 'failed');
  assert.equal(failed.code, 'LAB_FAILED');
  assert.equal(h.solver.closed, 1);
  h.ask(2, 'status');
  assert.equal(answerTo(h.said, 2).ok, true, 'it still answers how it stands');
  // a table that is not the pinned one: refused before the runner is called
  const changed = Buffer.from(PAIR);
  changed[changed.length - 1] ^= 1;
  h = harness();
  h.begin({ tables: { pair: { bytes: changed, sha256: PINS.pair } } });
  assert.deepEqual(await h.until((message) => message.id === 1), { id: 1, ok: false, code: 'PFLAB_TABLE_MISMATCH', notices: 0 });
  assert.equal(h.calls.length, 0);
  // three seats read the triple table: one that was not sent is the same refusal
  h = harness();
  h.begin({ request: { ...preflopLabRequest({ seats: 3, stacksBb: [15, 15, 15] }), gainTarget: 0.009 } });
  assert.equal((await h.until((message) => message.id === 1)).code, 'PFLAB_TABLE_MISMATCH');
  assert.equal(h.calls.length, 0);
  // a prepared solve of another spec than the one the service named
  h = harness({ hash: 'f'.repeat(64) });
  h.begin();
  await h.prepare();
  assert.deepEqual(await h.until((message) => message.id === 1), { id: 1, ok: false, code: 'LAB_FAILED', notices: 0 });
  assert.equal(h.solver.closed, 1);
  assert.equal(h.said.filter((m) => m.event === 'failed').length, 1);
});

test('threads notices: one heard while the solve is prepared applies once it is, each says it was heard while the solve lives', async () => {
  const h = harness({ steps: 2 });
  h.begin({ active: 2 });
  h.job.handle({ type: 'threads', active: 1 });
  assert.deepEqual(h.said, [{ event: 'heard', notices: 1 }]);
  await h.prepare();
  assert.deepEqual(h.solver.set, [1], 'the count heard during the preparation, at once');
  assert.equal(h.calls[0].active, 2, 'the runner was started with the count of the start');
  assert.equal((await h.until((message) => message.id === 1)).notices, 1);
  h.job.handle({ type: 'threads', active: 2 });
  h.job.handle({ type: 'threads', active: 0 }); // not a count: heard, not applied
  assert.deepEqual(h.solver.set, [1, 2]);
  assert.deepEqual(h.said.filter((m) => m.event === 'heard').map((m) => m.notices), [1, 2, 3]);
  await h.release();
  await h.release();
  const done = await h.until((message) => message.event === 'done');
  assert.equal(done.notices, 3);
  h.job.handle({ type: 'threads', active: 1 });
  assert.equal(h.said.filter((m) => m.event === 'heard').length, 3, 'not once the solve is over');
  h.ask(5, 'status');
  assert.equal(answerTo(h.said, 5).notices, 4);
});

test('one solve per child: a second start is LAB_BUSY; a request it does not know is LAB_SPEC_INVALID', async () => {
  const h = harness();
  h.ask(7, 'start', { spec: {} });
  assert.deepEqual(answerTo(h.said, 7), { id: 7, ok: false, code: 'LAB_SPEC_INVALID', notices: 0 });
  h.begin();
  h.begin({ id: 2 });
  assert.deepEqual(answerTo(h.said, 2), { id: 2, ok: false, code: 'LAB_BUSY', notices: 0 });
  await h.prepare();
  assert.equal((await h.until((message) => message.id === 1)).ok, true, 'the first goes on');
  assert.equal(h.calls.length, 1);
});

test('a game noticed during a solve: the real runner computes each batch begun after the notice on one worker, those before on all', async () => {
  // Each batch is a request to every worker (its `seq`); counted: the most requests out at once in it, and whether it began after the notice.
  let out = 0;
  let noticed = false;
  const batches = new Map();
  const createWorker = fakeWorkerFactory({
    onRequest(message) {
      if (message.type !== 'request') return;
      out += 1;
      const batch = batches.get(message.request.seq) ?? { afterNotice: noticed, most: 0 };
      batch.most = Math.max(batch.most, out);
      batches.set(message.request.seq, batch);
    },
    answer(message) { if (message.type === 'answer') out -= 1; return message; },
  });
  const said = [];
  const job = createPreflopJob({ post: (message, sent) => { said.push(message); sent?.(); }, createWorker });
  job.handle({ id: 1, type: 'preflopStart', request: { ...REQUEST, gainTarget: 0.009 }, specHash: LAB.hash,
    tables: { pair: { bytes: PAIR, sha256: PINS.pair } }, deadlineMs: 60_000, workers: 3, active: 3, maxBytes: 2 ** 31 });
  for (let k = 0; k < 6000 && batches.size < 4; k += 1) await sleep(1);
  assert.ok(batches.size >= 4, 'the solve computes');
  job.handle({ type: 'threads', active: 1 });
  noticed = true;
  for (let k = 0; k < 6000 && !said.some((m) => m.event === 'done' || m.event === 'failed'); k += 1) await sleep(5);
  assert.equal(said.find((m) => m.event === 'done' || m.event === 'failed')?.event, 'done');
  const before = [...batches.values()].filter((batch) => !batch.afterNotice);
  const after = [...batches.values()].filter((batch) => batch.afterNotice);
  assert.ok(before.some((batch) => batch.most === 3), 'before the notice: the three workers at once');
  assert.ok(after.length > 0, 'batches after the notice');
  assert.deepEqual([...new Set(after.map((batch) => batch.most))], [1], 'after it: one at a time');
  job.handle({ id: 2, type: 'result' });
  const measured = said.find((m) => m.event === 'measured');
  assert.deepEqual([measured.threads, measured.active], [3, 1], 'the diagnostic says how it ran');
});

test('a real two-seat solve in this thread: the bytes are the result of the spec the service named', async () => {
  const said = [];
  const job = createPreflopJob({ post: (message) => said.push(message) });
  job.handle({ id: 1, type: 'preflopStart', request: { ...REQUEST, gainTarget: 0.009 }, specHash: LAB.hash,
    tables: { pair: { bytes: PAIR, sha256: PINS.pair } }, deadlineMs: 60_000, workers: 0, maxBytes: 2 ** 31 });
  for (let k = 0; k < 6000 && !said.some((m) => m.event === 'done' || m.event === 'failed'); k += 1) await sleep(5);
  const end = said.find((m) => m.event === 'done' || m.event === 'failed');
  assert.equal(end?.event, 'done', JSON.stringify(end));
  job.handle({ id: 2, type: 'result' });
  const result = decodeResult(said.find((m) => m.id === 2).result.bytes);
  assert.equal(result.hashes.spec, LAB.hash);
  assert.equal(result.converged, true);
  assert.equal(result.iterations, end.status.iteration);
  assert.deepEqual(result.hashes.model, tableModelIdentity({ kind: 'joint2', classes: 169, pins: { pair: PINS.pair } }));
});

// (#498 PR-B2b) a heads-up request with prizes: ICM
const ICM_REQUEST = preflopLabRequest({ seats: 2, stacksBb: [15, 25], payouts: [6000, 4000] });
const ICM_LAB = labSpecOf(ICM_REQUEST, { pins: PINS });
const icmStart = (extra = {}) => ({
  id: 1, type: 'preflopStart', request: { ...ICM_REQUEST, gainTarget: 0.009, utility: labUtilityOf(ICM_REQUEST.prizes) }, specHash: ICM_LAB.hash,
  tables: { pair: { bytes: PAIR, sha256: PINS.pair } }, deadlineMs: 120_000, workers: 0, maxBytes: 2 ** 31, ...extra,
});

test('#498 PR-B2b an ICM start: the runner is given the spec of its utility, a descriptor and a model made for ICM; a chip start\'s are as before', async () => {
  const h = harness({ hash: ICM_LAB.hash });
  h.job.handle(icmStart({ workers: 2, active: 2, maxBytes: 123_456 }));
  await h.prepare();
  await h.until((message) => message.id === 1 && message.ok === true);
  const [call] = h.calls;
  assert.deepEqual(call.spec, ICM_LAB.spec);
  assert.equal(call.spec.utility.kind, 'icm');
  assert.deepEqual(call.descriptor, labDescriptor(2, { pair: PAIR.length, triple: 0 }, { icm: true }));
  const model = await call.loadModel();
  assert.ok(model.pairWin instanceof Float64Array && model.pairTie instanceof Float64Array, 'a model made for ICM');
  // a chip start: its spec, descriptor and model are B2a's
  const chip = harness();
  chip.begin();
  await chip.prepare();
  const [plain] = chip.calls;
  assert.equal(plain.spec.utility.kind, 'chip');
  assert.equal(Object.hasOwn(plain.descriptor, 'icm'), false);
  assert.equal((await plain.loadModel()).pairWin, undefined);
});

test('#498 PR-B2b a real two-seat ICM solve in this thread: the result of the spec the service named, in prize-equivalent big blinds; without its utility the child solves chip EV and fails the hash', async () => {
  const run = async (message) => {
    const said = [];
    const job = createPreflopJob({ post: (m) => said.push(m) });
    job.handle(message);
    for (let k = 0; k < 6000 && !said.some((m) => m.event === 'done' || m.event === 'failed'); k += 1) await sleep(5);
    return { said, job, end: said.find((m) => m.event === 'done' || m.event === 'failed') };
  };
  const { said, job, end } = await run(icmStart());
  assert.equal(end?.event, 'done', JSON.stringify(end));
  job.handle({ id: 2, type: 'result' });
  const result = decodeResult(said.find((m) => m.id === 2).result.bytes);
  assert.equal(result.hashes.spec, ICM_LAB.hash);
  assert.deepEqual(result.utility, labUtilityOf([6000, 4000]));
  assert.equal(result.abstraction[0], 'icm-outcome-v1');
  assert.deepEqual(Object.keys(result.icmClip).sort(), ['cells', 'clippedMass', 'clippedShare', 'correction', 'flopMass', 'keys']);
  // an old child reads no utility: the chip spec it prepares is not the one the service named
  const { request: { utility: _u, ...chipRequest } } = icmStart();
  const old = await run(icmStart({ request: chipRequest }));
  assert.equal(old.end?.event, 'failed');
  assert.equal(old.end.code, 'LAB_FAILED');
  assert.equal(old.said.find((m) => m.id === 1)?.code, 'LAB_FAILED', 'the start is refused');
});

test('a start with active 1 (a game was running) prepares and iterates on one worker at a time to the end (ruling msg_34d7f768ab18, iii)', async () => {
  for (const [active, most] of [[1, 1], [3, null]]) {
    let inFlight = 0;
    let peak = 0;
    const kinds = new Set();
    const createWorker = fakeWorkerFactory({
      onRequest: (m) => { if (m.type === 'init' || m.type === 'request') { kinds.add(m.type); inFlight += 1; peak = Math.max(peak, inFlight); } },
      answer: (m) => { if (m.type === 'ready' || m.type === 'answer') inFlight -= 1; return m; },
    });
    const said = [];
    const job = createPreflopJob({ post: (message) => said.push(message), createWorker });
    job.handle({ id: 1, type: 'preflopStart', request: { ...REQUEST, gainTarget: 0.009 }, specHash: LAB.hash,
      tables: { pair: { bytes: PAIR, sha256: PINS.pair } }, deadlineMs: 60_000, workers: 3, active, maxBytes: 2 ** 31 });
    for (let k = 0; k < 6000 && !said.some((m) => m.event === 'done' || m.event === 'failed'); k += 1) await sleep(5);
    assert.equal(said.find((m) => m.event === 'done' || m.event === 'failed')?.event, 'done', `active ${active}`);
    assert.deepEqual([...kinds].sort(), ['init', 'request'], 'both the preparation and the iterations were watched');
    if (most !== null) assert.equal(peak, most, 'one worker computes at a time, from the preparation to the end');
    else assert.ok(peak > 1, `the control computes on more than one at once (${peak})`);
  }
});

test('#626 the losses of the nodes go beside the bytes of the result, as the runner gives them; whatever keeps them from being had costs them alone', async () => {
  const given = Float64Array.of(0.5, 0, 2.25);
  const solved = async (nodeLosses) => {
    const it = harness({ steps: 1, nodeLosses });
    it.begin();
    await it.prepare();
    assert.equal((await it.runOut()).event, 'done');
    it.ask(7, 'result');
    const answer = answerTo(it.said, 7);
    assert.equal(answer.ok, true);
    assert.equal(sha(answer.result.bytes), sha(encodeResult(RESULT)), 'the same bytes, whatever comes with them');
    return answer.result;
  };
  const whole = await solved(async () => given);
  assert.deepEqual(Object.keys(whole), ['bytes', 'nodeLosses']);
  assert.deepEqual(whole.nodeLosses, given);
  // the deadline is the result's: the losses are asked for after the last look at it, and whatever they take fails nothing
  const late = harness({ steps: 1, nodeLosses: async () => { late.clock.ms += 120_000; return given; } });
  late.begin();
  await late.prepare();
  assert.equal((await late.runOut()).event, 'done', 'past the deadline of a minute once the result was made in time');
  late.ask(7, 'result');
  assert.deepEqual(answerTo(late.said, 7).result.nodeLosses, given);
  for (const [name, none] of Object.entries({
    'the runner has none': async () => null, 'refused later': async () => { throw new RangeError('Array buffer allocation failed'); }, 'refused at once': () => { throw new Error('no'); }, 'a runner that knows of none': undefined,
  })) assert.deepEqual(Object.keys(await solved(none)), ['bytes'], name);
});

test('#626 a real two-seat solve in this thread gives the losses of its nodes with its bytes', async () => {
  const said = [];
  const job = createPreflopJob({ post: (message) => said.push(structuredClone(message)), createWorker: fakeWorkerFactory() });
  job.handle({ id: 1, type: 'preflopStart', request: { ...REQUEST, gainTarget: 0.009 }, specHash: LAB.hash, tables: { pair: { bytes: PAIR, sha256: PINS.pair } }, deadlineMs: 60_000, workers: 2, active: 2, maxBytes: 2 ** 31 });
  for (let k = 0; k < 20_000 && !said.some((message) => message.event === 'done' || message.event === 'failed'); k += 1) await sleep(1);
  job.handle({ id: 2, type: 'result' });
  const { bytes, nodeLosses } = answerTo(said, 2).result;
  const model = jointModel(2, { pair: pairSource(openAllin2(PAIR, PINS.pair)) }, { pair: PINS.pair });
  const alone = createPreflopSolver(LAB.spec, LAB.tables, model);
  while (!alone.step(25).done);
  assert.equal(sha(bytes), sha(encodeResult(alone.result())));
  assert.deepEqual(nodeLosses, alone.nodeLosses());
  assert.equal(nodeLosses.length, decodeResult(bytes).nodes.length);
});

test('#626 losses that do not come are waited for 5 seconds: the solve is then done without them, and its solver is closed; the wait goes with an answer or a refusal', async (t) => {
  const real = { set: globalThis.setTimeout, clear: globalThis.clearTimeout };
  const waits = [];
  // (the timers of more than a second are the job's: they are held until the test lets them go)
  t.mock.method(globalThis, 'setTimeout', (run, ms, ...given) => {
    if (!(ms > 1000)) return real.set(run, ms, ...given);
    const wait = { ms, go: () => run(...given), cleared: false };
    waits.push(wait);
    return wait;
  });
  t.mock.method(globalThis, 'clearTimeout', (timer) => { if (waits.includes(timer)) timer.cleared = true; else real.clear(timer); });
  const begun = async (nodeLosses) => { const it = harness({ steps: 1, nodeLosses }); it.begin(); await it.prepare(); return it; };
  const it = await begun(() => new Promise(() => {}));
  await it.release();
  for (let k = 0; k < 400 && waits.length === 0; k += 1) await sleep(1);
  assert.deepEqual(waits.map(({ ms }) => ms), [5000]);
  // a notice heard meanwhile is for a solve that has stopped: how it ran is told as it was
  it.job.handle({ type: 'threads', active: 1 });
  await sleep(5);
  assert.ok(!it.said.some((message) => message.event === 'done'), 'not before');
  waits[0].go();
  await it.until((message) => message.event === 'done');
  assert.equal(it.solver.closed, 1);
  it.ask(7, 'result');
  assert.deepEqual(Object.keys(answerTo(it.said, 7).result), ['bytes']);
  assert.equal((await it.until((message) => message.event === 'measured')).active, 2);
  for (const nodeLosses of [async () => Float64Array.of(1), async () => { throw new Error('no'); }, () => { throw new Error('no'); }]) {
    const other = await begun(nodeLosses);
    assert.equal((await other.runOut()).event, 'done');
  }
  assert.deepEqual(waits.map(({ ms, cleared }) => [ms, cleared]), Array(4).fill([5000, true]), 'no timer is left');
});
