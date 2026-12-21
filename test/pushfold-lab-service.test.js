// #413 PR-C: the push/fold and ICM parts of the lab service (tools/pushfold-lab-service.js, tools/lab-service.js): what is checked
// before anything is spawned, the heap limit a thread gets, one solve of either kind at a time, what leaves through the gate
// and what does not, and that a thread is known to be gone before another is made.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createLabService } from '../tools/lab-service.js';
import { createPushFoldLab, PUSHFOLD_LIMITS, startPushFoldWorker } from '../tools/pushfold-lab-service.js';
import { servePushFoldLab } from '../tools/pushfold-lab-worker.js';
import { labHeapBoundMb, labMemoryBoundMb, LAB_MEMORY_BOUNDS_MB, validatePushFoldRequest } from '../training/pushfold/pf-lab-job.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { sourceSnapshot } from './helpers/replay-library-fixture.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const HEADS_UP = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const training = (store, name) => path.join(store, '.training', name);
const writeSession = (store, session) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify(session)); };

// A thread that says what a script tells it to: `reply(message, worker)` answers each message of the service.
function fakeWorkers() {
  const made = [];
  const spawn = ({ heapMb }) => {
    const worker = new EventEmitter();
    worker.heapMb = heapMb;
    worker.sent = [];
    worker.terminated = 0;
    worker.holdTermination = false;
    worker.unref = () => {};
    worker.postMessage = (message) => {
      worker.sent.push(message);
      queueMicrotask(() => {
        if (message.type === 'start') worker.emit('message', { id: message.id, ok: true, result: { progress: { phase: 'running', iterations: 0, maxIterations: 500, converged: false, done: false } } });
        if (message.type === 'grid') {
          if (worker.gridError) worker.emit('message', { id: message.id, ok: false, code: worker.gridError });
          else worker.emit('message', { id: message.id, ok: true, result: { grid: { key: message.key, seat: 0, rows: [[{ cls: 'AA', p: 1 }]] } } });
        }
      });
    };
    worker.terminate = () => {
      worker.terminated += 1;
      if (worker.holdTermination) return new Promise(() => {});
      queueMicrotask(() => worker.emit('exit', 1));
      return Promise.resolve(1);
    };
    worker.finish = (result = { request: HEADS_UP, nodes: [{ key: '0:' }], claim: true }) => worker.emit('message', { event: 'done', progress: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result });
    made.push(worker);
    return worker;
  };
  return { made, spawn };
}

function lab(t, { workers = fakeWorkers(), limits = PUSHFOLD_LIMITS, tripleThere = false, loadWith = () => undefined, ...rest } = {}) {
  const store = createOwnedTempDir('pushfold-lab');
  const pf = createPushFoldLab({ makeThread: workers.spawn, limits, statusOf: () => ({ pair: 'present', triple: tripleThere ? 'present' : 'missing', tripleFile: 'allin3-v1.bin', build: [] }), load: loadWith });
  const service = createLabService({ storeDir: store, pushFold: pf, ...rest });
  t.after(() => service.dispose().catch(() => {}));
  return { store, service, pf, workers };
}
const collector = () => { const sent = []; return { sent, send: (payload) => sent.push(payload) }; };

test('a request is checked before anything is spawned: its shape, the memory of its solve and the tables it needs', async (t) => {
  const { service, workers } = lab(t, { limits: { ...PUSHFOLD_LIMITS, capMb: 200 } });
  assert.equal(await codeOf(service.pushfoldSolve({ ...HEADS_UP, stacksBb: [10, 99] })), 'PFLAB_INVALID');
  assert.equal(await codeOf(service.pushfoldSolve({ ...HEADS_UP, payouts: 'no-such-structure' })), 'PFLAB_INVALID');
  // A six-seat solve's bound is above this lab's cap (200 MB with room to double): refused with its reason, nothing spawned.
  assert.equal(await codeOf(service.pushfoldSolve({ seats: 6, stacksBb: [10, 10, 10, 10, 10, 10], ante: false, payouts: null })), 'PFLAB_TOO_LARGE');
  // Three seats need the three-seat table, and the refusal says which table.
  const refusal = await service.pushfoldSolve({ seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null }).catch((error) => error);
  assert.equal(refusal.code, 'PFLAB_TABLE_MISSING');
  assert.equal(refusal.table, 'triple');
  assert.equal(workers.made.length, 0, 'nothing was spawned for any of them');
  // Heads-up needs only the committed pair table.
  const started = await service.pushfoldSolve(HEADS_UP);
  assert.match(started.pushfold.id, /^[0-9a-f]{24}$/);
  assert.equal(workers.made.length, 1);
});

