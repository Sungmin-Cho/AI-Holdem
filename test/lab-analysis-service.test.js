// The analysis of a finished tournament in the lab service (#545 PR-A; tools/lab-service.js): what a run holds, how it is stopped
// and gone on with, what it puts on record and when a chart view of it is recorded. Hands are the engine's; the gate and the
// store are the real ones. Solvers are the lab's own child and thread where a value is looked at, and stand-ins elsewhere.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { labChart, labGate, withDrillLock } from '../tools/drill-cli.js';
import { admitLab } from '../tools/lab-solver-job.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { TRIPLE_FILE } from '../tools/pushfold-tables.js';
import { HEADER_BYTES, tableSpec } from '../training/pushfold/allin-format.js';
import { documentState } from '../training/solver/analysis-record.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { FOLD, GAME, PUSH, SRP, gameOf, pushed, scripted } from './helpers/lab-analysis-game.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { sourceSnapshot } from './helpers/replay-library-fixture.mjs';

// (The lab keeps nothing in the event loop: see test/lab-service.test.js.)
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const MIB = 1024 * 1024;
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Qs', '8d', '3c', '7h', '2s'], tree: 'light' };
const KEYS = ['6max-100bb-bb-vs-btn-open-v3', '6max-100bb-btn-rfi-v3'];
const FILE = `.training/solver/analysis/v1/${GAME}.json`;
const training = (store, name) => path.join(store, '.training', name);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const ledgerKeys = (store) => (fs.existsSync(training(store, 'grid-exposure-log.json')) ? readJson(training(store, 'grid-exposure-log.json')).rows.map((row) => row.spotKey) : []);
const recorded = (store) => readJson(path.join(store, FILE));
const states = (rows) => rows.map((row) => `${row.id} ${row.status}${row.reason ? ` ${row.reason}` : ''}${row.cause ? ` ${row.cause}` : ''}`);
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const collector = () => { const sent = []; return { sent, send: (payload) => sent.push(payload) }; };
const until = async (test, what) => { for (let k = 0; !test(); k += 1) { assert.ok(k < 3000, what); await sleep(10); } };
// A measurement run that is open, and none.
const measuring = (store) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true });
  fs.writeFileSync(training(store, 'drill-session.json'), JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null })); };
const measured = (store) => fs.rmSync(training(store, 'drill-session.json'));

const DONE = Object.freeze({ iteration: 120, revision: 3, running: false, stopped: 'goal', exploitabilityShare: 0.0025 });
/** A solver that is told what to say: it is over at once, or when `finish` is called (`hold`). */
function stub({ hold = false, dies = false, quiet = null, status = DONE, event = 'done', terminates = true, gap = 0.25 } = {}) {
  const worker = new EventEmitter();
  worker.posted = [];
  worker.terminated = 0;
  const tell = (message) => worker.emit('message', message);
  worker.finish = () => tell({ event, status });
  // (`quiet`: what it is asked and does not answer until it is told to, `answer`.)
  worker.postMessage = (message) => { worker.posted.push(message); if (message.type === quiet) worker.answer = () => answered(message); else answered(message); };
  const answered = (message) => {
    if (message.type === 'start') queueMicrotask(() => { tell({ id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } }); if (!hold) setImmediate(worker.finish); });
    if (message.type === 'grade' && dies) queueMicrotask(() => tell({ event: 'failed', status }));
    if (message.type === 'grade') queueMicrotask(() => tell({ id: message.id, ok: true, result: { status, grade: { comparable: true, gap, action: message.action, bestAction: 1, alternatives: 3, frequency: 0.25, best: 2, outside: false,
      node: { actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 3 }, { kind: 'bet', to: 9 }], hand: { ev: [2 - gap, 2, 2 - gap], range: 'SECRET' } } } } }));
  };
  worker.terminate = () => { worker.terminated += 1; return terminates ? Promise.resolve() : Promise.reject(new Error('it stays')); };
  worker.unref = () => {};
  return worker;
}

/** A push/fold thread that is told what to do: it is over at once unless it `hangs`, and answers unless it is `mute`. */
function thread({ starts = true, breaks = false, dies = false, hangs = false, mute = false, terminates = true } = {}) {
  const worker = new EventEmitter();
  worker.terminated = 0;
  worker.asked = [];
  worker.postMessage = ({ id, type }) => queueMicrotask(() => {
    worker.asked.push(type);
    if (type === 'start') {
      worker.emit('message', starts ? { id, ok: true, result: { progress: { phase: 'running' } } } : { id, ok: false, code: 'LAB_FAILED', message: 'no' });
      if (starts && !hangs) setImmediate(() => worker.emit('message', breaks ? { event: 'failed' } : { event: 'done', progress: { phase: 'done' }, result: {} }));
    }
    if (type === 'grid' && dies) worker.emit('message', { event: 'failed' });
    if (type === 'grid' && !mute) worker.emit('message', { id, ok: true, result: { grid: { accurate: true, refused: null, lossBb: 0.5, marginBb: 0.5, best: 1, compared: 2, frequency: 0.1, maxGainBb: 0.005, iterations: 50,
      model: { kind: 'exact', maxIn: 2, tables: { pair: 'a'.repeat(64) } } } } });
  });
  worker.stays = !terminates;
  worker.terminate = () => { worker.terminated += 1; return worker.stays ? Promise.reject(new Error('it stays')) : Promise.resolve(); };
  worker.unref = () => {};
  return worker;
}

let srp = null;
/** A lab with a game to analyse. `solvers`: how each solver made is to behave, in turn (the last one again and again). */
async function lab(t, { hands = null, meta = {}, solvers = [{}], store = createOwnedTempDir('lab-analysis-service'), ...options } = {}) {
  srp ??= (await scripted([SRP]))[0];
  const game = gameOf(hands ?? [srp], meta);
  const workers = [];
  const service = createLabService({ storeDir: store, readGame: async () => structuredClone(game), threads: () => 2, memory: () => 2 ** 40,
    createWorker: () => { const worker = stub(solvers[Math.min(workers.length, solvers.length - 1)]); workers.push(worker); return worker; }, ...options });
  t.after(() => service.dispose());
  const start = async (extra = {}) => (await service.analysisStart({ gameId: GAME, ...extra }, () => {})).run;
  const over = async (run) => { let last = run; for (let k = 0; last.state === 'running'; k += 1) { assert.ok(k < 6000, 'the run ends'); await sleep(10); ({ run: last } = await service.analysisRun(run.id, () => {})); } return last; };
  return { store, service, workers, game, start, over };
}

test('a tournament is solved decision by decision with the lab\'s own solvers, and the record holds values and no ranges', async (t) => {
  // Room for a river and no more: a decision whose solve does not fit has no value, and the next one comes.
  srp ??= (await scripted([SRP]))[0];
  const hands = [structuredClone(srp), pushed(PUSH), pushed(FOLD)];
  const villain = Object.keys(srp.replay.holes).find((pid) => pid !== 'user' && srp.replay.positions[pid] === 'BB');
  for (const action of hands[0].replay.actions) if (action.playerId === villain) action.reason = `SPOKEN ${srp.replay.holes[villain].join(' ')}`;
  const { store, service, start, over } = await lab(t, { hands, memory: () => 300 * MIB, threads: () => 1, createWorker: undefined });
  // Scores, goals, reviews, evaluations and the trainer's answers, as the store has them (nothing of this reads them).
  fs.mkdirSync(path.join(store, '.training'), { recursive: true });
  for (const name of ['profile.json', 'profile-events.jsonl', 'mistakes.json', 'quiz-reviews.json', 'learning-evaluation.json', 'practice-focus.json', 'lab-trainer.json', 'lab-trainer-flop-icm.json']) fs.writeFileSync(training(store, name), `{"kept":"${name}"}\n`);
  const before = sourceSnapshot(store);
  const changed = () => { const now = sourceSnapshot(store); return [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((file) => now[file] !== before[file] && !fs.statSync(path.join(store, file), { throwIfNoEntry: false })?.isDirectory()).sort(); };
  const run = await start();
  assert.match(run.id, /^flop-[0-9a-f]{24}$/);
  assert.deepEqual([run.gameId, run.state, run.code, run.total, run.current], [GAME, 'running', null, 6, null]);
  assert.deepEqual(await over(run), { id: run.id, gameId: GAME, state: 'done', code: null, done: 6, total: 6, current: null });
  const doc = recorded(store);
  assert.equal(documentState(doc, GAME), 'ok');
  assert.deepEqual(states(doc.decisions), ['1:3 excluded stack-range', '1:7 not-solved memory', '1:10 not-solved memory', '1:13 solved', '2:0 solved', '3:0 solved']);
  // The same two stacks, folded once and pushed once: what the fold lost is what the push was worth.
  const [push, fold] = doc.decisions.slice(4).map((row) => row.value);
  assert.deepEqual([push.lossBb.chip, push.chosen.kind, fold.best.kind], [0, 'allin', 'allin']);
  assert.ok(fold.lossBb.chip > 0.1);
  assert.equal(fold.lossBb.chip, push.marginBb);
  assert.ok(doc.decisions[3].measured.exploitability <= 0.003);
  // Nothing but the record was written: computing is not showing.
  assert.deepEqual(changed(), [FILE]);
  const answer = await service.analysis(GAME, () => {});
  assert.deepEqual(changed(), ['.training/grid-exposure-log.json', '.training/grid-exposures.json', FILE], 'and showing it records the views of its charts');
  assert.equal(JSON.stringify([doc, answer]).includes('SPOKEN'), false);
  // Every card that is said is the host's or the board's of its own hand, and none is said outside the rows.
  const cardsIn = (value) => JSON.stringify(value).match(/"[2-9TJQKA][cdhs]"/g)?.map((card) => card.slice(1, 3)) ?? [];
  for (const { decisions, ...rest } of [doc, answer.analysis]) {
    assert.deepEqual(cardsIn([rest, answer.summary, answer.run]), []);
    for (const row of decisions) {
      const { holes, board } = hands[row.hand - 1].replay;
      assert.deepEqual(cardsIn(row).filter((card) => ![...holes.user, ...(board ?? [])].includes(card)), [], row.id);
    }
    assert.ok(cardsIn(decisions).length >= 12);
  }
});

test('the same decision is the same bytes on one thread and on four, as the child and the thread really solve it', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  const rows = [];
  for (const count of [1, 4]) {
    // (A turn: its river cards are shared out among the threads. A looser goal, for the time it takes.)
    const starts = [];
    const createWorker = () => { const child = startLabSolver(); const post = child.postMessage.bind(child); child.postMessage = (message) => { if (message.type === 'start') starts.push(message); post(message); }; return child; };
    const { store, start, over } = await lab(t, { hands: [srp, pushed(FOLD)], memory: () => 600 * MIB, threads: () => count, createWorker, limits: { ...LAB_LIMITS, goalShare: 0.02 } });
    await over(await start());
    // (The child takes fewer threads than it is told where they do not fit, by this same rule: here they do.)
    assert.deepEqual(starts.map(({ spec, workers, active, maxBytes }) => [spec.street, active, admitLab(prepareKernelSpot(spec, { maxBytes: Infinity }), { threads: workers, limit: maxBytes }).threads]), [['turn', count, count], ['river', count, count]]);
    const { decisions, game } = recorded(store);
    assert.deepEqual(states(decisions), ['1:3 excluded stack-range', '1:7 not-solved memory', '1:10 solved', '1:13 solved', '2:0 solved']);
    rows.push(JSON.stringify({ decisions, game }));
  }
  assert.equal(rows[0], rows[1]);
});

test('each decision is on record as it is solved, a stop keeps them, and a new start goes on from there', async (t) => {
  const { store, service, workers, start, over } = await lab(t, { solvers: [{}, { hold: true }, {}] });
  const run = await start();
  await until(() => workers.length === 2, 'the second solve begins');
  assert.deepEqual(states(recorded(store).decisions), ['1:3 excluded stack-range', '1:7 solved', '1:10 pending', '1:13 pending']);
  const { run: now } = await service.analysisRun(run.id, () => {});
  assert.deepEqual([now.state, now.done, now.total, now.current], ['running', 2, 4, { id: '1:10', street: 'turn', kind: 'postflop' }]);
  const kept = fs.readFileSync(path.join(store, FILE));
  const { run: stopped } = await service.analysisStop(run.id, () => {});
  assert.deepEqual([stopped.state, stopped.code, stopped.done, stopped.current], ['stopped', 'USER', 2, null]);
  // What the solver says after that changes nothing.
  workers[1].finish();
  await until(() => workers[1].terminated > 0, 'its solver is ended');
  await sleep(30);
  assert.deepEqual(fs.readFileSync(path.join(store, FILE)), kept);
  assert.deepEqual((await service.analysisStop(run.id, () => {})).run, stopped, 'one that is over is told as it is');
  const next = await start();
  assert.notEqual(next.id, run.id);
  assert.equal(next.done, 2);
  assert.equal((await over(next)).state, 'done');
  assert.equal(workers.length, 4, 'two solves more: what was solved is not solved again');
  assert.deepEqual(states(recorded(store).decisions).slice(1), ['1:7 solved', '1:10 solved', '1:13 solved']);
  assert.equal(await codeOf(service.analysisRun(run.id, () => {})), 'LAB_NOT_FOUND');
  assert.equal(recorded(store).meta.createdAt, JSON.parse(kept).meta.createdAt);
});

test('a record is as old as its first writing, however often it is written, and by whom', async (t) => {
  const first = await lab(t, { solvers: [{ hold: true }, {}] });
  const run = await first.start();
  await until(() => first.workers.length === 1, 'the solve begins');
  const { createdAt, updatedAt } = recorded(first.store).meta;
  assert.equal(createdAt, updatedAt);
  await sleep(5);
  first.workers[0].finish();
  await first.over(run);
  const { meta } = recorded(first.store);
  assert.equal(meta.createdAt, createdAt);
  assert.ok(meta.updatedAt > updatedAt);
});