test('the thread\'s heap limit comes from the bound of its request, not from the machine\'s memory', async (t) => {
  const { service, workers } = lab(t, { tripleThere: true });
  const first = (await service.pushfoldSolve(HEADS_UP)).pushfold;
  const bound = labHeapBoundMb(validatePushFoldRequest(HEADS_UP));
  assert.equal(workers.made[0].heapMb, Math.ceil(bound * PUSHFOLD_LIMITS.headroom));
  await service.pushfoldSolve({ seats: 9, stacksBb: Array(9).fill(15), ante: false, payouts: null, replace: first.id });
  const nine = labHeapBoundMb(validatePushFoldRequest({ seats: 9, stacksBb: Array(9).fill(15), ante: false, payouts: null }));
  assert.equal(workers.made[1].heapMb, Math.ceil(nine * PUSHFOLD_LIMITS.headroom));
  assert.ok(workers.made.every((w) => w.heapMb < 4096 && w.heapMb >= 1), 'always a limit of the thread, far below a machine\'s memory');
});

test('one solve of either kind at a time: a start of the other kind replaces it only when it names it', async (t) => {
  const { service, workers, pf } = lab(t);
  const spot = await service.spot(RIVER, () => {});
  const cfr = await service.solve({ spotId: spot.spotId, iterations: 5 });
  // A push/fold start does not take another solve's place behind its back.
  const refused = await service.pushfoldSolve(HEADS_UP).catch((error) => error);
  assert.equal(refused.code, 'LAB_OCCUPIED');
  assert.equal(refused.solve.solveId, cfr.solveId, 'it says which solve is open');
  assert.equal(workers.made.length, 0);
  // Naming it replaces it, and the replaced solve is not found afterwards, as a replaced postflop solve is.
  const started = await service.pushfoldSolve({ ...HEADS_UP, replace: cfr.solveId });
  assert.equal(await codeOf(Promise.resolve().then(() => service.status(cfr.solveId))), 'LAB_NOT_FOUND');
  // And the other way round: a postflop start names the push/fold solve it replaces.
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId, iterations: 5 })), 'LAB_OCCUPIED');
  assert.equal(pf.live().id, started.pushfold.id, 'the refused start left the live solve alone');
  const second = await service.solve({ spotId: spot.spotId, iterations: 5, replace: started.pushfold.id });
  assert.notEqual(second.solveId, cfr.solveId);
  assert.equal(workers.made[0].terminated >= 1, true, 'the thread of the replaced push/fold solve was ended');
  assert.equal(pf.live(), null);
  assert.equal(await codeOf(service.pushfoldStatus(started.pushfold.id, () => {})), 'LAB_NOT_FOUND');
});

test('a refused start leaves the live solve alone, and a replacement is checked before the live one is ended', async (t) => {
  const { service, workers, pf } = lab(t);
  const first = await service.pushfoldSolve(HEADS_UP);
  assert.equal(await codeOf(service.pushfoldSolve({ ...HEADS_UP, stacksBb: [1, 1], replace: first.pushfold.id })), 'PFLAB_INVALID');
  assert.equal(pf.live().id, first.pushfold.id);
  assert.equal(workers.made[0].terminated, 0);
  // Without naming it the live one is not taken.
  assert.equal(await codeOf(service.pushfoldSolve(HEADS_UP)), 'LAB_OCCUPIED');
  const next = await service.pushfoldSolve({ ...HEADS_UP, replace: first.pushfold.id });
  assert.notEqual(next.pushfold.id, first.pushfold.id);
  assert.equal(workers.made.length, 2);
  assert.equal(workers.made[0].terminated >= 1, true);
});