test('a run that never got to write is told with nothing done', async (t) => {
  const { store, service, workers } = await lab(t);
  // The measurement run opens as the start is answered: the plan itself is not put on record.
  const { run } = await service.analysisStart({ gameId: GAME }, () => measuring(store));
  assert.deepEqual([run.state, run.done, run.total], ['running', 0, 4]);
  await sleep(50);
  measured(store);
  const { run: now } = await service.analysisRun(run.id, () => {});
  assert.deepEqual([now.state, now.code, now.done, workers.length, fs.existsSync(path.join(store, FILE))], ['stopped', 'GRID_LOCKED', 0, 0, false]);
});

test('an action without a street takes nothing from the decisions that can be read', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  const old = structuredClone(srp);
  delete old.replay.rulesVersion;
  for (const action of old.replay.actions) delete action.street;
  const { store, start, over } = await lab(t, { hands: [old, pushed(FOLD)] });
  assert.equal((await over(await start())).state, 'done');
  const rows = recorded(store).decisions;
  assert.deepEqual(states(rows), [...rows.slice(0, 4).map((row) => `${row.id} excluded legacy-record`), '2:0 solved']);
  assert.deepEqual(rows.map((row) => row.street), [null, null, null, null, 'preflop']);
});

test('a start in the place of a run of the same game keeps what that run put on record in the meantime', async (t) => {
  let hold = null;
  let game;
  const made = await lab(t, { solvers: [{ hold: true }, { hold: true }, {}], readGame: async () => { await hold?.(); return structuredClone(game); } });
  ({ game } = made);
  const { store, workers, start, over } = made;
  const first = await start();
  await until(() => workers.length === 1, 'the first solve begins');
  // The second start has read the record's state before this decision is put on it, and is planned after.
  hold = async () => { hold = null; workers[0].finish(); await until(() => workers.length === 2, 'the first decision is on record'); };
  const second = await start({ replace: first.id });
  assert.equal(second.done, 2);
  assert.equal((await over(second)).state, 'done');
  assert.equal(workers.length, 4);
  assert.ok(workers[1].terminated > 0);
  assert.deepEqual(states(recorded(store).decisions).slice(1), ['1:7 solved', '1:10 solved', '1:13 solved']);
});

test('a run holds the place for a solve: another start names it or is refused, and a refused one ends nothing', async (t) => {
  const { service, workers, start } = await lab(t, { solvers: [{ hold: true }] });
  const spot = await service.spot(RIVER, () => {});
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  const refusals = [service.solve({ spotId: spot.spotId }), service.analysisStart({ gameId: GAME }, () => {}),
    service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null }, () => {})];
  for (const refused of refusals) {
    let error = null;
    try { await refused; } catch (thrown) { error = thrown; }
    assert.equal(error?.code, 'LAB_OCCUPIED');
    assert.deepEqual(error.solve, { solveId: run.id, kind: 'analysis' }, 'which it is, and no more');
  }
  assert.equal((await service.analysisRun(run.id, () => {})).run.state, 'running');
  // Its solver is nobody's to ask.
  assert.equal(await codeOf(Promise.resolve().then(() => service.status(run.id, () => {}))), 'LAB_NOT_FOUND');
  assert.equal(await codeOf(service.node({ solveId: run.id, path: [] }, () => {})), 'LAB_NOT_FOUND');
  const taken = await service.solve({ spotId: spot.spotId, replace: run.id }, () => {});
  assert.notEqual(taken.solveId, run.id);
  assert.ok(workers[0].terminated > 0);
  assert.deepEqual([(await service.analysisRun(run.id, () => {})).run].map(({ state, code }) => [state, code]), [['stopped', 'REPLACED']]);
});

test('while a measurement run is open nothing is said or started, whatever takes the run\'s place passes the gate, and a stop stops', async (t) => {
  const { store, service, workers, start } = await lab(t, { solvers: [{ hold: true }] });
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  const kept = fs.readFileSync(path.join(store, FILE));
  measuring(store);
  const sink = collector();
  assert.equal(await codeOf(service.analysisStart({ gameId: GAME }, sink.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.analysisStart({ gameId: GAME, replace: run.id }, sink.send)), 'GRID_LOCKED');
  // (One that names nothing is told that the place is taken, as it is of a flop solve: of the analysis only which it is.)
  for (const start of [service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null }, sink.send), service.preflopSolve({ seats: 2, stacksBb: [20, 20], anteBbPercent: 0, payouts: null }, sink.send)]) {
    await assert.rejects(start, (error) => { assert.deepEqual([error.code, error.solve], ['LAB_OCCUPIED', { solveId: run.id, kind: 'analysis' }]); return true; });
  }
  assert.equal(await codeOf(service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace: run.id }, sink.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.preflopSolve({ seats: 2, stacksBb: [20, 20], anteBbPercent: 0, payouts: null, replace: run.id }, sink.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.analysisRun(run.id, sink.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.analysis(GAME, sink.send)), 'GRID_LOCKED');
  assert.equal(workers[0].terminated, 0, 'none of them ended it');
  assert.equal(await codeOf(service.analysisStop(run.id, sink.send)), 'GRID_LOCKED');
  await until(() => workers[0].terminated > 0, 'the stop was done all the same');
  assert.deepEqual(sink.sent, []);
  assert.deepEqual(ledgerKeys(store), []);
  measured(store);
  assert.deepEqual([(await service.analysisRun(run.id, () => {})).run.code, fs.readFileSync(path.join(store, FILE)).equals(kept)], ['USER', true]);
});

test('a measurement run that opens once a start has its turn keeps it from ending the analysis, whatever is started', async (t) => {
  const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 5 };
  const starts = {
    flop: async ({ service }) => { const { spotId } = await service.spot(FLOP, () => {}); return (replace) => service.solve({ spotId, replace }, () => {}); },
    river: async ({ service }) => { const { spotId } = await service.spot(RIVER, () => {}); return (replace) => service.solve({ spotId, replace }, () => {}); },
    pushfold: async ({ service }) => (replace) => service.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null, replace }, () => {}),
    preflop: async ({ service }) => (replace) => service.preflopSolve({ seats: 2, stacksBb: [20, 20], anteBbPercent: 0, payouts: null, replace }, () => {}),
    analysis: async ({ service }) => (replace) => service.analysisStart({ gameId: GAME, replace }, () => {}),
  };
  // The first look at the gate, as its turn comes, finds it open and the run opens right after: nothing is ended. Or the second
  // does, the one the place is taken in: the analysis is over by then, and nothing comes in its place.
  for (const looks of [1, 2]) for (const [kind, prepare] of Object.entries(starts)) {
    let left = 0;
    const made = await lab(t, { solvers: [{ hold: true }], proof: () => { if (left > 0) { left -= 1; if (left === 0) measuring(made.store); } } });
    const ask = await prepare(made);
    const run = await made.start();
    await until(() => made.workers.length === 1, 'the solve begins');
    left = looks;
    assert.equal(await codeOf(ask(run.id)), 'GRID_LOCKED', kind);
    assert.deepEqual([left, made.workers.length, made.workers[0].terminated > 0], [0, 1, looks === 2], kind);
    measured(made.store);
    const { state, code } = (await made.service.analysisRun(run.id, () => {})).run;
    assert.deepEqual([state, code], looks === 1 ? ['running', null] : ['stopped', 'REPLACED'], kind);
    if (looks === 2) assert.equal((await made.start()).state, 'running', `${kind}: nothing holds the place`);
  }
});