test('progress leaves without the gate, the result and the grids leave through it, with no chart view on record', async (t) => {
  const { store, service, workers } = lab(t);
  const before = sourceSnapshot(store);
  const started = (await service.pushfoldSolve(HEADS_UP)).pushfold;
  const running = collector();
  await service.pushfoldStatus(started.id, running.send);
  assert.equal(running.sent[0].pushfold.phase, 'running');
  assert.equal(running.sent[0].result, undefined);
  assert.equal(await codeOf(service.pushfoldNode({ id: started.id, key: '0:' }, () => {})), 'PFLAB_NOT_READY');
  workers.made[0].finish();
  let lockHeld = null;
  const done = await service.pushfoldStatus(started.id, (payload) => { lockHeld = fs.existsSync(training(store, 'drill.lock.d')); void payload; });
  assert.equal(lockHeld, true, 'the result is handed over while the drill lock is held');
  assert.equal(done.pushfold.phase, 'done');
  assert.equal(done.result.claim, true);
  const grid = collector();
  await service.pushfoldNode({ id: started.id, key: '0:' }, grid.send);
  assert.equal(grid.sent[0].grid.rows[0][0].cls, 'AA');
  assert.equal(await codeOf(service.pushfoldNode({ id: started.id, key: '0:' }, () => {})), null);
  const calc = collector();
  await service.icm({ stacks: [70, 30], payouts: [6500, 3500] }, calc.send);
  assert.ok(calc.sent[0].icm.seats.length === 2);
  assert.deepEqual(sourceSnapshot(store), before, 'no file of the store changed: nothing is recorded, no chart is shown');
});

test('while a measurement run may be open nothing of push/fold or ICM leaves, and a result that was held is not handed over', async (t) => {
  const { store, service, workers } = lab(t);
  const started = (await service.pushfoldSolve(HEADS_UP)).pushfold;
  workers.made[0].finish();
  const open = { sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{ questionId: 'q1' }, { questionId: 'q2' }], index: 1, pending: null, answers: [{ questionId: 'q1', action: 'fold' }] };
  writeSession(store, open);
  const sink = collector();
  assert.equal(await codeOf(service.pushfoldStatus(started.id, sink.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.pushfoldNode({ id: started.id, key: '0:' }, sink.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.icm({ stacks: [70, 30], payouts: [6500, 3500] }, sink.send)), 'GRID_LOCKED');
  assert.equal(sink.sent.length, 0);
  // Progress is numbers: it is not content and leaves while locked.
  const second = (await service.pushfoldSolve({ ...HEADS_UP, replace: started.id })).pushfold;
  await service.pushfoldStatus(second.id, sink.send);
  assert.equal(sink.sent.length, 1);
});

test('a stop is told to the thread, which says when it stopped; the progress after it is the thread\'s word', async (t) => {
  const { service, workers } = lab(t);
  const started = (await service.pushfoldSolve(HEADS_UP)).pushfold;
  const answer = service.pushfoldStop(started.id);
  assert.equal(answer.pushfold.phase, 'running', 'it has not said it stopped yet');
  assert.deepEqual(workers.made[0].sent.at(-1), { type: 'stop' });
  workers.made[0].emit('message', { event: 'done', progress: { phase: 'stopped', iterations: 7, maxIterations: 500, converged: false, done: true }, result: { stopped: true } });
  const sink = collector();
  await service.pushfoldStatus(started.id, sink.send);
  assert.equal(sink.sent[0].pushfold.phase, 'stopped');
  assert.equal(sink.sent[0].pushfold.iterations, 7);
});

test('a thread is known to be gone before another is made: a termination that is not confirmed holds new solves back with its reason', async (t) => {
  const { service, workers, pf } = lab(t, { limits: { ...PUSHFOLD_LIMITS, terminateMs: 20 } });
  const first = (await service.pushfoldSolve(HEADS_UP)).pushfold;
  workers.made[0].holdTermination = true;
  // The replacement waits for the old thread; it cannot be confirmed gone, so no new thread is made.
  assert.equal(await codeOf(service.pushfoldSolve({ ...HEADS_UP, replace: first.id })), 'LAB_STUCK');
  assert.equal(workers.made.length, 1, 'no second thread beside the one that was not confirmed gone');
  assert.equal(await codeOf(service.pushfoldSolve(HEADS_UP)), 'LAB_STUCK');
  // Once the old thread is seen to exit, a start is taken again.
  workers.made[0].emit('exit', 1);
  await sleep(5);
  const next = await service.pushfoldSolve(HEADS_UP);
  assert.ok(next.pushfold.id);
  assert.equal(workers.made.length, 2);
  assert.equal(pf.live().id, next.pushfold.id);
});

test('stopping the lab ends the thread and says so when it cannot be confirmed; nothing is left running afterwards', async (t) => {
  const workers = fakeWorkers();
  const { service } = lab(t, { workers, limits: { ...PUSHFOLD_LIMITS, terminateMs: 20 } });
  await service.pushfoldSolve(HEADS_UP);
  await service.dispose();
  assert.equal(workers.made[0].terminated >= 1, true);
  assert.equal(await codeOf(service.pushfoldSolve(HEADS_UP)), 'LAB_NOT_FOUND', 'a closed lab takes no solve');
  const stuck = fakeWorkers();
  const held = lab(t, { workers: stuck, limits: { ...PUSHFOLD_LIMITS, terminateMs: 20 } });
  await held.service.pushfoldSolve(HEADS_UP);
  stuck.made[0].holdTermination = true;
  assert.equal(await codeOf(held.service.dispose()), 'LAB_FAILED', 'the caller is told, not reassured');
});

test('a thread that dies or goes quiet fails its solve, and the slot is free for the next', async (t) => {
  const { service, workers } = lab(t, { limits: { ...PUSHFOLD_LIMITS, silentMs: 30 } });
  const first = (await service.pushfoldSolve(HEADS_UP)).pushfold;
  workers.made[0].emit('error', Object.assign(new Error('out of memory'), { code: 'ERR_WORKER_OUT_OF_MEMORY' }));
  await sleep(10);
  assert.equal(await codeOf(service.pushfoldStatus(first.id, () => {})), 'LAB_FAILED');
  const second = (await service.pushfoldSolve(HEADS_UP)).pushfold;
  assert.ok(second.id !== first.id);
  await sleep(80);
  assert.equal(await codeOf(service.pushfoldStatus(second.id, () => {})), 'LAB_FAILED', 'one that says nothing is stopped from here');
  assert.ok(workers.made[1].terminated >= 1);
  const third = await service.pushfoldSolve(HEADS_UP);
  assert.ok(third.pushfold.id);
});

test('a start the thread refuses says which table was wrong, and the thread is ended', async (t) => {
  const workers = fakeWorkers();
  const original = workers.spawn;
  workers.spawn = (options) => {
    const worker = original(options);
    worker.postMessage = (message) => { worker.sent.push(message); queueMicrotask(() => worker.emit('message', { id: message.id, ok: false, code: 'PFLAB_TABLE_MISMATCH', message: 'the table is not the committed one', table: 'pair' })); };
    return worker;
  };
  const { service } = lab(t, { workers });
  const refusal = await service.pushfoldSolve(HEADS_UP).catch((error) => error);
  assert.equal(refusal.code, 'PFLAB_TABLE_MISMATCH');
  assert.equal(refusal.table, 'pair');
  await sleep(5);
  assert.ok(workers.made[0].terminated >= 1);
});

test('the presets say which tables there are, so the page can offer or refuse three seats', async (t) => {
  const { service } = lab(t);
  const tables = service.presets().pushFold.tables;
  assert.equal(typeof tables.pair, 'string');
  assert.ok(['present', 'missing', 'wrong-size'].includes(tables.triple));
  assert.equal(tables.tripleFile, 'allin3-v1.bin');
  assert.ok(Array.isArray(tables.build));
});

// ---- the real thread -------------------------------------------------------------------------------------------------

test('the worker serves one solve over its port: the start, progress, done with the result, a grid and a stop', async () => {
  const port = Object.assign(new EventEmitter(), { posted: [], postMessage(message) { this.posted.push(message); } });
  let iterations = 0;
  const job = { progress: () => ({ phase: iterations >= 3 ? 'done' : 'running', iterations, maxIterations: 3, converged: iterations >= 3, done: iterations >= 3 }), advance() { iterations += 1; },
    stop() {}, result: () => ({ ok: true }), grid: (key) => ({ key, rows: [] }) };
  servePushFoldLab({ port, readTables: () => ({}), makeJob: () => job, now: (() => { let n = 0; return () => (n += 1000); })(), turn: () => Promise.resolve() });
  port.emit('message', { id: 1, type: 'start', request: HEADS_UP, tablesDir: undefined });
  await sleep(10);
  assert.equal(port.posted[0].id, 1);
  assert.equal(port.posted[0].ok, true);
  assert.equal(port.posted[0].result.progress.phase, 'running');
  const events = port.posted.filter((m) => m.event);
  assert.equal(events.at(-1).event, 'done');
  assert.deepEqual(events.at(-1).result, { ok: true });
  port.emit('message', { id: 2, type: 'grid', key: '0:' });
  assert.deepEqual(port.posted.at(-1), { id: 2, ok: true, result: { grid: { key: '0:', rows: [] } } });
  port.emit('message', { id: 3, type: 'start', request: HEADS_UP });
  assert.equal(port.posted.at(-1).ok, false, 'one solve per thread');
});

test('a real thread solves a heads-up spot end to end and is gone when the lab is stopped, within its heap bound', async (t) => {
  const real = [];
  const spawn = (options) => { const worker = startPushFoldWorker(options); real.push(worker); return worker; };
  const store = createOwnedTempDir('pushfold-lab-real');
  const service = createLabService({ storeDir: store, pushFold: createPushFoldLab({ makeThread: spawn }) });
  t.after(() => service.dispose().catch(() => {}));
  const started = (await service.pushfoldSolve({ seats: 2, stacksBb: [25, 25], ante: true, payouts: null })).pushfold;
  assert.equal(real[0].resourceLimits.maxOldGenerationSizeMb, Math.ceil(labHeapBoundMb(validatePushFoldRequest({ seats: 2, stacksBb: [25, 25], ante: true, payouts: null })) * PUSHFOLD_LIMITS.headroom));
  let status;
  for (let k = 0; k < 600; k += 1) {
    const sink = collector();
    await service.pushfoldStatus(started.id, sink.send);
    status = sink.sent[0];
    if (status.pushfold.done) break;
    await sleep(50);
  }
  assert.equal(status.pushfold.done, true);
  assert.equal(status.result.claim, true, 'the heads-up solve converged within its gains target');
  assert.equal(status.result.nodes.length, 2);
  const grid = collector();
  await service.pushfoldNode({ id: started.id, key: status.result.nodes[0].key }, grid.send);
  assert.equal(grid.sent[0].grid.rows.length, 13);
  const exited = new Promise((resolve) => { real[0].once('exit', resolve); });
  await service.dispose();
  await exited;
  assert.equal(real.length, 1);
});

// ---- the memory bound ------------------------------------------------------------------------------------------------

// Measured peaks of one full solve with every grid read (heap total / typed arrays outside the heap, in MB), at the largest request of
// each model kind, in a process with a large heap (the design memo, "memory bound"). 4 to 9 seats are the same model and hold the same arrays.
const MEASURED_MB = { 2: { heap: 15.3, external: 21.9 }, 3: { heap: 64.2, external: 385.3 }, 4: { heap: 51.1, external: 594.7 }, 6: { heap: 51.4, external: 595.2 },
  '9': { heap: 53.6, external: 596.9 }, 'icm9': { heap: 72.4, external: 598.6 } };
const sizeOf = (seats) => ({ seats, stacksBb: Array(seats).fill(25), ante: true, payouts: null });

test('the memory bound of every request that may be asked is above what was measured, and the thread\'s limit fits its cap', () => {
  const kinds = { 2: 2, 3: 3, 4: 4, 6: 6, 9: 9, icm9: 9 };
  for (const [name, seats] of Object.entries(kinds)) {
    const bound = labMemoryBoundMb(validatePushFoldRequest(sizeOf(seats)));
    assert.ok(bound.heap >= MEASURED_MB[name].heap * 1.25, `${name}: the heap bound has room over the measured peak`);
    assert.ok(bound.external >= MEASURED_MB[name].external * 1.2, `${name}: the typed-array bound has room over the measured peak`);
  }
  // Every seat count a request may name has a bound, and its thread's limit (two times the bound) is below the cap: nothing allowed is refused as too large.
  for (let seats = 2; seats <= 9; seats += 1) {
    const heap = labHeapBoundMb(validatePushFoldRequest(sizeOf(seats)));
    assert.ok(Number.isFinite(heap) && heap > 0);
    assert.ok(heap * PUSHFOLD_LIMITS.headroom <= PUSHFOLD_LIMITS.capMb, `${seats} seats`);
  }
  assert.ok(Object.values(LAB_MEMORY_BOUNDS_MB).every((bound) => bound.external >= bound.heap));
  // The bound follows the request's kind, not its stacks or ante.
  assert.equal(labHeapBoundMb(validatePushFoldRequest({ seats: 6, stacksBb: [5, 6, 7, 8, 9, 25], ante: false, payouts: 'sng-50-30-20' })), labHeapBoundMb(validatePushFoldRequest(sizeOf(6))));
});

test('the real thread of a heads-up solve stays within the bound it was given, and says how much heap it took', async (t) => {
  const real = [];
  const spawn = (options) => { const worker = startPushFoldWorker(options); real.push(worker); return worker; };
  const store = createOwnedTempDir('pushfold-lab-heap');
  const pf = createPushFoldLab({ makeThread: spawn });
  const service = createLabService({ storeDir: store, pushFold: pf });
  t.after(() => service.dispose().catch(() => {}));
  const request = { seats: 2, stacksBb: [25, 25], ante: true, payouts: null };
  const started = (await service.pushfoldSolve(request)).pushfold;
  for (let k = 0; k < 600; k += 1) { const sink = collector(); await service.pushfoldStatus(started.id, sink.send); if (sink.sent[0].pushfold.done) break; await sleep(50); }
  const entry = pf.entryOf(started.id);
  assert.equal(entry.state, 'done');
  const bound = labHeapBoundMb(validatePushFoldRequest(request));
  assert.ok(entry.heapPeakMb > 0, 'the thread reports its peak');
  assert.ok(entry.heapPeakMb <= bound, `peak ${entry.heapPeakMb} MB is within the bound ${bound} MB`);
  assert.equal(real[0].resourceLimits.maxOldGenerationSizeMb, Math.ceil(bound * PUSHFOLD_LIMITS.headroom));
});

test('the worker ends a stopped solve with a done event that carries the partial result, and then sends nothing more', async () => {
  const { createPushFoldJob } = await import('../training/pushfold/pf-lab-job.js');
  const { readPushFoldTables } = await import('../tools/pushfold-tables.js');
  const port = Object.assign(new EventEmitter(), { posted: [], postMessage(message) { this.posted.push(message); } });
  let turns = 0;
  // One iteration per turn: the solve cannot finish in the two turns this test allows, so it is stopped while it runs.
  servePushFoldLab({ port, readTables: readPushFoldTables, makeJob: (request, tables) => { const job = createPushFoldJob(request, tables); return { ...job, advance: () => job.advance({ budgetMs: 0 }) }; }, now: (() => { let n = 0; return () => (n += 300); })(),
    turn: async () => { turns += 1; if (turns === 2) port.emit('message', { type: 'stop' }); } });
  port.emit('message', { id: 1, type: 'start', request: { seats: 2, stacksBb: [25, 25], ante: true, payouts: null } });
  for (let k = 0; k < 400 && !port.posted.some((m) => m.event === 'done' || m.event === 'failed'); k += 1) await sleep(5);
  const end = port.posted.find((m) => m.event === 'done' || m.event === 'failed');
  assert.equal(end?.event, 'done', JSON.stringify(end));
  assert.equal(end.progress.phase, 'stopped');
  assert.equal(end.result.phase, 'stopped');
  assert.equal(end.result.claim, false, 'a stopped solve claims nothing');
  const count = port.posted.length;
  await sleep(60);
  assert.equal(port.posted.length, count, 'nothing is posted after the end');
});

test('a start whose table cannot be verified is refused before the live solve is given up, whatever kind it is', async (t) => {
  for (const code of ['PFLAB_TABLE_MISMATCH', 'PFLAB_TABLE_MISSING']) {
    const refuse = () => { throw Object.assign(new Error('x'), { code, table: 'triple' }); };
    const { service, workers, pf } = lab(t, { tripleThere: true, loadWith: (request) => { if (request.seats >= 3) refuse(); } });
    const spot = await service.spot(RIVER, () => {});
    const cfr = await service.solve({ spotId: spot.spotId, iterations: 5 });
    const three = { seats: 3, stacksBb: [10, 10, 10], ante: false, payouts: null };
    const refused = await service.pushfoldSolve({ ...three, replace: cfr.solveId }).catch((error) => error);
    assert.equal(refused.code, code);
    assert.equal(service.status(cfr.solveId).state !== undefined, true, 'the postflop solve is still there');
    assert.equal(workers.made.length, 0);
    // and a live push/fold solve is kept the same way
    const first = (await service.pushfoldSolve({ ...HEADS_UP, replace: cfr.solveId })).pushfold;
    assert.equal(await codeOf(service.pushfoldSolve({ ...three, replace: first.id })), code);
    assert.equal(pf.live().id, first.id);
    assert.equal(workers.made[0].terminated, 0, 'no thread was ended for a refused start');
  }
});

test('an occupancy refusal names the solve that is open, of either kind, so that a page that lost its id can replace it', async (t) => {
  const { service } = lab(t);
  const spot = await service.spot(RIVER, () => {});
  const cfr = await service.solve({ spotId: spot.spotId, iterations: 5 });
  const first = await service.pushfoldSolve(HEADS_UP).catch((error) => error);
  assert.equal(first.solve.solveId, cfr.solveId);
  const pushing = (await service.pushfoldSolve({ ...HEADS_UP, replace: cfr.solveId })).pushfold;
  const second = await service.solve({ spotId: spot.spotId, iterations: 5 }).catch((error) => error);
  assert.equal(second.code, 'LAB_OCCUPIED');
  assert.equal(second.solve.solveId, pushing.id);
  const third = await service.pushfoldSolve(HEADS_UP).catch((error) => error);
  assert.equal(third.solve.solveId, pushing.id);
});

test('the bytes that were verified before the live solve was given up are the ones the thread solves on', async (t) => {
  const bytes = Buffer.alloc(16, 7);
  const { service, workers } = lab(t, { loadWith: () => ({ pair: { bytes, sha256: 'a'.repeat(64) } }) });
  await service.pushfoldSolve(HEADS_UP);
  const sent = workers.made[0].sent[0];
  assert.equal(sent.type, 'start');
  assert.equal(sent.tables.pair.sha256, 'a'.repeat(64));
  assert.equal(sent.tables.pair.bytes.length, 16);
  // a thread told the tables does not read them again
  const port = Object.assign(new EventEmitter(), { posted: [], postMessage(message) { this.posted.push(message); } });
  let read = 0; let made = null;
  servePushFoldLab({ port, readTables: () => { read += 1; return {}; }, makeJob: (request, tables) => { made = tables; return { progress: () => ({ phase: 'done', done: true }), advance() {}, stop() {}, result: () => ({}), grid() {} }; }, turn: () => Promise.resolve() });
  port.emit('message', { id: 1, type: 'start', request: HEADS_UP, tables: { pair: { sha256: 'b' } } });
  await sleep(10);
  assert.equal(read, 0);
  assert.equal(made.pair.sha256, 'b');
});