test('a start that is refused once what it replaces is gone says so of the old run, and leaves no new one', async (t) => {
  const { store, service, workers, start } = await lab(t, { solvers: [{ hold: true }] });
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  const kept = fs.readFileSync(path.join(store, FILE));
  const { terminate } = workers[0];
  workers[0].terminate = () => { measuring(store); return terminate(); };
  assert.equal(await codeOf(start({ replace: run.id })), 'GRID_LOCKED');
  measured(store);
  const { state, code } = (await service.analysisRun(run.id, () => {})).run;
  assert.deepEqual([state, code, workers.length], ['stopped', 'REPLACED', 1]);
  assert.ok(fs.readFileSync(path.join(store, FILE)).equals(kept));
  assert.equal((await start()).state, 'running', 'nothing holds the place');
});

test('a start whose lock could not be let go as it took the place leaves the run that is there as it was', async (t) => {
  let left = 0;
  const gate = async (...args) => { const answer = await labGate(...args); if (left > 0) { left -= 1; if (left === 0) throw Object.assign(new Error('the lock stays'), { code: 'EIO' }); } return answer; };
  const { service, workers, start } = await lab(t, { gate, solvers: [{ hold: true }] });
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  left = 2;
  assert.notEqual(await codeOf(start({ replace: run.id })), null);
  assert.deepEqual([left, workers.length, workers[0].terminated], [0, 1, 0]);
  assert.equal((await service.analysisRun(run.id, () => {})).run.state, 'running');
});

test('two listeners of one store that analyse the same game do not undo what the other has settled', async (t) => {
  for (const late of [{ hold: true }, { hold: true, event: 'failed' }]) {
    const slow = await lab(t, { solvers: [late, { hold: true }] });
    const begun = Date.now();
    const run = await slow.start();
    await until(() => slow.workers.length === 1, 'the slow one has its first decision in hand');
    const quick = await lab(t, { store: slow.store });
    assert.equal((await quick.over(await quick.start())).state, 'done');
    const doc = recorded(slow.store);
    const settled = doc.decisions;
    assert.equal(settled.filter((row) => row.status === 'solved').length, 3);
    // How long the solves took is added up in the file: the other one's half a minute stays in it, and nothing is counted twice.
    fs.writeFileSync(path.join(slow.store, FILE), JSON.stringify({ ...doc, meta: { ...doc.meta, solveMs: 30_000 } }));
    slow.workers[0].finish();
    // What the other one settled is not solved once more: with that on record there is nothing left to do.
    const told = await slow.over(run);
    assert.deepEqual([told.state, told.done, slow.workers.length], ['done', 4, 1]);
    assert.deepEqual(recorded(slow.store).decisions, settled);
    const { solveMs } = recorded(slow.store).meta;
    assert.ok(solveMs >= 30_000 && solveMs <= 30_000 + (Date.now() - begun) + 1, `${solveMs}`);
  }
});

test('the time of a run\'s solves is counted once, however often it is written', async (t) => {
  const { store, workers, start, over } = await lab(t, { solvers: [{ hold: true }, { hold: true }, {}] });
  const run = await start();
  await until(() => workers.length === 1, 'the first solve begins');
  await sleep(500);
  const from = performance.now();
  workers[0].finish();
  await until(() => workers.length === 2, 'its value is on record');
  const doc = recorded(store);
  assert.ok(doc.meta.solveMs >= 400, `${doc.meta.solveMs}`);
  // (Another listener's half a minute comes in between.)
  fs.writeFileSync(path.join(store, FILE), JSON.stringify({ ...doc, meta: { ...doc.meta, solveMs: doc.meta.solveMs + 30_000 } }));
  workers[1].finish();
  assert.equal((await over(run)).state, 'done');
  const more = recorded(store).meta.solveMs - doc.meta.solveMs - 30_000;
  assert.ok(more >= 0 && more <= performance.now() - from + 3, `${more}`);
});

const THREE = { stacks: { BTN: 1000, SB: 1500, BB: 2000 }, hero: 'BTN', script: { BTN: 1e9, SB: 'fold', BB: 'fold' }, seats: 3, blinds0: [50, 100] };
test('what another listener solved with the three-seat table is not undone by one that began without it', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  const pushFoldTablesDir = createOwnedTempDir('lab-analysis-tables');
  const made = await lab(t, { hands: [srp, pushed(THREE)], pushFoldTablesDir, solvers: [{ hold: true }, {}] });
  const run = await made.start();
  await until(() => made.workers.length === 1, 'the solve begins');
  const doc = recorded(made.store);
  const wanting = doc.decisions.at(-1);
  assert.deepEqual([wanting.id, wanting.status, wanting.reason], ['2:0', 'excluded', 'table-missing']);
  const solved = { ...wanting, status: 'solved', reason: null,
    measured: { model: { kind: 'table-triple', maxIn: 3, tables: { triple: 'b'.repeat(64) } }, maxGainBb: 0.005, iterations: 50, stacks: { played: [1000, 1500, 2000], bb: 100, solved: [1000, 1500, 2000], rounded: false, tied: false } },
    value: { lossBb: { chip: 0.4, prize: 0.4 }, prizeBasis: 'winner-take-all', chosen: { kind: 'allin', to: null }, best: { kind: 'fold', to: null }, compared: 2, actions: 2, frequency: 0.1, outside: false, marginBb: -0.4 } };
  const other = { ...doc, decisions: [...doc.decisions.slice(0, -1), solved] };
  assert.equal(documentState(other, GAME), 'ok');
  fs.writeFileSync(path.join(made.store, FILE), JSON.stringify(other));
  made.workers[0].finish();
  assert.equal((await made.over(run)).state, 'done');
  assert.deepEqual(recorded(made.store).decisions.at(-1), solved);
  // Nor by a run that begins afterwards, still without it.
  assert.equal((await made.over(await made.start())).state, 'done');
  assert.deepEqual(recorded(made.store).decisions.at(-1), solved);
});

test('what a run says is done is on record, though its plan has more than that', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  const pushFoldTablesDir = createOwnedTempDir('lab-analysis-tables');
  const { store, service, start, over } = await lab(t, { hands: [srp, pushed(THREE)], pushFoldTablesDir });
  assert.equal((await over(await start())).done, 5);
  // The last decision was left open, or failed, in a run that had the table. This one has none and excludes it, which is not on record yet.
  for (const left of [{ status: 'pending', reason: null }, { status: 'not-solved', reason: null, cause: 'failed' }]) {
    const doc = recorded(store);
    const open = { ...doc, decisions: [...doc.decisions.slice(0, -1), { ...doc.decisions.at(-1), ...left }] };
    assert.equal(documentState(open, GAME), 'ok');
    fs.writeFileSync(path.join(store, FILE), JSON.stringify(open));
    const { run } = await service.analysisStart({ gameId: GAME }, () => measuring(store));
    await sleep(50);
    measured(store);
    const { run: now } = await service.analysisRun(run.id, () => {});
    assert.deepEqual([run.done, now.state, now.code, now.done], [4, 'stopped', 'GRID_LOCKED', 4], left.status);
    assert.equal((await over(await start())).done, 5);
  }
});

test('a hand that can no longer be read takes its losses out of the sums', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  const { service, game, start, over } = await lab(t, { hands: [srp, pushed(FOLD)] });
  const begun = [];
  const told = async () => { const run = await start(); begun.push(run.done); assert.equal((await over(run)).state, 'done'); const { analysis, summary } = await service.analysis(GAME, () => {}); return [states(analysis.decisions).at(-1), analysis.decisions.length, analysis.game.unreadableHands, summary.totals.counted, summary.totals.lossBb.chip]; };
  const [last, , , counted, loss] = await told();
  assert.deepEqual([last, counted], ['2:0 solved', 4]);
  const [, hand] = game.hands;
  const { user, ...others } = hand.replay.holes;
  hand.replay.holes = others;
  const without = await told();
  assert.deepEqual(without.slice(0, 4), ['2:0 excluded unreadable', 5, 0, 3]);
  assert.ok(without[4] < loss - 0.1);
  // The library leaves out a hand it cannot read at all, and counts it.
  game.hands.pop();
  game.unreadable = 1;
  assert.deepEqual(await told(), ['1:13 solved', 4, 1, 3, without[4]]);
  // (What a run says is done before it has written: not the hand that was solved and is no longer.)
  assert.deepEqual(begun, [0, 4, 4]);
});

test('a three-seat table that is there and is not the committed one gives no value, and no thread is made for it', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  const pushFoldTablesDir = createOwnedTempDir('lab-analysis-tables');
  const file = path.join(pushFoldTablesDir, TRIPLE_FILE);
  fs.closeSync(fs.openSync(file, 'w'));
  fs.truncateSync(file, HEADER_BYTES + tableSpec(3).cells * tableSpec(3).recordBytes);
  let threads = 0;
  const { store, start, over } = await lab(t, { hands: [pushed(THREE), srp], pushFoldTablesDir, makeAnalysisThread: () => { threads += 1; return thread(); } });
  assert.equal((await over(await start())).state, 'done');
  const [first, , ...rest] = recorded(store).decisions;
  assert.deepEqual([first.status, first.cause, first.value, threads], ['not-solved', 'failed', null, 0]);
  assert.ok(rest.every((row) => row.status === 'solved'));
});

test('a record that a later format took the place of while a run went on is not written over', async (t) => {
  const { store, workers, start, over } = await lab(t, { solvers: [{ hold: true }] });
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  const newer = JSON.stringify({ ...recorded(store), schemaVersion: 99 });
  fs.writeFileSync(path.join(store, FILE), newer);
  workers[0].finish();
  const { state, code } = await over(run);
  assert.deepEqual([state, code, fs.readFileSync(path.join(store, FILE), 'utf8')], ['failed', 'LAB_ANALYSIS_UNWRITTEN', newer]);
});

test('a drill lock that could not be let go strands neither the run nor a solver', async (t) => {
  let left = 0;
  let code = 'EIO';
  const gate = async (...args) => { const answer = await labGate(...args); if (left > 0) { left -= 1; if (left === 0) throw Object.assign(new Error('the lock stays'), { code }); } return answer; };
  // The third hold of a start is the one the run is made in. What fails there was answered already; the run is there, once, and goes
  // on. (A failure the gate takes for somebody else's lock is tried again.)
  for (code of ['LOCKED', 'EIO']) {
    const made = await lab(t, { gate, solvers: [{ hold: true }, {}] });
    const said = [];
    left = 3;
    assert.equal(await codeOf(made.service.analysisStart({ gameId: GAME }, ({ run }) => said.push(run.id))), code === 'LOCKED' ? null : 'LAB_RECORD_FAILED');
    assert.equal(new Set(said).size, 1);
    await until(() => made.workers.length === 1, 'the solve begins');
    assert.equal((await made.service.analysisRun(said[0], () => {})).run.state, 'running');
    made.workers[0].finish();
    assert.deepEqual([(await made.over({ id: said[0], state: 'running' })).state, made.workers.length], ['done', 3]);
    assert.ok(recorded(made.store).decisions.every((row) => row.status !== 'pending'));
  }
  // A solver made in the hold that failed is ended with its decision, and the next decision comes. A failure the gate takes for
  // somebody else's lock is tried again: no second solver is made then, and the first one's answer is taken.
  for (code of ['LOCKED', 'EIO']) {
    const seen = [];
    const other = await lab(t, { gate, createWorker: () => { const worker = stub({}); if (seen.length === 0) left = 1; seen.push(worker); return worker; } });
    assert.equal((await other.over(await other.start())).state, 'done');
    assert.deepEqual(seen.map((worker) => worker.terminated > 0), [true, true, true]);
    assert.equal(recorded(other.store).decisions.filter((row) => row.cause === 'failed').length, code === 'LOCKED' ? 0 : 1);
  }
  // One that could not be let go once the file was written ends the run; what was written is there, and is gone on from.
  const last = await lab(t, { gate, solvers: [{ hold: true }, {}] });
  const cut = await last.start();
  await until(() => last.workers.length === 1, 'the solve begins');
  left = 1;
  last.workers[0].finish();
  const { state, code: why, done } = await last.over(cut);
  assert.equal(done, 2, 'as many as the file holds');
  assert.deepEqual([state, why, last.workers[0].terminated, recorded(last.store).decisions.map((row) => row.status)], ['failed', 'LAB_FAILED', 1, ['excluded', 'solved', 'pending', 'pending']]);
  assert.equal((await last.over(await last.start())).state, 'done');
  assert.equal(last.workers.length, 3);
});

test('the same of a push/fold thread: the decision it was made for has no value, or the answer of the one that is there', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  for (const code of ['LOCKED', 'EIO']) {
    let left = 0;
    const gate = async (...args) => { const answer = await labGate(...args); if (left > 0) { left -= 1; if (left === 0) throw Object.assign(new Error('the lock stays'), { code }); } return answer; };
    const threads = [];
    const { store, workers, start, over } = await lab(t, { gate, hands: [pushed(FOLD), srp], makeAnalysisThread: () => { left = 1; threads.push(thread()); return threads.at(-1); } });
    assert.equal((await over(await start())).state, 'done');
    assert.deepEqual([states(recorded(store).decisions)[0], threads.length, threads[0].terminated > 0, workers.length], [code === 'LOCKED' ? '1:0 solved' : '1:0 not-solved failed', 1, true, 3], code);
  }
});

test('a stop as a solver makes itself ready, solves or is asked for the value ends it there, and its answer comes too late', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  for (const quiet of ['start', 'grade']) {
    const { store, service, workers, start, over } = await lab(t, { solvers: [{ quiet }, {}] });
    const run = await start();
    await until(() => workers[0]?.answer, `the ${quiet} is asked`);
    const { run: stopped } = await service.analysisStop(run.id, () => {});
    assert.deepEqual([stopped.state, stopped.code, stopped.done], ['stopped', 'USER', 1], quiet);
    await until(() => workers[0].terminated > 0, 'its solver is ended');
    workers[0].answer();
    await sleep(30);
    assert.deepEqual([states(recorded(store).decisions).slice(1), workers.length], [['1:7 pending', '1:10 pending', '1:13 pending'], 1], quiet);
    assert.equal((await over(await start())).state, 'done');
    assert.equal(workers.length, 4);
  }
  for (const [asked, behaviour] of [['start', { hangs: true }], ['grid', { mute: true }]]) {
    const threads = [];
    const { store, service, workers, start } = await lab(t, { hands: [pushed(FOLD), srp], makeAnalysisThread: () => { threads.push(thread(behaviour)); return threads.at(-1); } });
    const run = await start();
    await until(() => threads[0]?.asked.at(-1) === asked, `the ${asked} is asked`);
    assert.equal((await service.analysisStop(run.id, () => {})).run.state, 'stopped');
    await until(() => threads[0].terminated > 0, 'its thread is ended');
    await sleep(30);
    assert.deepEqual([states(recorded(store).decisions)[0], threads.length, workers.length], ['1:0 pending', 1, 0], asked);
  }
});

test('a stop while a value waits for the lock leaves its decision as it was', async (t) => {
  let refused = null;
  const gate = async (...args) => { if (refused !== null) { refused += 1; throw Object.assign(new Error('somebody has the lock'), { code: 'LOCKED' }); } return labGate(...args); };
  const { store, service, workers, start, over } = await lab(t, { gate, limits: { ...LAB_LIMITS, lockRetryMs: 20 }, solvers: [{ quiet: 'grade' }, {}] });
  const run = await start();
  await until(() => workers[0]?.answer, 'the value is asked for');
  const kept = fs.readFileSync(path.join(store, FILE));
  refused = 0;
  workers[0].answer();
  await until(() => refused > 1, 'it is to be put on record, and waits');
  // (Its own answer may find the lock held: the run is over before it asks.)
  const stopped = codeOf(service.analysisStop(run.id, () => {}));
  refused = null;
  await stopped;
  await sleep(60);
  assert.ok(fs.readFileSync(path.join(store, FILE)).equals(kept));
  assert.deepEqual([(await service.analysisRun(run.id, () => {})).run.state, workers.length], ['stopped', 1]);
  assert.equal((await over(await start())).state, 'done');
});

test('what is told of a run beside a record is of the moment the record was read', async (t) => {
  let locked = 0;
  const gate = async (...args) => { if (locked > 0) { locked -= 1; throw Object.assign(new Error('somebody has the lock'), { code: 'LOCKED' }); } return labGate(...args); };
  const { store, service, workers, start } = await lab(t, { gate, limits: { ...LAB_LIMITS, lockRetryMs: 300 }, solvers: [{}, {}, { hold: true }] });
  await start();
  await until(() => workers.length === 3, 'the last solve begins');
  // The answer has its record and waits for the gate; the last decision is put on record in the meantime.
  locked = 1;
  const asked = service.analysis(GAME, () => {});
  await until(() => locked === 0, 'it has asked for the gate');
  workers[2].finish();
  await until(() => recorded(store).decisions.every((row) => row.status !== 'pending'), 'the last value is on record');
  const { analysis, run } = await asked;
  assert.deepEqual([analysis.decisions.filter((row) => row.status !== 'pending').length, run.done, run.state], [3, 3, 'running']);
  await until(() => workers[2].terminated > 0, 'its solver is ended');
  await sleep(20);
  const now = await service.analysis(GAME, () => {});
  assert.deepEqual([now.analysis.decisions.filter((row) => row.status !== 'pending').length, now.run.done, now.run.state], [4, 4, 'done']);
});

test('a value that is ready once a measurement run has opened is dropped, and the run stops where it was', async (t) => {
  const { store, service, workers, start, over } = await lab(t, { solvers: [{ hold: true }, {}] });
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  const kept = fs.readFileSync(path.join(store, FILE));
  measuring(store);
  workers[0].finish();
  await until(() => workers[0].terminated > 0, 'the solve is over');
  await sleep(50);
  assert.ok(fs.readFileSync(path.join(store, FILE)).equals(kept));
  assert.equal(workers.length, 1);
  measured(store);
  const stopped = (await service.analysisRun(run.id, () => {})).run;
  assert.deepEqual([stopped.state, stopped.code, stopped.done], ['stopped', 'GRID_LOCKED', 1]);
  assert.equal((await over(await start())).state, 'done');
  assert.equal(workers.length, 4, 'the dropped decision is solved from its start again');
});

test('a measurement run that opens between two decisions keeps the next one from being solved', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  for (const [what, hands] of [['a street', [srp]], ['a push or fold', [pushed(FOLD), pushed(PUSH)]]]) {
    const made = [];
    const makeAnalysisThread = () => { made.push(thread()); return made.at(-1); };
    let armed = true;
    const opened = await lab(t, { hands, makeAnalysisThread, proof: () => {
      // The first hold after the first solver is gone puts its decision on record. The gate has been looked at by now: the run
      // that opens here is met by the next hold.
      const first = opened?.workers[0] ?? made[0];
      if (armed && first?.terminated) { armed = false; measuring(opened.store); }
    } });
    const run = await opened.start();
    await until(() => !armed, 'the first decision is on record');
    await sleep(60);
    assert.equal(opened.workers.length + made.length, 1, what);
    measured(opened.store);
    const { run: ended } = await opened.service.analysisRun(run.id, () => {});
    assert.deepEqual([ended.state, ended.code], ['stopped', 'GRID_LOCKED'], what);
    assert.equal(recorded(opened.store).decisions.filter((row) => row.status === 'solved').length, 1, what);
    assert.equal((await opened.over(await opened.start())).state, 'done', what);
  }
});

test('a push/fold thread that fails gives no value, and one that is not seen to go ends the run before anything else is started', async (t) => {
  srp ??= (await scripted([SRP]))[0];
  const limits = { ...LAB_LIMITS, analysis: { gridMs: 40, silentMs: 40, terminateMs: 20 } };
  for (const [what, behaviour] of [['graded', {}], ['no start', { starts: false }], ['failed, its port open', { breaks: true }], ['failed as it answers', { dies: true }], ['silent', { hangs: true }], ['mute', { mute: true }]]) {
    const goes = await lab(t, { hands: [pushed(FOLD), srp], limits, makeAnalysisThread: () => thread(behaviour) });
    assert.equal((await goes.over(await goes.start())).state, 'done', what);
    assert.deepEqual(states(recorded(goes.store).decisions).slice(0, 1), [what === 'graded' ? '1:0 solved' : '1:0 not-solved failed']);
    assert.equal(goes.workers.length, 3, what);

    const threads = [];
    const stays = await lab(t, { hands: [pushed(FOLD), srp], limits, makeAnalysisThread: () => { threads.push(thread({ ...behaviour, terminates: false })); return threads.at(-1); } });
    const ended = await stays.over(await stays.start());
    assert.deepEqual([ended.state, ended.code, threads.length, stays.workers.length], ['failed', 'LAB_STUCK', 1, 0], what);
    assert.equal(recorded(stays.store).decisions[0].status, 'pending', what);
    // Nor does anything else start until it is gone.
    const spot = await stays.service.spot(RIVER, () => {});
    assert.equal(await codeOf(stays.service.solve({ spotId: spot.spotId }, () => {})), 'LAB_STUCK', what);
    assert.equal(stays.workers.length, 0, what);
    threads[0].stays = false;
    await stays.service.solve({ spotId: spot.spotId }, () => {});
    assert.equal(stays.workers.length, 1, what);
  }
});

test('a drill lock somebody holds is waited for, longer than a request would', async (t) => {
  const { store, workers, start, over } = await lab(t, { solvers: [{ hold: true }, {}], limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 2 } });
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  let release;
  const held = withDrillLock(store, () => new Promise((resolve) => { release = resolve; }));
  await until(() => release !== undefined, 'the lock is held');
  workers[0].finish();
  await sleep(120);
  assert.equal(workers.length, 1);
  assert.equal(recorded(store).decisions[1].status, 'pending');
  release();
  await held;
  assert.equal((await over(run)).state, 'done');
  assert.equal(recorded(store).decisions[1].status, 'solved');
});

test('a solve that came short, was cut off or broke has no value; one whose solver cannot be ended ends the run', async (t) => {
  const short = { ...DONE, stopped: 'target', exploitabilityShare: 0.02 };
  const { store, start, over, workers } = await lab(t, { solvers: [{ status: short }, { status: { ...DONE, stopped: 'deadline', exploitabilityShare: 0.001 } }, { event: 'failed' }] });
  assert.equal((await over(await start())).state, 'done');
  const rows = recorded(store).decisions;
  assert.deepEqual(states(rows).slice(1), ['1:7 not-solved accuracy', '1:10 not-solved deadline', '1:13 not-solved failed']);
  assert.deepEqual(rows.map((row) => row.value), [null, null, null, null]);
  assert.deepEqual(rows.map((row) => row.measured?.exploitability ?? null), [null, 0.02, null, null]);
  // What came short comes short again and is not asked again; the other two are.
  assert.equal((await over(await start())).state, 'done');
  assert.equal(workers.length, 5);

  // One that breaks while it grades may answer all the same: nothing of it is taken.
  const late = await lab(t, { solvers: [{ dies: true }, {}] });
  assert.equal((await late.over(await late.start())).state, 'done');
  const [, broken, next] = recorded(late.store).decisions;
  assert.deepEqual([broken.status, broken.cause, broken.value, broken.measured, next.status], ['not-solved', 'failed', null, null, 'solved']);
  assert.equal(late.workers[0].terminated, 1);

  const stuck = await lab(t, { solvers: [{ terminates: false }], limits: { ...LAB_LIMITS, terminateMs: 20 } });
  const end = await stuck.over(await stuck.start());
  assert.deepEqual([end.state, end.code, stuck.workers.length], ['failed', 'LAB_STUCK', 1]);
  assert.equal(recorded(stuck.store).decisions[1].status, 'pending');
  stuck.workers[0].terminate = async () => {};
});

test('a solve of the analysis computes on one thread while a game is played, and with what the lab takes otherwise', async (t) => {
  for (const [playing, active] of [[true, 1], [false, 2]]) {
    const { start, over, workers } = await lab(t, { playing: () => playing });
    await over(await start());
    for (const worker of workers) {
      const [{ type, workers: count, active: now, target, goal, deadlineMs }] = worker.posted;
      assert.deepEqual([type, count, now, target, goal], ['start', 2, active, 1000, 0.003]);
      assert.equal(deadlineMs, worker === workers[0] ? LAB_LIMITS.flop.deadlineMs : LAB_LIMITS.deadlineMs);
      assert.equal(worker.posted.filter((message) => message.type === 'grade').length, 1);
    }
  }
});

test('a solve is watched over from its first word on, however long the lock it was made under stays', async (t) => {
  // The solver is made and told to begin; the lock of that hold is not let go of, and every try after it finds it held.
  const stays = (extra) => {
    const held = { on: false };
    const gate = async (...args) => { const answer = await labGate(...args); if (held.on) throw Object.assign(new Error('the lock stays'), { code: 'LOCKED' }); return answer; };
    let playing = false;
    const limits = { ...LAB_LIMITS, gameEveryMs: 5, lockRetryMs: 5, ...extra };
    return { held, begin: () => { playing = true; }, options: { gate, limits, playing: () => playing } };
  };
  const making = (one, workers) => () => { const worker = stub({ hold: workers.length === 0 }); if (workers.length === 0) one.held.on = true; workers.push(worker); return worker; };

  const game = stays({});
  const threads = [];
  const played = await lab(t, { ...game.options, createWorker: making(game, threads) });
  const run = await played.start();
  await until(() => threads.length === 1, 'the solve begins');
  await sleep(20);
  game.begin();
  await until(() => threads[0].posted.some(({ type, active }) => type === 'threads' && active === 1), 'a game that starts then takes its threads');
  assert.equal(game.held.on, true);
  game.held.on = false;
  threads[0].finish();
  assert.equal((await played.over(run)).state, 'done');
  assert.equal(recorded(played.store).decisions[1].status, 'solved');

  const quiet = stays({ flop: { ...LAB_LIMITS.flop, deadlineMs: 30, runGraceMs: 10 } });
  const silent = [];
  const mute = await lab(t, { ...quiet.options, createWorker: making(quiet, silent) });
  const other = await mute.start();
  await until(() => silent.length === 1 && silent[0].terminated > 0, 'one that says nothing is ended at its time');
  assert.equal(quiet.held.on, true);
  quiet.held.on = false;
  assert.equal((await mute.over(other)).state, 'done');
  assert.deepEqual(states(recorded(mute.store).decisions).slice(1), ['1:7 not-solved failed', '1:10 solved', '1:13 solved']);
});

test('a game that starts as a solve ends has it graded on one thread', async (t) => {
  let playing = false;
  const { start, over, workers } = await lab(t, { playing: () => playing, solvers: [{ hold: true }] });
  const run = await start();
  for (let k = 0; k < 3; k += 1) {
    await until(() => workers.length === k + 1 && workers[k].posted.length > 0, 'the solve begins');
    await sleep(5);
    playing = false;
    workers[k].finish();
    playing = true;
    await until(() => workers[k].terminated > 0, 'it is graded');
    assert.deepEqual(workers[k].posted.map(({ type, active }) => [type, active]), k === 0 ? [['start', 2], ['threads', 1], ['grade', undefined]] : [['start', 1], ['grade', undefined]]);
  }
  assert.equal((await over(run)).state, 'done');
});

test('the views of the charts behind a value go on record when it is shown, and only then', async (t) => {
  let fail = false;
  const gate = (dir, options) => labGate(dir, { ...options, fault: (stage) => { if (fail && stage === 'recent-view') throw Object.assign(new Error('disk'), { code: 'EIO' }); } });
  const { store, service, start, over } = await lab(t, { gate, solvers: [{ status: { ...DONE, stopped: 'deadline' } }, {}] });
  const run = await start();
  await over(run);
  assert.deepEqual(ledgerKeys(store), [], 'neither solving nor saying how far it got shows a chart');
  // The record of the views broke half-way: nothing is shown, the ledger has them (the lab's own way, the safe side), and the
  // analysis' record knows nothing of it.
  const kept = fs.readFileSync(path.join(store, FILE));
  fail = true;
  const sink = collector();
  assert.equal(await codeOf(service.analysis(GAME, sink.send)), 'LAB_RECORD_FAILED');
  assert.deepEqual([sink.sent.length, ledgerKeys(store).sort()], [0, KEYS]);
  assert.ok(fs.readFileSync(path.join(store, FILE)).equals(kept));
  fail = false;
  await service.analysis(GAME, sink.send);
  assert.equal(ledgerKeys(store).length, 4);
  const [{ analysis, summary, run: told }] = sink.sent;
  assert.deepEqual([told.id, told.state], [run.id, 'done']);
  assert.deepEqual(states(analysis.decisions), states(JSON.parse(kept).decisions));
  assert.equal(JSON.stringify(sink.sent).includes('spotKeys'), false);
  assert.equal(JSON.stringify(sink.sent).includes('SECRET'), false);
  assert.deepEqual([summary.totals.decisions, summary.totals.counted, summary.totals.notSolved], [4, 2, 1]);
  await service.analysis(GAME, sink.send);
  assert.equal(ledgerKeys(store).length, 4, 'the same views again: the lab\'s own hour');
  // The hour is one for the whole lab: the same charts shown by a spot of its own are no new view either.
  const { spotId } = await service.spot(RIVER, () => {});
  await service.spotRanges({ spotId }, () => {});
  assert.equal(ledgerKeys(store).length, 4);
});

test('an analysis without a postflop value records no chart view', async (t) => {
  const { store, service, start, over } = await lab(t, { hands: [pushed(FOLD)] });
  await over(await start());
  const { analysis } = await service.analysis(GAME, () => {});
  assert.deepEqual(states(analysis.decisions), ['1:0 solved']);
  assert.deepEqual(ledgerKeys(store), []);
  assert.deepEqual(await service.analysis('44444444-4444-4444-8444-444444444444', () => {}), { analysis: null, summary: null, run: null });
});

test('what cannot be analysed is refused before anything is ended or written', async (t) => {
  for (const [what, options, code] of [['a cash game', { meta: { mode: 'cash-training' } }, 'LAB_ANALYSIS_UNSUPPORTED'], ['one still played', { meta: { status: 'running' } }, 'LAB_ANALYSIS_UNSUPPORTED'],
    ['no library', { readGame: null }, 'NOT_FOUND']]) {
    const { store, start } = await lab(t, options);
    assert.equal(await codeOf(start()), code, what);
    assert.equal(fs.existsSync(path.join(store, '.training', 'solver')), false, what);
  }
  let broken = false;
  const { store, service, workers, start } = await lab(t, { solvers: [{ hold: true }] });
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  const write = (doc) => fs.writeFileSync(path.join(store, FILE), typeof doc === 'string' ? doc : JSON.stringify(doc));
  write({ ...recorded(store), schemaVersion: 2 });
  assert.equal(await codeOf(start({ replace: run.id })), 'LAB_ANALYSIS_NEWER');
  assert.equal(await codeOf(service.analysis(GAME, () => {})), 'LAB_ANALYSIS_NEWER');
  assert.equal(workers[0].terminated, 0);
  assert.equal(recorded(store).schemaVersion, 2, 'a later format is left alone');
  // A tournament of more decisions than a record holds is refused as well, whatever is there goes on.
  const long = await lab(t, { solvers: [{ hold: true }], hands: Array(500).fill(srp) });
  const going = await long.start();
  assert.equal(going.total, 2000);
  await until(() => long.workers.length === 1, 'the solve begins');
  long.game.hands = gameOf([...Array(500).fill(srp), pushed(FOLD)]).hands;
  assert.equal(await codeOf(long.start({ replace: going.id })), 'LAB_ANALYSIS_TOO_LARGE');
  assert.deepEqual([(await long.service.analysisRun(going.id, () => {})).run.state, long.workers[0].terminated, recorded(long.store).decisions.length], ['running', 0, 2000]);
  // Nor does a chart that cannot be read: it is no word on the hand.
  const unread = await lab(t, { solvers: [{ hold: true }], chart: (key) => { if (broken) throw Object.assign(new Error('disk'), { code: 'EIO' }); return labChart(key); } });
  const held = await unread.start();
  await until(() => unread.workers.length === 1, 'the solve begins');
  const kept = fs.readFileSync(path.join(unread.store, FILE));
  broken = true;
  assert.notEqual(await codeOf(unread.start({ replace: held.id })), null);
  assert.deepEqual([unread.workers[0].terminated, fs.readFileSync(path.join(unread.store, FILE)).equals(kept)], [0, true]);
  broken = false;
  await service.analysisStop(run.id, () => {});
  write('{');
  assert.equal(await codeOf(service.analysis(GAME, () => {})), 'LAB_ANALYSIS_CORRUPT');
  await start();
  await until(() => workers.length === 2, 'a broken record is begun anew');
  assert.equal(documentState(recorded(store), GAME), 'ok');
});

test('a record of other rules says so and shows no value of its own', async (t) => {
  const { store, service, start, over, workers } = await lab(t);
  await over(await start());
  fs.writeFileSync(path.join(store, FILE), JSON.stringify({ ...recorded(store), rules: '0' }));
  assert.deepEqual((await service.analysis(GAME, () => {})).analysis, { gameId: GAME, outdated: true });
  assert.deepEqual(ledgerKeys(store), []);
  assert.equal((await over(await start())).state, 'done');
  assert.equal(workers.length, 6, 'every decision is solved again');
});

test('closing the lab ends a run and its solver, and nothing is written afterwards', async (t) => {
  const { store, service, workers, start } = await lab(t, { solvers: [{ hold: true }] });
  await start();
  await until(() => workers.length === 1, 'the solve begins');
  const kept = fs.readFileSync(path.join(store, FILE));
  await service.dispose();
  assert.ok(workers[0].terminated > 0);
  workers[0].finish();
  await sleep(30);
  assert.ok(fs.readFileSync(path.join(store, FILE)).equals(kept));
  assert.equal(workers.length, 1);
  assert.equal(await codeOf(start()), 'LAB_NOT_FOUND');
  // Nor does a start go on whose game was still being read.
  let read = null;
  const early = await lab(t, { readGame: (gameId, { signal }) => new Promise((resolve) => { read = { signal, end: () => resolve(structuredClone(early.game)) }; }) });
  const asked = codeOf(early.start());
  await until(() => read !== null, 'the game is read');
  // (The end waits for the reading, which is told to give up.)
  let over = false;
  const closed = early.service.dispose().then(() => { over = true; });
  await sleep(30);
  const told = [read.signal.aborted, over];
  read.end();
  await closed;
  assert.deepEqual([...told, await asked, early.workers.length, fs.existsSync(path.join(early.store, FILE))], [true, false, 'LAB_NOT_FOUND', 0, false]);
});
