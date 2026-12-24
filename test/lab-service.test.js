// The solver lab service (tools/lab-service.js) with its real worker and the real gate on a real store: what leaves,
// when it leaves, what is written on the way out, and how one solve lives and dies.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createLabService, LAB_LIMITS } from '../tools/lab-service.js';
import { solverThreads } from '../tools/solver-resources.js';
import { startDrillServer } from '../tools/drill-server.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { answerQuestion, labChart, labGate, nextQuestion, startDrill, withDrillLock } from '../tools/drill-cli.js';
import { chartForKey } from '../training/ranges/charts-v3.js';
import { quantizeHand, UNITS } from '../training/ranges/charts-v3.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { holdWithoutSharing } from './helpers/sharing-holder.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';
import { replayDecisions } from '../training/solver/from-replay.js';
import { sourceSnapshot } from './helpers/replay-library-fixture.mjs';
import { normalizeSpec, specDigest } from '../training/solver/spot.js';
// A Windows path can be spelled short (8.3) or long: compare the real paths of the folders, never touching the file
// itself (a program may hold it without sharing).
const sameFile = (file, target) => {
  const real = (name) => { try { return path.join(fs.realpathSync.native(path.dirname(path.resolve(String(name)))), path.basename(String(name))); } catch { return null; } };
  const a = real(file);
  return a !== null && a === real(target);
};

// The lab keeps nothing in the event loop: its worker and its timers are unref'd, because in the study service the
// listener is what keeps the process alive. A test process has no listener, so it holds the loop itself while it
// waits for the lab (without this, on Node 20 and 22 the loop empties while a test awaits the worker's answer).
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const TURN = { ...RIVER, street: 'turn', turnLine: undefined, board: ['Ks', '9d', '4c', '7h'], tree: 'standard' };
const KEYS = ['6max-100bb-btn-rfi-v3', '6max-100bb-bb-vs-btn-open-v3'];
const training = (store, name) => path.join(store, '.training', name);
const readJson = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const ledgerRows = (store) => (fs.existsSync(training(store, 'grid-exposure-log.json')) ? readJson(training(store, 'grid-exposure-log.json')).rows : []);
const recent = (store) => (fs.existsSync(training(store, 'grid-exposures.json')) ? readJson(training(store, 'grid-exposures.json')) : []);
const writeSession = (store, session) => { fs.mkdirSync(path.join(store, '.training'), { recursive: true }); fs.writeFileSync(training(store, 'drill-session.json'), typeof session === 'string' ? session : JSON.stringify(session)); };
const codeOf = async (promise) => { try { await promise; return null; } catch (error) { return error.code ?? String(error); } };
const collector = () => { const sent = []; return { sent, send: (payload) => sent.push(payload) }; };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// What a worker says, a message a turn: as a worker thread's messages come, and as the solver child's adapter tells
// them (tools/lab-solver-process.js), what one settles runs before the next is heard.
const inTurns = (worker, messages) => { let k = 0; const next = () => { if (k >= messages.length) return; const message = messages[k]; k += 1; if (message === 'exit') worker.emit('exit', 1); else worker.emit('message', message); setImmediate(next); }; setImmediate(next); };

function lab(t, options = {}) {
  const store = options.store ?? createOwnedTempDir('lab-service');
  const service = createLabService({ storeDir: store, ...options });
  t.after(() => service.dispose());
  return { store, service };
}
async function solved(service, spotId, options = {}) {
  let progress = await service.solve({ spotId, ...options });
  for (let k = 0; progress.state === 'running'; k += 1) {
    assert.ok(k < 2000, 'the solve finishes');
    await sleep(15);
    progress = service.status(progress.solveId);
  }
  return progress;
}

test('the chart cells the lab reads are the pinned dataset\'s: the quantized cells the chart view shows', () => {
  for (const key of [...KEYS, '6max-100bb-co-vs-btn-3bet-v3']) {
    const cells = labChart(key);
    const generated = chartForKey(key);
    assert.equal(cells.raise.length, 169);
    for (let i = 0; i < 169; i += 1) {
      const [raise, call] = quantizeHand(generated.raise[i], generated.call[i]);
      assert.ok(Math.abs(cells.raise[i] - raise / UNITS) < 1e-9 && Math.abs(cells.call[i] - call / UNITS) < 1e-9, `${key} hand ${i}`);
    }
    assert.match(cells.source.contentSha256, /^[0-9a-f]{64}$/);
    assert.equal(cells.source.version, '3.0.0');
  }
  assert.equal(labChart('6max-100bb-btn-rfi-v2'), null);
  assert.equal(labChart('nonsense'), null);
});

test('a spot is released inside the drill lock, after its chart views are on record', async (t) => {
  const { store, service } = lab(t);
  const before = sourceSnapshot(store);
  let lockHeld = null;
  let recordedFirst = null;
  const payloads = [];
  const made = await service.spot(RIVER, (payload) => {
    lockHeld = fs.existsSync(training(store, 'drill.lock.d'));
    recordedFirst = ledgerRows(store).map((row) => row.spotKey);
    payloads.push(payload);
  });
  assert.equal(lockHeld, true, 'the content is handed over while the drill lock is held');
  assert.deepEqual(recordedFirst, KEYS, 'both chart views were in the ledger before the hand-over');
  assert.equal(payloads.length, 1);
  assert.equal(payloads[0], made);
  assert.match(made.spotId, /^[0-9a-f]{24}$/);
  assert.equal(made.spec.street, 'river');
  assert.deepEqual(made.spec.board, RIVER.board);
  assert.ok(Object.keys(made.spec.ranges[0]).length > 20);
  assert.equal(made.context.origin, 'preset');
  assert.deepEqual(recent(store).map((row) => row.spotKey).sort(), [...KEYS].sort());
  for (const row of ledgerRows(store)) assert.equal(row.sourceIdentity.version, '3.0.0');
  // Nothing else in the store changed: no score, goal, review or event file exists or moved.
  const after = sourceSnapshot(store);
  assert.deepEqual(Object.keys(after).filter((file) => after[file] !== before[file]).sort(), ['.training/grid-exposure-log.json', '.training/grid-exposures.json']);
  assert.equal(fs.existsSync(training(store, 'drill.lock.d')), false, 'the lock is released afterwards');
});

test('a 3-bet pot records its three charts; a board is drawn when none is given; bad presets are refused before anything is written', async (t) => {
  const { store, service } = lab(t);
  const made = await service.spot({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN', street: 'turn', flopLine: 'bet33-call', tree: 'light' }, () => {});
  assert.deepEqual(ledgerRows(store).map((row) => row.spotKey), ['6max-100bb-co-rfi-v3', '6max-100bb-btn-vs-co-open-v3', '6max-100bb-co-vs-btn-3bet-v3']);
  assert.equal(made.spec.board.length, 4);
  assert.equal(new Set(made.spec.board).size, 4);
  const rows = ledgerRows(store).length;
  const sink = collector();
  for (const bad of [{ ...RIVER, seated: 2, opener: 'SB', defender: 'BB' }, { ...RIVER, board: ['Ks', '9d', '4c', '7h'] }, { ...RIVER, tree: 'giant' }, { ...RIVER, flopLine: 'bet10-call' },
    { ...RIVER, street: 'flop' }]) {
    assert.equal(await codeOf(service.spot(bad, sink.send)), 'LAB_SPEC_INVALID', JSON.stringify(bad));
  }
  assert.equal(sink.sent.length, 0);
  assert.equal(ledgerRows(store).length, rows);
});

test('solve, browse, deal and grade: every content answer is sent once, with the revision it was read from', async (t) => {
  const { store, service } = lab(t, { dealSeed: () => 7 });
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  assert.equal(done.state, 'done');
  assert.equal(done.revision, done.iteration);
  assert.ok(done.iteration >= 20 && done.exploitabilityShare < 0.01);
  assert.equal(typeof done.converged, 'boolean');
  assert.deepEqual(done.hands.map((n) => n > 100), [true, true]);

  const sink = collector();
  let lockHeld = null;
  const root = await service.node({ solveId: done.solveId, path: [], revision: done.revision }, (payload) => { lockHeld = fs.existsSync(training(store, 'drill.lock.d')); sink.send(payload); });
  assert.equal(lockHeld, true);
  assert.deepEqual(sink.sent, [root]);
  assert.equal(root.node.kind, 'decision');
  assert.equal(root.solve.revision, done.revision);
  assert.equal(root.node.classes.length > 20, true);

  const dealt = await service.deal({ solveId: done.solveId, side: 1 }, () => {});
  assert.equal(dealt.question.side, 1);
  assert.equal(dealt.question.hand.length, 2);
  assert.deepEqual(Object.keys(dealt.question.node).sort(), ['actions', 'base', 'board', 'commit', 'kind', 'player', 'pot', 'street', 'toCall']);
  const again = await service.deal({ solveId: done.solveId, side: 1 }, () => {});
  // (Every question a preset spot's solve deals gets an id of its own, #363.)
  const { questionId: _first, ...one } = dealt.question;
  const { questionId: _second, ...two } = again.question;
  assert.deepEqual(two, one, 'the injected seed makes the deal reproducible');

  const graded = await service.grade({ solveId: done.solveId, path: dealt.question.path, side: 1, hand: dealt.question.hand, action: 0, revision: dealt.solve.revision }, () => {});
  assert.equal(graded.grade.comparable, true);
  assert.equal(graded.grade.node.player, 1);
  assert.equal(graded.grade.band === null, !graded.solve.converged || graded.grade.alternatives < 2);
  // A wrong path, a wrong hand and a wrong revision are the caller's mistakes, not failures of the solve.
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [9] }, () => {})), 'LAB_SPEC_INVALID');
  assert.equal(await codeOf(service.grade({ solveId: done.solveId, path: [], side: 0, hand: ['Ks', '2c'], action: 0 }, () => {})), null, 'a board card is a hand that cannot be held, not an error');
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [], revision: done.revision + 1 }, () => {})), 'LAB_STALE');
  assert.equal(await codeOf(service.node({ solveId: 'f'.repeat(24), path: [] }, () => {})), 'LAB_NOT_FOUND');
  assert.equal(service.status(done.solveId).state, 'done', 'the solve survives bad questions');
});

test('nothing leaves while a measurement run may be open, and an unreadable session blocks too', async (t) => {
  const { store, service } = lab(t);
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  const rows = ledgerRows(store).length;
  // A session holds one answer for every question it has gone past.
  const open = (mode, over = {}) => {
    const session = { sessionId: '11111111-1111-4111-8111-111111111111', mode, queue: [{ questionId: 'q1' }, { questionId: 'q2' }], index: 1, pending: null, ...over };
    return { answers: session.queue.slice(0, session.index).map((question) => ({ questionId: question.questionId, action: 'fold' })), ...session };
  };
  for (const mode of ['assessment', 'retest', 'transfer']) {
    writeSession(store, open(mode));
    const sink = collector();
    assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, sink.send)), 'GRID_LOCKED', mode);
    assert.equal(await codeOf(service.deal({ solveId: done.solveId }, sink.send)), 'GRID_LOCKED');
    assert.equal(await codeOf(service.grade({ solveId: done.solveId, path: [], side: 0, hand: ['Ah', 'Kh'], action: 0 }, sink.send)), 'GRID_LOCKED');
    assert.equal(await codeOf(service.spot(RIVER, sink.send)), 'GRID_LOCKED');
    assert.equal(sink.sent.length, 0);
    assert.deepEqual(await service.gate(), { locked: true, code: 'GRID_LOCKED' });
  }
  assert.equal(ledgerRows(store).length, rows, 'a refused release records nothing');
  // A finished measurement run and an ordinary practice run (even with an unanswered question) do not block.
  for (const session of [open('assessment', { index: 2 }), open('free'), open('daily', { pending: { questionId: 'q' } })]) {
    writeSession(store, session);
    assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, () => {})), null, session.mode);
    assert.deepEqual(await service.gate(), { locked: false });
  }
  // A measurement run with an unanswered question is not provably finished even at the end of its queue.
  writeSession(store, open('retest', { index: 2, pending: { questionId: 'q' } }));
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, () => {})), 'GRID_LOCKED');
  // Nor is one whose file says "at the end" without the answers that would have taken it there, or with no questions.
  const recordedSoFar = ledgerRows(store).length;
  for (const unproven of [open('assessment', { queue: [{ questionId: 'q1' }], index: 1, answers: [] }), open('assessment', { index: 2, answers: [{ questionId: 'q1' }] }),
    open('retest', { index: 2, answers: undefined }),
    // As many answers as questions, but not the answers to those questions.
    open('assessment', { index: 2, answers: [null, null] }), open('assessment', { index: 2, answers: [{}, {}] }),
    open('retest', { index: 2, answers: [{ questionId: 'q1' }, { questionId: 'other' }] }), open('transfer', { index: 2, answers: [{ questionId: 'q2' }, { questionId: 'q1' }] }),
    open('assessment', { queue: [{}, {}], index: 2, answers: [{}, {}] })]) {
    assert.notEqual(unproven.queue.length, 0);
    writeSession(store, unproven);
    const sink = collector();
    assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, sink.send)), 'GRID_LOCKED', JSON.stringify(unproven));
    assert.equal(sink.sent.length, 0);
  }
  assert.equal(ledgerRows(store).length, recordedSoFar, 'none of them recorded a view');
  for (const broken of ['{not json', 'null', '[]', '{"queue":[]}', '{"mode":"unknown","queue":[],"index":0,"answers":[]}', '{"mode":"free"}', '{"mode":"free","queue":[{}],"index":5,"answers":[]}',
    '{"mode":"free","queue":[{},{}],"index":1,"answers":[]}', '{"mode":"daily","queue":[{},{}],"index":1}',
    '{"mode":"free","queue":[{"questionId":"q1"},{"questionId":"q2"}],"index":1,"answers":[{"questionId":"q2"}]}']) {
    writeSession(store, broken);
    assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, () => {})), 'STUDY_BUSY', broken);
    assert.deepEqual(await service.gate(), { locked: true, code: 'STUDY_BUSY' });
  }
  // A measurement session that is malformed is still a measurement session.
  writeSession(store, '{"mode":"assessment"}');
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, () => {})), 'GRID_LOCKED');
  // Status and stop carry no content and stay available.
  assert.equal(service.status(done.solveId).state, 'done');
  assert.equal((await service.stop(done.solveId)).state, 'done');
  fs.rmSync(training(store, 'drill-session.json'));
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, () => {})), null);
});

test('a run that opens while the solver is computing stops the answer at the gate', async (t) => {
  const store = createOwnedTempDir('lab-service');
  // The gate is entered only after the worker has answered: opening a run at that moment is the latest another
  // process can do it before the lock is taken.
  let openRun = false;
  const gate = (dir, options) => {
    if (openRun) writeSession(store, { sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null });
    return labGate(dir, options);
  };
  const { service } = lab(t, { store, gate });
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  openRun = true;
  const sink = collector();
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, sink.send)), 'GRID_LOCKED');
  assert.equal(sink.sent.length, 0);
});

test('chart views: the recent view is refreshed while content is shown, the ledger hourly, and at once after drill activity', async (t) => {
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const { store, service } = lab(t, { now: () => clock });
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  const node = () => service.node({ solveId: done.solveId, path: [] }, () => {});
  const seenAt = () => [...new Set(recent(store).map((row) => row.at))];
  assert.equal(ledgerRows(store).length, 2);
  assert.deepEqual(seenAt(), ['2026-12-01T00:00:00.000Z']);
  clock += 30_000;
  await node();
  assert.equal(ledgerRows(store).length, 2, 'within a minute nothing is written');
  assert.deepEqual(seenAt(), ['2026-12-01T00:00:00.000Z']);
  clock += 45_000;
  await node();
  assert.equal(ledgerRows(store).length, 2, 'after a minute only the last-seen time moves');
  assert.deepEqual(seenAt(), ['2026-12-01T00:01:15.000Z']);
  clock += 59 * 60_000;
  await node();
  assert.equal(ledgerRows(store).length, 4, 'after an hour the ledger gets fresh rows');
  assert.deepEqual(seenAt(), ['2026-12-01T01:00:15.000Z']);
  // A drill run that started (or moved on) in between always gets its own ledger rows, however recent the last ones.
  clock += 5_000;
  writeSession(store, { sessionId: '22222222-2222-4222-8222-222222222222', mode: 'free', queue: [{}, {}], index: 0, answers: [], pending: null });
  await node();
  assert.equal(ledgerRows(store).length, 6);
  clock += 5_000;
  await node();
  assert.equal(ledgerRows(store).length, 6, 'the same session state: nothing new');
  writeSession(store, { sessionId: '22222222-2222-4222-8222-222222222222', mode: 'free', queue: [{ questionId: 'q1' }, {}], index: 1, answers: [{ questionId: 'q1' }], pending: null });
  clock += 5_000;
  await node();
  assert.equal(ledgerRows(store).length, 8, 'the run moved on');
  assert.deepEqual(ledgerRows(store).slice(-2).map((row) => [row.spotKey, row.at]), KEYS.map((key) => [key, '2026-12-01T01:00:30.000Z']));
  assert.equal(LAB_LIMITS.ledgerEveryMs, 3_600_000);
  assert.equal(LAB_LIMITS.recentEveryMs, 60_000);
});

test('a record that failed half-way is not counted: the answer is withheld and the next one records again', async (t) => {
  const store = createOwnedTempDir('lab-service');
  let failNext = false;
  const gate = (dir, options) => labGate(dir, { ...options, fault: (stage) => { if (failNext && stage === 'recent-view') { failNext = false; throw Object.assign(new Error('disk'), { code: 'EIO' }); } } });
  const { service } = lab(t, { store, gate });
  failNext = true;
  const sink = collector();
  assert.equal(await codeOf(service.spot(RIVER, sink.send)), 'LAB_RECORD_FAILED');
  assert.equal(sink.sent.length, 0, 'no ranges were released');
  assert.equal(ledgerRows(store).length, 2, 'the ledger rows written before the failure stay (over-recorded, the safe side)');
  assert.deepEqual(recent(store), []);
  await service.spot(RIVER, sink.send);
  assert.equal(sink.sent.length, 1);
  assert.equal(ledgerRows(store).length, 4, 'the views are recorded again, in full');
  assert.equal(recent(store).length, 2);
});

test('one solve at a time: the same spot continues, another spot needs the caller to name the solve it replaces', async (t) => {
  const workers = [];
  const spawn = () => { const worker = startLabSolver(); workers.push({ worker, exited: new Promise((resolve) => worker.once('exit', resolve)) }); return worker; };
  const { service } = lab(t, { createWorker: spawn });
  const first = await service.spot(RIVER, () => {});
  const second = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  const a = await solved(service, first.spotId, { iterations: 40 });
  assert.equal(a.iteration <= 40, true);
  // The same spot again is the same solve; asking for more continues it and moves the revision on.
  assert.equal((await service.solve({ spotId: first.spotId, iterations: 40 })).solveId, a.solveId);
  const continued = await solved(service, first.spotId, { iterations: a.iteration + 60 });
  assert.equal(continued.solveId, a.solveId);
  assert.equal(workers.length, 1);
  if (continued.iteration > a.iteration) {
    assert.equal(await codeOf(service.node({ solveId: a.solveId, path: [], revision: a.revision }, () => {})), 'LAB_STALE', 'an answer for the old revision is refused');
  }
  assert.equal(await codeOf(service.node({ solveId: a.solveId, path: [], revision: continued.revision }, () => {})), null);
  // Another spot does not evict it behind the caller's back.
  let occupied = null;
  try { await service.solve({ spotId: second.spotId }); } catch (error) { occupied = error; }
  assert.equal(occupied?.code, 'LAB_OCCUPIED');
  assert.equal(occupied.solve.solveId, a.solveId);
  assert.equal(service.status(a.solveId).state, 'done');
  assert.equal(await codeOf(service.solve({ spotId: second.spotId, replace: '0'.repeat(24) })), 'LAB_OCCUPIED');
  const b = await solved(service, second.spotId, { replace: a.solveId });
  assert.notEqual(b.solveId, a.solveId);
  assert.equal(workers.length, 2);
  await workers[0].exited;
  assert.equal(await codeOf(service.node({ solveId: a.solveId, path: [] }, () => {})), 'LAB_NOT_FOUND');
  assert.throws(() => service.status(a.solveId), (error) => error.code === 'LAB_NOT_FOUND');
  assert.equal(await codeOf(service.solve({ spotId: 'e'.repeat(24) })), 'LAB_NOT_FOUND');
  assert.equal(await codeOf(service.solve({ spotId: 42 })), 'LAB_NOT_FOUND');
});

test('content is read from a strategy that stands still: a running solve answers progress only', async (t) => {
  const { service } = lab(t);
  const spot = await service.spot(TURN, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 400 });
  assert.equal(started.state, 'running');
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [] }, () => {})), 'LAB_NOT_READY');
  assert.equal(await codeOf(service.deal({ solveId: started.solveId }, () => {})), 'LAB_NOT_READY');
  const stopped = await service.stop(started.solveId);
  assert.equal(stopped.solveId, started.solveId);
  let progress = service.status(started.solveId);
  for (let k = 0; progress.state === 'running'; k += 1) { assert.ok(k < 2000); await sleep(15); progress = service.status(started.solveId); }
  assert.equal(progress.state, 'done');
  assert.equal(progress.stopped, 'stopped');
  assert.ok(progress.iteration >= 1 && progress.iteration < 400);
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [], revision: progress.revision }, () => {})), null, 'the strategy so far can be read');
});

// A worker that takes requests and never answers.
function silentWorker() {
  const worker = new EventEmitter();
  worker.posted = [];
  worker.terminated = 0;
  worker.postMessage = (message) => worker.posted.push(message);
  worker.terminate = async () => { worker.terminated += 1; };
  worker.unref = () => {};
  return worker;
}

test('a solver that stops answering is terminated, and the solve is reported as failed', async (t) => {
  const worker = silentWorker();
  const { service } = lab(t, { createWorker: () => worker, limits: { ...LAB_LIMITS, replyMs: 40 } });
  const spot = await service.spot(RIVER, () => {});
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId })), 'LAB_FAILED');
  assert.equal(worker.terminated, 1);
  assert.equal(worker.posted[0].type, 'start');
});

test('#445: a solve whose id cannot be made starts no solver; the next one starts', async (t) => {
  const crypto = (await import('node:crypto')).default;
  const { syncBuiltinESMExports } = await import('node:module');
  let made = 0;
  const worker = silentWorker();
  const { service } = lab(t, { createWorker: () => { made += 1; return worker; }, limits: { ...LAB_LIMITS, replyMs: 40 } });
  const spot = await service.spot(RIVER, () => {});
  const { randomBytes } = crypto;
  t.mock.method(crypto, 'randomBytes', () => { throw new Error('no randomness'); });
  syncBuiltinESMExports();
  try {
    await assert.rejects(service.solve({ spotId: spot.spotId }), /no randomness/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
  assert.equal(crypto.randomBytes, randomBytes);
  assert.equal(made, 0, 'no solver was made');
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId })), 'LAB_FAILED');
  assert.equal(made, 1, 'the next solve makes one');
});

test('questions waiting for the solver are bounded, and a solver that dies fails them', async (t) => {
  const worker = silentWorker();
  // The start is answered by hand; everything after it waits.
  worker.postMessage = (message) => {
    worker.posted.push(message);
    if (message.type === 'start') queueMicrotask(() => { worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } }); worker.emit('message', { event: 'done', status: { iteration: 5, revision: 5, running: false } }); });
  };
  const { service } = lab(t, { createWorker: () => worker, limits: { ...LAB_LIMITS, pending: 2, replyMs: 10_000 } });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId });
  await sleep(5);
  const waiting = [service.node({ solveId: started.solveId, path: [] }, () => {}), service.node({ solveId: started.solveId, path: [0] }, () => {})].map(codeOf);
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [1] }, () => {})), 'LAB_BUSY');
  worker.emit('exit', 1);
  assert.deepEqual(await Promise.all(waiting), ['LAB_FAILED', 'LAB_FAILED']);
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [] }, () => {})), 'LAB_FAILED');
  assert.equal(service.status(started.solveId).state, 'failed');
  // A late message from the dead worker changes nothing.
  worker.emit('message', { event: 'done', status: { iteration: 9, revision: 9 } });
  assert.equal(service.status(started.solveId).state, 'failed');
});

test('an answer computed from a solve that was replaced in the meantime does not leave', async (t) => {
  const store = createOwnedTempDir('lab-service');
  let hold = null;
  const gate = async (dir, options) => { if (hold) await hold(); return labGate(dir, options); };
  const { service } = lab(t, { store, gate });
  const first = await service.spot(RIVER, () => {});
  const second = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  const a = await solved(service, first.spotId);
  // The node answer is computed, then held at the gate while the other spot takes the solve's place.
  let replaced;
  hold = async () => { hold = null; replaced = await solved(service, second.spotId, { replace: a.solveId }); };
  const sink = collector();
  assert.equal(await codeOf(service.node({ solveId: a.solveId, path: [] }, sink.send)), 'LAB_NOT_FOUND');
  assert.equal(sink.sent.length, 0);
  assert.equal(service.status(replaced.solveId).state, 'done');
});

test('closing the lab ends the worker, fails what was waiting and refuses everything afterwards', async (t) => {
  let exited = null;
  const spawn = () => { const worker = startLabSolver(); exited = new Promise((resolve) => worker.once('exit', resolve)); return worker; };
  const { service } = lab(t, { createWorker: spawn });
  const spot = await service.spot(TURN, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 400 });
  const stop = codeOf(service.stop(started.solveId));
  await service.dispose();
  await exited;
  assert.ok(['LAB_FAILED', null].includes(await stop));
  assert.throws(() => service.presets(), (error) => error.code === 'LAB_NOT_FOUND');
  assert.throws(() => service.status(started.solveId), (error) => error.code === 'LAB_NOT_FOUND');
  assert.equal(await codeOf(service.spot(RIVER, () => {})), 'LAB_NOT_FOUND');
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [] }, () => {})), 'LAB_NOT_FOUND');
  await service.dispose();
});

test('a played hand: its decisions are listed without touching the store, and a decision becomes a spot through the gate', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
  const game = await playScriptedHands(store, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  let reads = 0;
  const readHand = async (gameId, handNo) => { reads += 1; assert.equal(gameId, game.gameId); return { replay: game.replays[handNo - 1] }; };
  const { service } = lab(t, { store, readHand });
  assert.equal(service.presets().replay, true);
  const before = sourceSnapshot(store);
  const listed = await service.hand({ gameId: game.gameId, handNo: 1 });
  assert.equal(listed.bigBlind, 50);
  assert.deepEqual(listed.decisions.map((row) => [row.street, row.eligible, row.reason]), [['flop', false, 'street'], ['turn', true, null], ['river', true, null]]);
  assert.deepEqual(sourceSnapshot(store), before, 'listing writes nothing');
  const flop = collector();
  assert.deepEqual(await service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: listed.decisions[0].decisionId }, flop.send), { eligible: false, reason: 'street' });
  assert.deepEqual(flop.sent, [{ eligible: false, reason: 'street' }]);
  assert.deepEqual(sourceSnapshot(store), before, 'a refusal writes nothing');
  let lockHeld = null;
  const spot = await service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: listed.decisions[1].decisionId, tree: 'light' }, () => { lockHeld = fs.existsSync(training(store, 'drill.lock.d')); });
  assert.equal(lockHeld, true);
  assert.equal(spot.eligible, true);
  assert.equal(spot.context.gameId, game.gameId);
  assert.deepEqual(spot.hero.hand, ['As', 'Kd']);
  assert.deepEqual(spot.hero.path, [0]);
  assert.deepEqual(ledgerRows(store).map((row) => row.spotKey), KEYS);
  // The played decision is graded at the path and action the spot names.
  const done = await solved(service, spot.spotId, { iterations: 30 });
  const graded = await service.grade({ solveId: done.solveId, path: spot.hero.path, side: spot.hero.side, hand: spot.hero.hand, action: spot.hero.action, revision: done.revision }, () => {});
  assert.equal(graded.grade.comparable, true);
  assert.equal(graded.grade.node.actions[spot.hero.action].to, 6.66);
  writeSession(store, { sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null });
  assert.equal(await codeOf(service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: listed.decisions[1].decisionId }, () => {})), 'GRID_LOCKED');
  assert.equal((await service.hand({ gameId: game.gameId, handNo: 1 })).decisions.length, 3, 'the list itself carries no chart content');
  assert.equal(await codeOf(service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: listed.decisions[1].decisionId, tree: 'giant' }, () => {})), 'LAB_SPEC_INVALID');
  assert.ok(reads >= 5);
  // Without a replay library the lab offers no played hands.
  const bare = lab(t);
  assert.equal(bare.service.presets().replay, false);
  assert.equal(await codeOf(bare.service.hand({ gameId: game.gameId, handNo: 1 })), 'NOT_FOUND');
  assert.equal(await codeOf(bare.service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: 'd' }, () => {})), 'NOT_FOUND');
});

test('#445: a played decision\'s spot digest is made before the gate; one that cannot be made records nothing', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const game = await playScriptedHands(store, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  const readHand = async (_gameId, handNo) => ({ replay: game.replays[handNo - 1] });
  const events = [];
  let failing = false;
  const digestOf = (spec) => { events.push('digest'); if (failing) throw Object.assign(new Error('no digest'), { code: 'SOLVER_SPEC_INVALID' }); return specDigest(spec); };
  const gate = (dir, options) => { events.push('gate'); return labGate(dir, options); };
  // A chart view is recorded again only after an hour: the refusal comes two hours later, and so does the control.
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const { service } = lab(t, { store, readHand, digestOf, gate, now: () => clock });
  const { decisions } = await service.hand({ gameId: game.gameId, handNo: 1 });
  const ask = (send) => service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: decisions[1].decisionId }, send);
  assert.equal((await ask(() => {})).eligible, true);
  assert.deepEqual(events, ['digest', 'gate']);
  failing = true;
  clock += 2 * 3_600_000;
  // Both chart-view files, with their times: a refresh of a recent view would show.
  const rows = JSON.stringify([ledgerRows(store), recent(store)]);
  events.length = 0;
  const sent = [];
  assert.equal(await codeOf(ask((payload) => sent.push(payload))), 'LAB_SPEC_INVALID');
  assert.deepEqual([events, sent, JSON.stringify([ledgerRows(store), recent(store)])], [['digest'], [], rows]);
  failing = false;
  await ask(() => {});
  assert.equal(ledgerRows(store).length, 2 * KEYS.length, 'at that time a spot whose digest is made records its views again');
});

test('#445: a played hand gives the child nothing of the other seats\' cards or of the streets after the decision', async (t) => {
  const script = { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
    turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } };
  const FLOP_TURN = ['Ks', '9d', '4c', '7h'];
  const ais = Object.keys((await playScriptedHands(createOwnedTempDir('lab-service'), { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: [...FLOP_TURN, '2s'], script }] })).positions[0]).filter((id) => id !== 'user');
  const started = [];
  for (const [cards, river] of [[['Qh', 'Qc', 'Jh', 'Jc', 'Th', 'Tc', '6h', '6c', '5h', '5c'], '2s'], [['8h', '8c', '3h', '3c', 'Ah', 'Ac', '2h', '2c', 'Jd', 'Td'], '6d']]) {
    const store = createOwnedTempDir('lab-service');
    const holes = { user: ['As', 'Kd'], ...Object.fromEntries(ais.map((id, k) => [id, cards.slice(2 * k, 2 * k + 2)])) };
    const game = await playScriptedHands(store, { hands: [{ hero: 'BTN', holes, board: [...FLOP_TURN, river], script }] });
    const posted = [];
    const worker = silentWorker();
    worker.postMessage = (message) => { posted.push(message); if (message.type === 'start') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } })); };
    const { service } = lab(t, { store, createWorker: () => worker, readHand: async (gameId, handNo) => ({ replay: game.replays[handNo - 1] }) });
    const listed = await service.hand({ gameId: game.gameId, handNo: 1 });
    const turn = listed.decisions.find((row) => row.street === 'turn');
    const spot = await service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: turn.decisionId, tree: 'light' }, () => {});
    await service.solve({ spotId: spot.spotId });
    const { id, ...start } = posted.find((message) => message.type === 'start');
    const text = JSON.stringify(start);
    for (const card of [...cards, river]) assert.equal(text.includes(`"${card}"`), false, `${card} does not reach the child`);
    started.push(start);
  }
  assert.deepEqual(started[0], started[1]);
});

test('#360: a hand\'s decisions are listed one at a time, and whatever else the listener has to do gets a turn between two', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
  const game = await playScriptedHands(store, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  const readHand = async () => ({ replay: game.replays[0] });
  // Each turn the listing gives away is held until the test lets it go, and another request is answered meanwhile.
  const turns = [];
  let service;
  // How many chart reads were made by each turn given away: a row's own work is done before its turn, not all at once.
  const reads = [];
  const readsAtTurn = [];
  const chart = (spotKey) => { reads.push(spotKey); return labChart(spotKey); };
  const yieldTurn = () => new Promise((resolve) => { readsAtTurn.push(reads.length); turns.push(resolve); });
  ({ service } = lab(t, { store, readHand, yieldTurn, chart }));
  // Each wait for a turn is bounded, and a listing that fails ends it (its failure is then what the test reports).
  const nextTurn = async (done) => {
    const deadline = Date.now() + 20_000;
    while (turns.length === 0 && !done()) {
      assert.ok(Date.now() < deadline, 'no turn was given away');
      await new Promise((resolve) => { setImmediate(resolve); });
    }
  };
  let listed = null;
  let failed = null;
  const listing = service.hand({ gameId: game.gameId, handNo: 1 }).then((answer) => { listed = answer; }, (error) => { failed = error; });
  const answered = [];
  for (let k = 0; ; k += 1) {
    await nextTurn(() => listed !== null || failed !== null);
    if (failed) throw failed;
    if (listed !== null) break;
    assert.ok(k < 10, 'the listing gives a turn per decision');
    answered.push((await service.gate()).locked);
    turns.shift()();
  }
  await listing;
  assert.deepEqual(answered, [false, false, false], 'three decisions, and a request answered after each');
  // The flop row (not solvable) reads no chart; the turn row's ranges are read after the first turn, not before it.
  assert.equal(readsAtTurn[0], 0, `${readsAtTurn[0]} chart reads before the first turn`);
  assert.ok(readsAtTurn[1] > 0, 'the turn row read its charts');
  assert.deepEqual(listed.decisions, replayDecisions(game.replays[0], labChart), 'the same rows as the list made at once');
  // Closing the lab while a list is under way ends it with the lab's own refusal.
  let lateDone = false;
  const late = service.hand({ gameId: game.gameId, handNo: 1 });
  late.then(() => { lateDone = true; }, () => { lateDone = true; });
  await nextTurn(() => lateDone);
  assert.equal(lateDone, false, 'the second listing ended before its first turn');
  await service.dispose();
  turns.shift()();
  // Bounded: a listing that went on after the close would wait for a turn nobody gives.
  assert.equal(await Promise.race([codeOf(late), sleep(5_000).then(() => 'still listing')]), 'LAB_NOT_FOUND');
});

test('#360: a listing whose turn fails after its first row answers with that failure, never with the rows made so far', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const game = await playScriptedHands(store, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  let given = 0;
  const yieldTurn = async () => { given += 1; if (given === 2) throw Object.assign(new Error('the listener went away'), { code: 'SOME_TURN_FAILURE' }); };
  const { service } = lab(t, { store, readHand: async () => ({ replay: game.replays[0] }), yieldTurn });
  assert.equal(await codeOf(service.hand({ gameId: game.gameId, handNo: 1 })), 'SOME_TURN_FAILURE');
  assert.equal(given, 2);
});

test('the service proves it still owns its store before content leaves', async (t) => {
  let owned = true;
  const { service } = lab(t, { proof: () => { if (!owned) throw Object.assign(new Error('lost'), { code: 'STUDY_IDENTITY_MISMATCH' }); } });
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  owned = false;
  const sink = collector();
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [] }, sink.send)), 'STUDY_IDENTITY_MISMATCH');
  assert.equal(await codeOf(service.spot(RIVER, sink.send)), 'STUDY_IDENTITY_MISMATCH');
  assert.equal(sink.sent.length, 0);
});

test('the store is proved to be ours at every try, with the lock in hand: ownership lost while waiting stops the answer', async (t) => {
  const store = createOwnedTempDir('lab-service');
  let owned = true;
  let proofs = 0;
  let tries = 0;
  const heldAtProof = [];
  // The first try finds the drill lock busy; the store changes hands while the request waits for its next try.
  const gate = (dir, options) => { tries += 1; if (tries === 1) { owned = false; throw Object.assign(new Error('busy'), { code: 'LOCKED' }); } return labGate(dir, options); };
  const proof = () => { proofs += 1; heldAtProof.push(fs.existsSync(training(store, 'drill.lock.d'))); if (!owned) throw Object.assign(new Error('lost'), { code: 'SOME_OWNERSHIP_ERROR' }); };
  const { service } = lab(t, { store, gate, proof, limits: { ...LAB_LIMITS, lockRetryMs: 5 } });
  const sink = collector();
  assert.equal(await codeOf(service.spot(RIVER, sink.send)), 'SOME_OWNERSHIP_ERROR', 'the proof\'s own error, whatever its code');
  assert.deepEqual([tries, proofs, sink.sent.length, ledgerRows(store).length, recent(store).length], [2, 1, 0, 0, 0], 'the try that got the lock proved, failed, and wrote nothing');
  // With the store still ours, the same wait ends in an answer; the proof runs once, on the try that got the lock.
  owned = true;
  tries = 0;
  proofs = 0;
  const kept = (dir, options) => { tries += 1; if (tries <= 2) throw Object.assign(new Error('busy'), { code: 'LOCKED' }); return labGate(dir, options); };
  const { service: steady } = lab(t, { store, gate: kept, proof, limits: { ...LAB_LIMITS, lockRetryMs: 5 } });
  await steady.spot(RIVER, sink.send);
  assert.deepEqual([tries, proofs, sink.sent.length], [3, 1, 1]);
  assert.ok(heldAtProof.every(Boolean), 'every proof was made with the drill lock held');
});

test('nothing runs between the ownership proof and the answer leaving, not even a microtask', async (t) => {
  const store = createOwnedTempDir('lab-service');
  let owned = true;
  // The proof succeeds, and ownership is lost in the very next microtask.
  const proof = () => { if (!owned) throw Object.assign(new Error('lost'), { code: 'STUDY_IDENTITY_MISMATCH' }); queueMicrotask(() => { owned = false; }); };
  const { service } = lab(t, { store, proof });
  let ownedAtSend = null;
  let rowsAtSend = null;
  await service.spot(RIVER, () => { ownedAtSend = owned; rowsAtSend = ledgerRows(store).length; });
  assert.deepEqual([ownedAtSend, rowsAtSend], [true, 2], 'recorded and sent on the proof\'s own call stack');
  assert.equal(owned, false);
  assert.equal(await codeOf(service.spot(RIVER, () => {})), 'STUDY_IDENTITY_MISMATCH');
  // A proof that answers later cannot be made inside the lock: it is refused, not awaited.
  const { service: slow } = lab(t, { store: createOwnedTempDir('lab-service'), proof: async () => {} });
  const sink = collector();
  assert.equal(await codeOf(slow.spot(RIVER, sink.send)), 'LAB_FAILED');
  assert.equal(sink.sent.length, 0);
});

test('spots are kept in a bounded table: an old one expires', async (t) => {
  const { service } = lab(t, { limits: { ...LAB_LIMITS, spots: 2 } });
  const ids = [];
  for (const board of [['Ks', '9d', '4c', '7h', '2s'], ['Qs', '8d', '3c', '7h', '2s'], ['Js', '8d', '3c', '6h', '2s']]) ids.push((await service.spot({ ...RIVER, board }, () => {})).spotId);
  assert.equal(await codeOf(service.solve({ spotId: ids[0] })), 'LAB_NOT_FOUND');
  assert.equal((await service.solve({ spotId: ids[2] })).state, 'running');
});

test('a view is timed after the drill lock was taken, never before an answer written while the lab waited', async (t) => {
  const store = createOwnedTempDir('lab-service');
  // The clock moves while the release waits for the lock: the recorded time is the one read inside it.
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const gate = (dir, options) => { clock += 90_000; return labGate(dir, options); };
  const heldAtRead = [];
  const { service } = lab(t, { store, gate, now: () => { heldAtRead.push(fs.existsSync(training(store, 'drill.lock.d'))); return clock; } });
  await service.spot(RIVER, () => {});
  assert.ok(heldAtRead.length >= 1 && heldAtRead.every(Boolean), 'the clock is read with the drill lock in hand, not on the way to it');
  assert.deepEqual([...new Set(ledgerRows(store).map((row) => row.at))], ['2026-12-01T00:01:30.000Z']);
  assert.deepEqual([...new Set(recent(store).map((row) => row.at))], ['2026-12-01T00:01:30.000Z']);
});

test('a client that hung up gets nothing, and nothing is recorded as shown to it', async (t) => {
  const { store, service } = lab(t);
  const gone = Object.assign(() => { throw new Error('must not be sent'); }, { gone: () => true });
  assert.equal(await codeOf(service.spot(RIVER, gone)), 'CLIENT_GONE');
  assert.deepEqual(ledgerRows(store), []);
  assert.deepEqual(recent(store), []);
  // The spot table did not take an entry for it either: a later spot still gets the first slot's worth of room.
  const made = await service.spot(RIVER, () => {});
  assert.match(made.spotId, /^[0-9a-f]{24}$/);
  assert.equal(ledgerRows(store).length, 2);
});

test('a release that fails after the record does not make the next one write the ledger again', async (t) => {
  const { store, service } = lab(t);
  let fail = true;
  const flaky = () => { if (fail) { fail = false; throw Object.assign(new Error('socket'), { code: 'EPIPE' }); } };
  assert.equal(await codeOf(service.spot(RIVER, flaky)), 'LAB_RECORD_FAILED');
  assert.equal(ledgerRows(store).length, 2, 'the views were recorded before the hand-over failed');
  await service.spot(RIVER, () => {});
  assert.equal(ledgerRows(store).length, 2, 'the record stands: the same views are not written twice');
});

test('workers never overlap: the idle stop, a replacement and a start all wait for the old worker to be gone', async (t) => {
  // A worker whose termination takes a while and that answers its start by hand.
  const made = [];
  const spawn = () => {
    const worker = silentWorker();
    worker.alive = true;
    worker.postMessage = (message) => {
      worker.posted.push(message);
      if (message.type === 'start') queueMicrotask(() => { worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } }); worker.emit('message', { event: 'done', status: { iteration: 5, revision: 5, running: false, target: 5 } }); });
    };
    worker.terminate = async () => { worker.terminated += 1; await sleep(40); worker.alive = false; };
    made.push(worker);
    assert.equal(made.filter((other) => other.alive).length, 1, 'no second worker while one is alive');
    return worker;
  };
  const { service } = lab(t, { createWorker: spawn, limits: { ...LAB_LIMITS, idleMs: 30 } });
  const first = await service.spot(RIVER, () => {});
  const second = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  const a = await service.solve({ spotId: first.spotId });
  await sleep(45);
  // The idle stop has begun and is still terminating the first worker: a new solve waits for it.
  const b = await service.solve({ spotId: second.spotId });
  assert.equal(made.length, 2);
  assert.equal(made[0].alive, false);
  assert.throws(() => service.status(a.solveId), (error) => error.code === 'LAB_NOT_FOUND');
  // A replacement the caller agreed to waits the same way.
  const c = await service.solve({ spotId: first.spotId, replace: b.solveId });
  assert.equal(made.length, 3);
  assert.deepEqual(made.map((worker) => worker.alive), [false, false, true]);
  assert.notEqual(c.solveId, b.solveId);
});

test('closing the lab while a solve is still starting terminates that worker too', async (t) => {
  const worker = silentWorker();
  const { service } = lab(t, { createWorker: () => worker, limits: { ...LAB_LIMITS, replyMs: 60_000 } });
  const spot = await service.spot(RIVER, () => {});
  const starting = codeOf(service.solve({ spotId: spot.spotId }));
  await sleep(10);
  assert.equal(worker.posted.length, 1, 'the start was sent and never answered');
  await service.dispose();
  assert.equal(worker.terminated, 1);
  assert.equal(await starting, 'LAB_FAILED');
});

test('asking for more when the solver cannot take the request leaves the solve as it was', async (t) => {
  const worker = silentWorker();
  let answerMore = false;
  worker.postMessage = (message) => {
    worker.posted.push(message);
    const reply = (result) => queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result }));
    if (message.type === 'start') { reply({ status: { iteration: 0, revision: 0, running: true, target: 5 } }); queueMicrotask(() => worker.emit('message', { event: 'done', status: { iteration: 5, revision: 5, running: false, target: 5, stopped: 'stopped' } })); }
    if (message.type === 'more' && answerMore) reply({ status: { iteration: 5, revision: 5, running: true, target: message.target } });
  };
  const { service } = lab(t, { createWorker: () => worker, limits: { ...LAB_LIMITS, pending: 1, replyMs: 60_000 } });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 5 });
  await sleep(5);
  assert.equal(service.status(started.solveId).state, 'done');
  // One question is waiting, so the queue is full: asking for more is refused and the state stays "done".
  const waiting = codeOf(service.node({ solveId: started.solveId, path: [] }, () => {}));
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId, iterations: 50 })), 'LAB_BUSY');
  assert.equal(service.status(started.solveId).state, 'done');
  assert.equal(service.status(started.solveId).running, false);
  // The same target again continues a solve that stopped short of nothing here (5 of 5): no request is sent.
  const sent = worker.posted.length;
  assert.equal((await service.solve({ spotId: spot.spotId, iterations: 5 })).state, 'done');
  assert.equal(worker.posted.length, sent);
  worker.emit('exit', 1);
  assert.equal(await waiting, 'LAB_FAILED');
  void answerMore;
});

test('a solve that was stopped short continues to the same target when asked again', async (t) => {
  const { service } = lab(t);
  const spot = await service.spot(TURN, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 300 });
  await service.stop(started.solveId);
  let progress = service.status(started.solveId);
  for (let k = 0; progress.state === 'running'; k += 1) { assert.ok(k < 2000); await sleep(15); progress = service.status(started.solveId); }
  assert.equal(progress.stopped, 'stopped');
  const short = progress.iteration;
  assert.ok(short < 300);
  const again = await service.solve({ spotId: spot.spotId, iterations: short + 3 });
  assert.equal(again.solveId, started.solveId);
  assert.equal(again.state, 'running');
  progress = service.status(started.solveId);
  for (let k = 0; progress.state === 'running'; k += 1) { assert.ok(k < 2000); await sleep(15); progress = service.status(started.solveId); }
  assert.ok(progress.iteration > short && progress.iteration <= short + 3, `${short} -> ${progress.iteration}`);
});

test('the gate answers "ask again" when the drill lock is busy, and names a store failure as such', async (t) => {
  let fail = 'LOCKED';
  const gate = async () => { throw Object.assign(new Error(fail), { code: fail }); };
  const { service } = lab(t, { gate });
  assert.deepEqual(await service.gate(), { locked: false, retry: true });
  fail = 'EACCES';
  assert.equal(await codeOf(service.gate()), 'EACCES');
  assert.equal(await codeOf(service.spot(RIVER, () => {})), 'LAB_RECORD_FAILED');
  fail = 'LOCKED';
  assert.equal(await codeOf(service.spot(RIVER, () => {})), 'LOCKED');
});

test('a solve can be stopped early: what it has is readable, and it continues to its target when asked again', async (t) => {
  const { service } = lab(t);
  const spot = await service.spot(TURN, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 50 });
  assert.equal(started.iteration, 0, 'the start is acknowledged before any iteration ran');
  await service.stop(started.solveId);
  let progress = service.status(started.solveId);
  for (let k = 0; progress.state === 'running'; k += 1) { assert.ok(k < 2000); await sleep(10); progress = service.status(started.solveId); }
  assert.deepEqual([progress.state, progress.stopped], ['done', 'stopped']);
  assert.ok(progress.iteration < 50);
  assert.equal(progress.measuredAt, progress.iteration === 0 ? null : progress.iteration, 'the gap reported is the gap of the strategy that stands');
  const again = await solved(service, spot.spotId, { iterations: progress.iteration + 3 });
  assert.equal(again.solveId, started.solveId);
  assert.equal(again.iteration, progress.iteration + 3);
  assert.equal(again.measuredAt, again.iteration);
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [], revision: again.revision }, () => {})), null);
});

test('the job\'s state machine: stopped before its first iteration it has nothing to read, and it goes on when asked', async () => {
  const { createLabJob, createLabSolve } = await import('../tools/lab-solver-job.js');
  const { fakeWorkers } = await import('./helpers/fake-solver-worker.mjs');
  const { presetSpot } = await import('../training/solver/presets.js');
  const spec = normalizeSpec(presetSpot(RIVER, labChart).spec);
  const posted = [];
  const pauses = [];
  const makeSolve = (given, resources) => createLabSolve(given, { ...resources, createWorker: fakeWorkers().createWorker });
  const worker = createLabJob({ makeSolve, post: (message) => posted.push(message), pause: () => new Promise((resolve) => pauses.push(resolve)) });
  const reply = (id) => posted.find((message) => message.id === id);
  const until = async (seen) => { for (let k = 0; !seen(); k += 1) { assert.ok(k < 5000); await new Promise((resolve) => setImmediate(resolve)); } };
  const ended = (count) => until(() => posted.filter((message) => message.event === 'done').length === count);
  const step = async () => { await until(() => pauses.length > 0); pauses.shift()(); };
  worker.handle({ id: 1, type: 'start', spec, target: 3, goal: 0, deadlineMs: 60_000 });
  await until(() => reply(1));
  assert.deepEqual([reply(1).ok, reply(1).result.status.iteration, reply(1).result.status.running], [true, 0, true]);
  // The solve waits at its first pause: stop it there.
  worker.handle({ id: 2, type: 'node', path: [] });
  assert.deepEqual([reply(2).ok, reply(2).code], [false, 'LAB_NOT_READY']);
  worker.handle({ id: 3, type: 'stop' });
  await step();
  await ended(1);
  const done = posted.find((message) => message.event === 'done');
  assert.deepEqual([done.status.iteration, done.status.stopped, done.status.running, done.status.exploitabilityBb, done.status.measuredAt], [0, 'stopped', false, null, null]);
  worker.handle({ id: 4, type: 'node', path: [] });
  assert.equal(reply(4).code, 'LAB_NOT_READY', 'no iteration, no strategy');
  // Asked for the same target again, it goes on from where it stood.
  worker.handle({ id: 5, type: 'more', target: 3, deadlineMs: 60_000 });
  assert.equal(reply(5).result.status.running, true);
  for (let k = 0; k < 3; k += 1) await step();
  await ended(2);
  const finished = posted.filter((message) => message.event === 'done').at(-1);
  assert.deepEqual([finished.status.iteration, finished.status.revision, finished.status.stopped, finished.status.measuredAt], [3, 3, 'target', 3]);
  worker.handle({ id: 6, type: 'node', path: [], revision: 3 });
  assert.equal(reply(6).ok, true);
  worker.handle({ id: 7, type: 'node', path: [], revision: 2 });
  assert.equal(reply(7).code, 'LAB_STALE');
  worker.handle({ id: 8, type: 'grade', path: [], side: 0, hand: ['Ah', 'Kh'], action: 0, revision: 3 });
  assert.equal(reply(8).result.grade.band, null, 'three iterations are not a finished solve: no band');
  worker.handle({ id: 9, type: 'nonsense' });
  assert.equal(reply(9).code, 'LAB_SPEC_INVALID');
  worker.handle({ id: 10, type: 'start', spec, target: 3, goal: 0, deadlineMs: 60_000 });
  assert.equal(reply(10).code, 'LAB_BUSY', 'one job, one solve');
  // A spot that cannot be built fails its start and leaves the job empty.
  const bare = createLabJob({ makeSolve, post: (message) => posted.push(message), pause: () => new Promise(() => {}) });
  bare.handle({ id: 11, type: 'start', spec: { ...spec, ranges: [{ KK: 1 }, { KK: 1 }], board: ['Ks', 'Kh', 'Kd', '2c', '3d'] }, target: 3, goal: 0, deadlineMs: 1 });
  await until(() => reply(11));
  assert.equal(reply(11).code, 'SOLVER_RANGE_EMPTY');
  bare.handle({ id: 12, type: 'status' });
  assert.equal(reply(12).code, 'LAB_NOT_FOUND');
});

test('a solve that goes quiet past its deadline is stopped from outside, whatever is polling it', async (t) => {
  const worker = silentWorker();
  worker.postMessage = (message) => { worker.posted.push(message); if (message.type === 'start') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } })); };
  const { service } = lab(t, { createWorker: () => worker, limits: { ...LAB_LIMITS, deadlineMs: 30, runGraceMs: 30 } });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId });
  for (let k = 0; k < 20; k += 1) { await sleep(10); try { service.status(started.solveId); } catch { /* gone */ } }
  assert.equal(worker.terminated, 1);
  assert.equal(service.status(started.solveId).state, 'failed');
});

test('a solve taken on again that goes quiet is stopped from outside too: its run is watched as a new one', async (t) => {
  // The kernel has no timer of its own (tools/lab-solver-job.js): what ends a run that never ends is this watchdog.
  const worker = silentWorker();
  worker.postMessage = (message) => {
    worker.posted.push(message);
    if (message.type === 'start') {
      queueMicrotask(() => {
        worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true, target: 5 } } });
        worker.emit('message', { event: 'done', status: { iteration: 5, revision: 5, running: false, target: 5 } });
      });
    }
    if (message.type === 'more') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 5, revision: 5, running: true, target: 10 } } }));
  };
  const { service } = lab(t, { createWorker: () => worker, limits: { ...LAB_LIMITS, deadlineMs: 30, runGraceMs: 30 } });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 5 });
  for (let k = 0; k < 100 && service.status(started.solveId).state !== 'done'; k += 1) await sleep(5);
  assert.equal(service.status(started.solveId).state, 'done');
  // Far past its first run's deadline and grace: a finished solve is not stopped.
  await sleep(150);
  assert.deepEqual([worker.terminated, service.status(started.solveId).state], [0, 'done']);
  const more = await service.solve({ spotId: spot.spotId, iterations: 10 });
  assert.equal(more.solveId, started.solveId);
  for (let k = 0; k < 20; k += 1) { await sleep(10); try { service.status(started.solveId); } catch { /* gone */ } }
  assert.equal(worker.terminated, 1);
  assert.equal(service.status(started.solveId).state, 'failed');
});

test('the live solve can be continued however many spots were made since, and solve requests do not pile up', async (t) => {
  const worker = silentWorker();
  let starts = [];
  worker.postMessage = (message) => { worker.posted.push(message); if (message.type === 'start') starts.push(message.id); };
  const answer = (id) => { worker.emit('message', { id, ok: true, result: { status: { iteration: 0, revision: 0, running: true, target: 5 } } }); worker.emit('message', { event: 'done', status: { iteration: 5, revision: 5, running: false, target: 5 } }); };
  const { service } = lab(t, { createWorker: () => worker, limits: { ...LAB_LIMITS, spots: 2, queued: 2, replyMs: 60_000 } });
  const first = await service.spot(RIVER, () => {});
  const starting = service.solve({ spotId: first.spotId, iterations: 5 });
  await sleep(5);
  // While the start is unanswered, requests wait their turn; beyond the bound they are refused.
  const second = codeOf(service.solve({ spotId: first.spotId, iterations: 5 }));
  assert.equal(await codeOf(service.solve({ spotId: first.spotId, iterations: 5 })), 'LAB_BUSY');
  answer(starts[0]);
  const a = await starting;
  assert.equal(await second, null);
  for (const board of [['Qs', '8d', '3c', '7h', '2s'], ['Js', '8d', '3c', '6h', '2s'], ['Ts', '8d', '3c', '6h', '2s']]) await service.spot({ ...RIVER, board }, () => {});
  assert.equal(await codeOf(service.solve({ spotId: 'c'.repeat(24) })), 'LAB_NOT_FOUND', 'an evicted spot is gone');
  assert.equal((await service.solve({ spotId: first.spotId, iterations: 5 })).solveId, a.solveId, 'the live solve\'s own spot is not');
});

test('#445: the cores are asked of the system once, as the service is made, and nothing waits for the answer: a solve that comes first takes the formula\'s count, and closing aborts the lookup', async (t) => {
  // The formula's count on a machine of 16 logical cores and on one of 4 (6 threads and 1): the second is CI's (r5,
  // astra: with one thread, a game changes nothing a solve is told).
  for (const logical of [16, 4]) {
    const parallelism = t.mock.method(os, 'availableParallelism', () => logical);
    const formula = solverThreads();
    assert.equal(formula, logical === 16 ? 6 : 1);
    const asked = [];
    let answer;
    const worker = silentWorker();
    worker.postMessage = (message) => {
      worker.posted.push(message);
      if (message.type === 'start') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true, target: 400 } } }));
    };
    const notices = () => worker.posted.filter((message) => message.type === 'threads').map((message) => message.active);
    let playing = false;
    const { service } = lab(t, { createWorker: () => worker, playing: () => playing, limits: { ...LAB_LIMITS, gameEveryMs: 0 },
      threads: ({ signal }) => { asked.push(signal); return new Promise((resolve) => { answer = resolve; }); } });
    assert.equal(asked.length, 1, 'asked as the service is made');
    const spot = await service.spot(RIVER, () => {});
    const first = await service.solve({ spotId: spot.spotId, iterations: 400 });
    // The answer, another count, does not change the solve under way (r4, both seats): a game, then none, tells it its
    // own count back. What it heard is what it was told.
    const later = formula + 3;
    answer(later);
    await sleep(0);
    const status = { iteration: 1, revision: 1, running: true, target: 400 };
    for (const game of [true, false]) {
      playing = game;
      worker.emit('message', { event: 'progress', status, notices: notices().length });
      await sleep(0);
    }
    assert.deepEqual(notices(), formula > 1 ? [1, formula] : [], `${logical} logical cores`);
    const other = await service.spot(TURN, () => {});
    await service.solve({ spotId: other.spotId, iterations: 400, replace: first.solveId });
    const starts = worker.posted.filter((message) => message.type === 'start').map(({ workers, active }) => [workers, active]);
    assert.deepEqual(starts, [[formula, formula], [later, later]]);
    assert.equal(asked.length, 1, 'once');
    assert.equal(asked[0].aborted, false);
    await service.dispose();
    assert.equal(asked[0].aborted, true, 'aborted as it closes');
    parallelism.mock.restore();
  }
});

test('#445: a lookup of the cores that never answers holds nothing: the start goes out at once, its reply deadline runs from it, and closing during it fails the solve, as main\'s did', async (t) => {
  // r3, astra: the start's own deadline (replyMs) is not pushed back by the lookup, and closing meanwhile is the start's
  // failure (LAB_FAILED), not LAB_NOT_FOUND.
  for (const ending of ['deadline', 'close']) {
    const worker = silentWorker();
    let lookup = null;
    const { service } = lab(t, { createWorker: () => worker, threads: ({ signal }) => { lookup = signal; return new Promise(() => {}); }, limits: { ...LAB_LIMITS, replyMs: ending === 'deadline' ? 100 : 60_000 } });
    const spot = await service.spot(RIVER, () => {});
    const from = performance.now();
    const starting = codeOf(service.solve({ spotId: spot.spotId, iterations: 400 }));
    for (let k = 0; k < 100 && !worker.posted.length; k += 1) await sleep(1);
    assert.deepEqual(worker.posted.map(({ type, workers }) => [type, workers]), [['start', solverThreads()]], ending);
    assert.equal(lookup.aborted, false, ending);
    if (ending === 'close') { await service.dispose(); assert.equal(lookup.aborted, true, 'a lookup still unanswered is aborted as the service closes'); }
    assert.equal(await starting, 'LAB_FAILED', ending);
    if (ending === 'deadline') assert.ok(performance.now() - from < 1000, `${ending}: failed ${(performance.now() - from).toFixed(0)} ms on`);
    assert.equal(worker.terminated, 1, ending);
  }
});

test('closing is one operation for every caller', async (t) => {
  const { service } = lab(t);
  const spot = await service.spot(TURN, () => {});
  await service.solve({ spotId: spot.spotId, iterations: 400 });
  const closings = [service.dispose(), service.dispose(), service.dispose()];
  assert.equal(closings[0], closings[1]);
  await Promise.all(closings);
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId })), 'LAB_NOT_FOUND');
});

test('the work of a solve is not this process\'s: it goes on answering, and its processor time is its own', async (t) => {
  const { service } = lab(t);
  const spot = await service.spot(TURN, () => {});
  await solved(service, spot.spotId, { iterations: 1 });
  const used = process.cpuUsage();
  const done = await solved(service, spot.spotId, { iterations: 41 });
  const { user, system } = process.cpuUsage(used);
  assert.equal(done.iteration, 41);
  // Every iteration of this spot is tens of milliseconds of some processor; this process only asks how far it is.
  assert.ok((user + system) / 1000 < done.elapsedMs / 2, `${(user + system) / 1000} ms of this process in a solve of ${done.elapsedMs} ms`);
});

test('a game of the store is played: a solve starts on one thread, goes back to all of them when it ends, and says so once', async (t) => {
  // A worker that answers every request and reports progress when told to. What it is told has no id, and no answer.
  const posted = [];
  let heard = 0;
  const worker = new EventEmitter();
  const status = { iteration: 1, revision: 1, running: true, target: 400 };
  worker.postMessage = (message) => { posted.push(message); if (message.type === 'threads') heard += 1; if (message.id !== undefined) queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status } })); };
  worker.terminate = async () => {};
  worker.unref = () => {};
  const store = createOwnedTempDir('lab-service');
  const lock = path.join(store, 'loop.lock.d');
  const { service } = lab(t, { store, createWorker: () => worker, threads: () => 4, memory: () => 123, limits: { ...LAB_LIMITS, gameEveryMs: 0 } });
  // It says how many threads notices it heard with each progress event, as the child does: every one it was posted.
  const progress = async () => { worker.emit('message', { event: 'progress', status, notices: heard }); await sleep(0); };
  const asked = () => posted.splice(0).map(({ type, workers, active, maxBytes }) => [type, workers, active, maxBytes]);
  fs.mkdirSync(lock);
  const spot = await service.spot(TURN, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 400 });
  // All a solve is given: the spot in its normal form (nothing of a hand, a store or a seat) and how far to go.
  assert.deepEqual(Object.keys(posted[0]).sort(), ['active', 'deadlineMs', 'goal', 'id', 'maxBytes', 'spec', 'target', 'type', 'workers']);
  assert.deepEqual(posted[0].spec, normalizeSpec(posted[0].spec));
  assert.deepEqual(asked(), [['start', 4, 1, 123]]);
  await progress();
  assert.deepEqual(asked(), [], 'nothing changed');
  fs.rmdirSync(lock);
  for (let k = 0; k < 3; k += 1) await progress();
  assert.deepEqual(asked(), [['threads', undefined, 4, undefined]]);
  fs.mkdirSync(lock);
  for (let k = 0; k < 3; k += 1) await progress();
  assert.deepEqual(asked(), [['threads', undefined, 1, undefined]]);
  // A solve that has stopped looks again when it goes on.
  worker.emit('message', { event: 'done', status: { ...status, running: false, iteration: 400, revision: 400 } });
  fs.rmdirSync(lock);
  await service.solve({ spotId: spot.spotId, iterations: 500 });
  assert.deepEqual(asked(), [['threads', undefined, 4, undefined], ['more', undefined, undefined, undefined]]);
  assert.equal(service.status(started.solveId).state, 'running');
  // It takes no place among the questions: with all but one taken, a request to go on has the last one.
  worker.emit('message', { event: 'done', status: { ...status, running: false, iteration: 500, revision: 500 } });
  const answer = worker.postMessage;
  worker.postMessage = (message) => { if (message.type !== 'node') answer(message); };
  const waiting = Array.from({ length: LAB_LIMITS.pending - 1 }, () => codeOf(service.node({ solveId: started.solveId, path: [] }, () => {})));
  fs.mkdirSync(lock);
  assert.equal((await service.solve({ spotId: spot.spotId, iterations: 600 })).state, 'running');
  assert.deepEqual(asked(), [['threads', undefined, 1, undefined], ['more', undefined, undefined, undefined]]);
  // With every place taken, a request to go on is refused and tells nothing, though the game has ended: what is posted
  // to the worker stays within its places, a notice for each.
  waiting.push(codeOf(service.node({ solveId: started.solveId, path: [] }, () => {})));
  fs.rmdirSync(lock);
  assert.equal(await codeOf(service.solve({ spotId: spot.spotId, iterations: 700 })), 'LAB_BUSY');
  assert.deepEqual(asked(), [], 'refused for want of a place: no notice');
  await service.dispose();
  assert.deepEqual(new Set(await Promise.all(waiting)), new Set(['LAB_FAILED']));
});

// d10 (both seats): progress read late, while the worker reads nothing, comes from before any notice it was sent, and a
// game that starts and ends between two such reads would tell it twice, and so on. The worker says how many notices it
// heard with each progress event; from progress the lab tells another only once every one it sent was heard. So for a
// worker that reads nothing, what waits from progress is one notice at most (the write queue's bound counts that one).
test('#445: a worker that hears no notice is told one from progress at most, however often a game starts and ends, and the next once it heard it', async (t) => {
  const posted = [];
  const worker = new EventEmitter();
  const status = { iteration: 1, revision: 1, running: true, target: 400 };
  worker.postMessage = (message) => { posted.push(message); if (message.id !== undefined) queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status } })); };
  worker.terminate = async () => {};
  worker.unref = () => {};
  const store = createOwnedTempDir('lab-service');
  const lock = path.join(store, 'loop.lock.d');
  const { service } = lab(t, { store, createWorker: () => worker, threads: () => 4, memory: () => 123, limits: { ...LAB_LIMITS, gameEveryMs: 0 } });
  // Progress it said before it stopped reading: it had heard none of the notices.
  const progress = async (notices) => { worker.emit('message', { event: 'progress', status, notices }); await sleep(0); };
  const notices = () => posted.splice(0).filter((message) => message.type === 'threads').map((message) => message.active);
  const spot = await service.spot(TURN, () => {});
  await service.solve({ spotId: spot.spotId, iterations: 400 });
  assert.deepEqual(notices(), []);
  for (let k = 0; k < 10; k += 1) {
    if (k % 2 === 0) fs.mkdirSync(lock); else fs.rmdirSync(lock);
    await progress(0);
  }
  assert.deepEqual(notices(), [1], 'one, then nothing while it is unread');
  // It heard that one (the game is over by now): the next progress tells the change.
  await progress(1);
  assert.deepEqual(notices(), [4]);
  await progress(1);
  fs.mkdirSync(lock);
  await progress(1);
  assert.deepEqual(notices(), [], 'the last is unread');
  await progress(2);
  assert.deepEqual(notices(), [1]);
});

// r1 (sol): a notice whose post throws was never sent. Counted, the worker could never catch up with it, and no notice
// from progress would follow, whatever games start and end.
test('#445: a notice that could not be posted is not counted, and the next change is told', async (t) => {
  const posted = [];
  let refuse = 1;
  const worker = new EventEmitter();
  const status = { iteration: 1, revision: 1, running: true, target: 400 };
  worker.postMessage = (message) => {
    if (message.type === 'threads' && refuse > 0) { refuse -= 1; throw new Error('injected: could not be posted'); }
    posted.push(message);
    if (message.id !== undefined) queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status } }));
  };
  worker.terminate = async () => {};
  worker.unref = () => {};
  const store = createOwnedTempDir('lab-service');
  const lock = path.join(store, 'loop.lock.d');
  const { service } = lab(t, { store, createWorker: () => worker, threads: () => 4, memory: () => 123, limits: { ...LAB_LIMITS, gameEveryMs: 0 } });
  const progress = async (notices) => { worker.emit('message', { event: 'progress', status, notices }); await sleep(0); };
  const notices = () => posted.splice(0).filter((message) => message.type === 'threads').map((message) => message.active);
  const spot = await service.spot(TURN, () => {});
  await service.solve({ spotId: spot.spotId, iterations: 400 });
  fs.mkdirSync(lock);
  await progress(0);
  assert.deepEqual(notices(), [], 'the one refused');
  // The worker heard none, and none was sent: the change is told again.
  await progress(0);
  assert.deepEqual(notices(), [1]);
  fs.rmdirSync(lock);
  await progress(1);
  assert.deepEqual(notices(), [4]);
});

test('#445: notices the worker has not said it heard stay within the places for questions, even when the requests they went with could not be posted', async (t) => {
  // A request to go on that cannot be posted gives its place back, and the notice before it was sent all the same.
  const posted = [];
  const worker = new EventEmitter();
  worker.postMessage = (message) => {
    if (message.type === 'more') throw new Error('injected: could not be posted');
    posted.push(message);
    if (message.type === 'start') {
      queueMicrotask(() => {
        worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true, target: 5 } } });
        worker.emit('message', { event: 'done', status: { iteration: 5, revision: 5, running: false, target: 5 } });
      });
    }
  };
  worker.terminate = async () => {};
  worker.unref = () => {};
  let playing = false;
  const { service } = lab(t, { createWorker: () => worker, threads: () => 4, memory: () => 123, playing: () => playing });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 5 });
  for (let k = 0; k < 100 && service.status(started.solveId).state !== 'done'; k += 1) await sleep(5);
  const codes = new Set();
  for (let k = 0; k < 40; k += 1) {
    playing = !playing;
    try { await service.solve({ spotId: spot.spotId, iterations: 10 + k }); codes.add('taken'); } catch (error) { codes.add(error.code); }
  }
  assert.deepEqual([...codes], ['LAB_FAILED']);
  // As many as the places for questions, and one from progress (the write queue's bound, test/lab-solver-process.test.js).
  assert.equal(posted.filter((message) => message.type === 'threads').length, LAB_LIMITS.pending + 1, 'notices sent, none heard');
  assert.equal(service.status(started.solveId).state, 'done');
});

test('#445: a worker that says with its answers how many notices it heard is told every change, however many requests to go on were answered (or refused) without progress', async (t) => {
  // Each run ends before it says any progress: only its answers say what it heard. Refused, the answer says it too (r3,
  // sol: a service that read the count from answers taken only would stop telling after nine).
  for (const refused of [false, true]) {
    let heard = 0;
    const posted = [];
    const worker = new EventEmitter();
    const done = (target) => ({ iteration: target, revision: target, running: false, target });
    worker.postMessage = (message) => {
      posted.push(message);
      if (message.type === 'threads') { heard += 1; return; }
      const target = message.target ?? 5;
      if (refused && message.type === 'more') { queueMicrotask(() => { worker.emit('message', { id: message.id, ok: false, code: 'LAB_NOT_READY', notices: heard }); }); return; }
      queueMicrotask(() => { worker.emit('message', { id: message.id, ok: true, result: { status: { ...done(target), running: true } }, notices: heard }); });
      // The end of the run, once its answer was read.
      setTimeout(() => { worker.emit('message', { event: 'done', status: done(target) }); }, 5);
    };
    worker.terminate = async () => {};
    worker.unref = () => {};
    let playing = false;
    const { service } = lab(t, { createWorker: () => worker, threads: () => 4, memory: () => 123, playing: () => playing });
    const spot = await service.spot(RIVER, () => {});
    const started = await service.solve({ spotId: spot.spotId, iterations: 5 });
    const ended = async () => { for (let k = 0; k < 100 && service.status(started.solveId).state !== 'done'; k += 1) await sleep(5); };
    const changes = 3 * LAB_LIMITS.pending;
    for (let k = 1; k <= changes; k += 1) {
      await ended();
      playing = !playing;
      try { await service.solve({ spotId: spot.spotId, iterations: 5 + k }); } catch (error) { assert.equal(refused && error.code, 'LAB_NOT_READY'); }
    }
    await ended();
    assert.equal(service.status(started.solveId).state, 'done');
    // None at the start (it is told its threads with the request), then one with each change: a game, then none, and so on.
    assert.deepEqual(posted.filter((message) => message.type === 'threads').map((message) => message.active), Array.from({ length: changes }, (_, k) => (k % 2 ? 4 : 1)), refused ? 'refused' : 'taken');
  }
});

test('#445: the job itself says with its answers how many notices it heard: a service on it is told every change, its runs over before any progress', async (t) => {
  // r3, astra: the job's own answers (tools/lab-solver-job.js), not a stand-in's. Its clock stands still: no progress.
  const { createLabJob, createLabSolve } = await import('../tools/lab-solver-job.js');
  const { fakeWorkers } = await import('./helpers/fake-solver-worker.mjs');
  const sent = [];
  const events = [];
  const worker = new EventEmitter();
  const makeSolve = (given, resources) => createLabSolve(given, { ...resources, createWorker: fakeWorkers().createWorker });
  const job = createLabJob({ makeSolve, now: () => 0, post: (message) => {
    if (message.event) events.push(message.event);
    queueMicrotask(() => { worker.emit('message', structuredClone(message)); });
  } });
  worker.postMessage = (message) => { if (message.type === 'threads') sent.push(message.active); job.handle(structuredClone(message)); };
  worker.terminate = async () => {};
  worker.unref = () => {};
  let playing = false;
  const { service } = lab(t, { createWorker: () => worker, threads: () => 4, playing: () => playing });
  const spot = await service.spot(RIVER, () => {});
  const shown = [await solved(service, spot.spotId, { iterations: 2 })];
  const changes = 3 * LAB_LIMITS.pending;
  for (let k = 1; k <= changes; k += 1) {
    playing = !playing;
    shown.push(await solved(service, spot.spotId, { iterations: 2 + k }));
  }
  assert.equal(events.includes('progress'), false, 'no progress was said');
  assert.deepEqual(sent, Array.from({ length: changes }, (_, k) => (k % 2 ? 4 : 1)));
  // What the service shows, with notices heard (r5, astra): neither count is in a status, a solve or a node.
  const { solveId, revision } = shown.at(-1);
  shown.push(service.status(solveId));
  await service.node({ solveId, path: [], revision }, (payload) => shown.push(payload));
  assert.equal(shown.length, changes + 3);
  assert.equal(/"(notices|heard)"/.test(JSON.stringify(shown)), false, JSON.stringify(shown).slice(0, 300));
});

test('#445: while a solve runs, whether a game is under way is looked at once when it starts and on progress no more often than every so often', async (t) => {
  const worker = new EventEmitter();
  const status = { iteration: 1, revision: 1, running: true, target: 400 };
  worker.postMessage = (message) => { if (message.id !== undefined) queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status } })); };
  worker.terminate = async () => {};
  worker.unref = () => {};
  let looks = 0;
  const { service } = lab(t, { createWorker: () => worker, threads: () => 4, memory: () => 123, playing: () => { looks += 1; return false; }, limits: { ...LAB_LIMITS, gameEveryMs: 80 } });
  // No notice is sent (the game never starts): it has heard none.
  const progress = async () => { worker.emit('message', { event: 'progress', status, notices: 0 }); await sleep(0); };
  const spot = await service.spot(TURN, () => {});
  await service.solve({ spotId: spot.spotId, iterations: 400 });
  assert.equal(looks, 1);
  for (let k = 0; k < 3; k += 1) await progress();
  assert.equal(looks, 1, 'not before the time is up');
  await sleep(100);
  await progress();
  await progress();
  assert.equal(looks, 2, 'then once');
});

test('a worker that goes on and is done before anybody looked is done: what it says is taken in its order', async (t) => {
  const worker = new EventEmitter();
  const at = (iteration, running) => ({ iteration, revision: iteration, running, target: 400 });
  const asked = [];
  worker.postMessage = ({ id, type }) => {
    asked.push(type);
    // Both read at once, from the child's pipe: told a turn apart.
    if (type === 'start') inTurns(worker, [{ id, ok: true, result: { status: at(0, true) } }, { event: 'done', status: at(5, false) }]);
    if (type === 'more') inTurns(worker, [{ id, ok: true, result: { status: at(5, true) } }, { event: 'done', status: at(9, false) }]);
    if (type === 'node') inTurns(worker, [{ id, ok: true, result: { node: { type: 'end' }, status: at(9, false) } }]);
  };
  worker.terminate = async () => {};
  worker.unref = () => {};
  const { service } = lab(t, { createWorker: () => worker, playing: () => false });
  const spot = await service.spot(RIVER, () => {});
  const first = await service.solve({ spotId: spot.spotId, iterations: 5 });
  assert.deepEqual([first.state, first.iteration], ['running', 0], 'the answer is what the worker had when it answered');
  await sleep(5);
  assert.deepEqual([service.status(first.solveId).state, service.status(first.solveId).iteration], ['done', 5]);
  const more = await service.solve({ spotId: spot.spotId, iterations: 9 });
  assert.deepEqual([more.state, more.iteration, more.running], ['running', 5, true]);
  await sleep(5);
  assert.deepEqual([service.status(more.solveId).state, service.status(more.solveId).iteration, service.status(more.solveId).running], ['done', 9, false]);
  const got = collector();
  await service.node({ solveId: more.solveId, path: [], revision: 9 }, got.send);
  assert.equal(got.sent.length, 1);
  assert.deepEqual(asked, ['start', 'more', 'node']);
});

test('a solve that was taken and then failed before anybody looked is known by its id, and is a failed one', async (t) => {
  const at = { iteration: 0, revision: 0, running: true, target: 5, stopped: null };
  const ends = {
    'it says so': { event: 'failed', code: 'SOLVER_INTERNAL', status: { ...at, running: false, stopped: 'failed' } },
    'it is gone': 'exit',
  };
  for (const [label, end] of Object.entries(ends)) for (const type of ['start', 'more']) {
    const worker = new EventEmitter();
    worker.postMessage = ({ id, type: asked }) => inTurns(worker, [{ id, ok: true, result: { status: at } }, asked === type ? end : { event: 'done', status: { ...at, running: false, iteration: 5, revision: 5 } }]);
    worker.terminate = async () => {};
    worker.unref = () => {};
    const { service } = lab(t, { createWorker: () => worker, playing: () => false });
    const spot = await service.spot(RIVER, () => {});
    let taken = await service.solve({ spotId: spot.spotId, iterations: 5 });
    if (type === 'more') { await sleep(5); taken = await service.solve({ spotId: spot.spotId, iterations: 9 }); }
    assert.deepEqual([taken.state, taken.iteration], ['running', 0], `${type}, ${label}`);
    await sleep(5);
    assert.equal(service.status(taken.solveId).state, 'failed', `${type}, ${label}`);
    assert.equal(await codeOf(service.node({ solveId: taken.solveId, path: [] }, () => {})), 'LAB_FAILED', `${type}, ${label}`);
  }
});

test('the spot of a solve that failed is known until another one is solved, however many were made since: its worker stays until then', async (t) => {
  // Its worker gone after it said so, the solve is one that stopped (as main's was): its spot is a spot like any other.
  for (const gone of [false, true]) {
    const asks = [];
    const workers = [];
    const createWorker = () => {
      const worker = silentWorker();
      workers.push(worker);
      worker.postMessage = ({ id, type }) => asks.push(type) && inTurns(worker, [{ id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } }, { event: 'failed', code: 'SOLVER_TOO_LARGE' }, ...(gone ? ['exit'] : [])]);
      return worker;
    };
    const { service } = lab(t, { createWorker });
    const { spotId } = await service.spot(RIVER, () => {});
    const { solveId } = await service.solve({ spotId });
    await sleep(5);
    assert.equal(service.status(solveId).state, 'failed');
    // Nothing more is asked of its worker, and the reason told stays.
    for (const asked of [() => service.node({ solveId, path: [] }, () => {}), () => service.deal({ solveId }, () => {}), () => service.grade({ solveId, path: [], side: 0, hand: ['Ah', 'Ac'], action: 0 }, () => {}), () => service.stop(solveId)]) assert.equal(await codeOf(asked()), gone ? 'LAB_FAILED' : 'LAB_TOO_LARGE', String(gone));
    assert.deepEqual([asks.length, workers[0].terminated], [1, gone ? 1 : 0], String(gone));
    for (let k = 0; k <= LAB_LIMITS.spots; k += 1) await service.spot(RIVER, () => {});
    assert.equal(await codeOf(service.spotRanges({ spotId }, () => {})), gone ? 'LAB_NOT_FOUND' : null, String(gone));
    if (gone) continue;
    const again = await service.solve({ spotId });
    assert.deepEqual([again.spotId, again.solveId === solveId, workers[0].terminated], [spotId, false, 1]);
  }
});

test('#445: a solve retired while an answer waits at the gate lets nothing out, though its state stays done', async (t) => {
  const store = createOwnedTempDir('lab-service');
  let hold = null;
  const gate = async (dir, options) => { if (hold) await hold(); return labGate(dir, options); };
  const createWorker = () => scriptedWorker({ hold: (message) => (message.type === 'node' ? new Promise(() => {}) : null) });
  const { service } = lab(t, { store, gate, createWorker, limits: { ...LAB_LIMITS, replyMs: 40 } });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId });
  await sleep(5);
  const { question } = await service.deal({ solveId: started.solveId }, () => {});
  // Another tab's question goes unanswered while the answer waits: the solve is retired, its last state a finished one.
  hold = async () => { hold = null; assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [] }, () => {})), 'LAB_FAILED'); };
  const sink = collector();
  assert.equal(await codeOf(service.answer({ questionId: question.questionId, action: 0 }, sink.send)), 'LAB_NOT_FOUND');
  assert.deepEqual([hold, sink.sent.length, trainerRows(store).length, service.status(started.solveId).state], [null, 0, 0, 'failed']);
});

test('a solver that cannot be made throws what its constructor threw, as main\'s did, over HTTP too, and leaves every place for the next requests', async (t) => {
  // r4, astra: main let the error of `createWorker()` through, and the route answered it as an internal error (500
  // ERROR); a service that turned it into LAB_FAILED answered 500 LAB_FAILED. r5, astra: as many failures in a row as
  // there are places for solve requests, then a solve: none of them kept its place.
  let calls = 0;
  const thrown = Object.assign(new Error('injected'), { code: 'ERR_WORKER_INIT_FAILED' });
  const fails = LAB_LIMITS.queued;
  const { service } = lab(t, { createWorker: () => { calls += 1; if (calls <= fails) throw thrown; return startLabSolver(); } });
  const spot = await service.spot(RIVER, () => {});
  await assert.rejects(service.solve({ spotId: spot.spotId, iterations: 5 }), (error) => error === thrown);
  const TOKEN = 'lab-service-http';
  const handle = await startDrillServer({ storeDir: createOwnedTempDir('lab-service'), token: TOKEN, labService: service });
  t.after(() => handle.close());
  const answers = [];
  for (let k = 1; k < fails; k += 1) {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/solve`, { method: 'POST',
      headers: { 'x-drill-token': TOKEN, 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify({ spotId: spot.spotId, iterations: 5 }) });
    answers.push([response.status, await response.json()]);
  }
  assert.deepEqual(answers, Array.from({ length: fails - 1 }, () => [500, { ok: false, code: 'ERROR' }]));
  assert.equal(calls, fails);
  assert.equal((await solved(service, spot.spotId, { iterations: 5 })).state, 'done');
});

test('a lab with a finished solve does not keep its process alive', async () => {
  const { spawnSync } = await import('node:child_process');
  const store = createOwnedTempDir('lab-service-exit');
  const script = `
    import { createLabService } from ${JSON.stringify(new URL('../tools/lab-service.js', import.meta.url).href)};
    const service = createLabService({ storeDir: ${JSON.stringify(store)} });
    // The worker and the lab's timers do not hold the event loop (in the study service the listener does): this
    // script holds it itself while it works, and lets go at the end.
    const busy = setInterval(() => {}, 1000);
    const spot = await service.spot(${JSON.stringify(RIVER)}, () => {});
    let progress = await service.solve({ spotId: spot.spotId, iterations: 20 });
    while (progress.state === 'running') { await new Promise((resolve) => setTimeout(resolve, 10)); progress = service.status(progress.solveId); }
    await service.node({ solveId: progress.solveId, path: [] }, () => {});
    console.log('solved', progress.state);
    clearInterval(busy);
    // No dispose: with the script's own timer gone, nothing of the lab keeps the process from ending.
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.signal, null, 'the process ended by itself, not by the timeout');
  assert.match(child.stdout, /solved done/);
});

test('the drill lock held by a request of this process is waited for without stopping that request', async (t) => {
  const { service, store: dir } = lab(t, { limits: { ...LAB_LIMITS, lockRetryMs: 10, lockRetries: 200 } });
  let released = 0;
  // The holder needs the event loop (a timer) to let go: a gate that waited in place would never see it released.
  const holding = withDrillLock(dir, async () => { await sleep(80); released = Date.now(); });
  await sleep(5);
  const sink = collector();
  const spot = await service.spot(RIVER, sink.send);
  assert.ok(released > 0, 'the content left after the holder was done');
  assert.equal(sink.sent.length, 1);
  assert.equal(typeof spot.spotId, 'string');
  await holding;
  // A holder that never lets go: the request gives up with LOCKED, and the poll says "ask again".
  const { service: impatient, store: other } = lab(t, { limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 3 } });
  let free;
  const stuck = withDrillLock(other, () => new Promise((resolve) => { free = resolve; }));
  await sleep(5);
  const before = Date.now();
  assert.equal(await codeOf(impatient.spot(RIVER, () => {})), 'LOCKED');
  assert.deepEqual(await impatient.gate(), { locked: false, retry: true });
  assert.ok(Date.now() - before < 1500, 'neither waited in place for the lock');
  free();
  await stuck;
  assert.deepEqual(await impatient.gate(), { locked: false });
});

test('the drill lock of another process: never waited for in place, taken over at once when its owner died', async (t) => {
  const { spawn } = await import('node:child_process');
  const { service, store: dir } = lab(t, { limits: { ...LAB_LIMITS, lockRetryMs: 20, lockRetries: 100 } });
  const holder = (body) => {
    const script = `
      import { withDrillLock } from ${JSON.stringify(new URL('../tools/drill-cli.js', import.meta.url).href)};
      await withDrillLock(${JSON.stringify(dir)}, async () => { console.log('held'); ${body} });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
    const held = new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('exit', () => reject(new Error('the holder ended early'))); });
    const ended = new Promise((resolve) => child.once('exit', resolve));
    return { child, held, ended };
  };
  const live = holder('await new Promise((resolve) => setTimeout(resolve, 600));');
  await live.held;
  // While the other process holds the lock, this process's event loop keeps turning: a timer that should fire every
  // 10 ms is never late by anything like the three seconds a wait in place would take, with several requests waiting.
  let last = performance.now();
  let worst = 0;
  let beats = 0;
  let pending = 3;
  let beatsWhilePending = 0;
  const beat = setInterval(() => { const at = performance.now(); worst = Math.max(worst, at - last); last = at; beats += 1; if (pending > 0) beatsWhilePending += 1; }, 10);
  const sinks = [collector(), collector(), collector()];
  const waited = performance.now();
  await Promise.all(sinks.map((sink, k) => service.spot({ ...RIVER, board: [['Ks', '9d', '4c', '7h', '2s'], ['Qs', '8d', '3c', '7h', '2s'], ['Js', '8d', '3c', '6h', '2s']][k] }, sink.send).finally(() => { pending -= 1; })));
  const took = performance.now() - waited;
  clearInterval(beat);
  assert.deepEqual(sinks.map((sink) => sink.sent.length), [1, 1, 1]);
  assert.ok(took > 150, `the requests really waited for the other process (${took.toFixed(0)} ms)`);
  assert.ok(beatsWhilePending >= 5, `the timer kept firing while they waited: ${beatsWhilePending} of ${beats} beats`);
  assert.ok(worst < 400, `the listener was never held up: worst gap ${worst.toFixed(0)} ms`);
  await live.ended;
  // An owner that dies holding the lock leaves the lock behind: one try takes it over, no retry needed.
  const dead = holder('process.exit(0);');
  await dead.held.catch(() => {});
  await dead.ended;
  assert.equal(fs.existsSync(training(dir, 'drill.lock.d')), true, 'the dead owner left its lock');
  const { service: second } = lab(t, { store: dir, limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 0 } });
  const after = collector();
  assert.equal(await codeOf(second.spot({ ...RIVER, board: ['Ts', '8d', '3c', '6h', '2s'] }, after.send)), null);
  assert.equal(after.sent.length, 1);
});

test('content of the revision that stood does not leave once the solver was asked to go on, before it said so', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const worker = silentWorker();
  const finished = { iteration: 10, revision: 10, target: 10, running: false, stopped: 'target' };
  const asked = {};
  worker.postMessage = (message) => {
    worker.posted.push(message);
    asked[message.type] = message.id;
    if (message.type === 'start') queueMicrotask(() => { worker.emit('message', { id: message.id, ok: true, result: { status: { ...finished, iteration: 0, revision: 0, running: true } } }); worker.emit('message', { event: 'done', status: finished }); });
    // The node is answered from revision 10; "more" is taken by the worker, whose acknowledgement is on its way.
    if (message.type === 'node') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { node: { kind: 'decision' }, status: finished } }));
  };
  let hold = null;
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const gate = async (dir, options) => { if (hold) await hold(); return labGate(dir, options); };
  const { service } = lab(t, { store, gate, createWorker: () => worker, now: () => clock });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId, iterations: 10 });
  await sleep(5);
  assert.equal(service.status(started.solveId).state, 'done');
  // Two hours on: a release now would write the ledger and the recent view again, so "nothing recorded" below is
  // the refusal's doing and not the throttle's.
  clock += 2 * 60 * 60_000;
  const rows = ledgerRows(store).length;
  const stamps = JSON.stringify(recent(store));
  let continuing;
  // The node answer is held at the gate; meanwhile the solve is asked to go on (the request is posted, unanswered).
  hold = async () => { hold = null; continuing = service.solve({ spotId: spot.spotId, iterations: 20 }); continuing.catch(() => {}); await sleep(5); assert.equal(typeof asked.more, 'number'); };
  const sink = collector();
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [], revision: 10 }, sink.send)), 'LAB_STALE');
  assert.deepEqual([sink.sent.length, ledgerRows(store).length, JSON.stringify(recent(store)) === stamps], [0, rows, true], 'nothing sent, nothing recorded');
  // The worker turns the request down: the finished solve is what it was, and its content can be read again.
  worker.emit('message', { id: asked.more, ok: false, code: 'LAB_BUSY' });
  assert.equal(await codeOf(continuing), 'LAB_BUSY');
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [], revision: 10 }, sink.send)), null);
  assert.equal(sink.sent.length, 1);
  assert.equal(ledgerRows(store).length, rows + 2, 'and this release, two hours after the last record, did write');
});

test('a solver whose termination cannot be confirmed stays owned: nothing is spawned beside it, and closing says so', async (t) => {
  const workers = [];
  const spawn = () => {
    const worker = silentWorker();
    worker.stubborn = workers.length === 0;
    worker.terminate = async () => { worker.terminated += 1; if (worker.stubborn) throw new Error('terminate failed'); };
    worker.postMessage = (message) => { worker.posted.push(message); if (message.type === 'start') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } })); };
    workers.push(worker);
    return worker;
  };
  const store = createOwnedTempDir('lab-service');
  const service = createLabService({ storeDir: store, createWorker: spawn });
  const first = await service.spot(RIVER, () => {});
  const second = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  const a = await service.solve({ spotId: first.spotId });
  assert.equal(await codeOf(service.solve({ spotId: second.spotId, replace: a.solveId })), 'LAB_STUCK');
  assert.deepEqual([workers.length, workers[0].terminated], [1, 1], 'no second worker while the first may still be alive');
  assert.equal(await codeOf(service.solve({ spotId: second.spotId })), 'LAB_STUCK');
  assert.deepEqual([workers.length, workers[0].terminated], [1, 2], 'the next request tries the termination again');
  // Once the exit is seen, the lab can spawn again.
  workers[0].emit('exit', 1);
  assert.equal((await service.solve({ spotId: second.spotId })).state, 'running');
  assert.equal(workers.length, 2);
  // Closing with a worker that will not go is reported, not passed over.
  workers[1].stubborn = true;
  assert.equal(await codeOf(service.dispose()), 'LAB_FAILED');
  assert.equal(workers[1].terminated >= 1, true);
  // The failure is not kept: once the worker is seen to exit, closing again succeeds.
  workers[1].emit('exit', 1);
  assert.equal(await codeOf(service.dispose()), null);
});

test('a termination that throws on the spot is tried again by the next request', async () => {
  const workers = [];
  const spawn = () => {
    const worker = silentWorker();
    worker.failures = workers.length === 0 ? 1 : 0;
    // Not a rejected promise: a throw from the call itself.
    worker.terminate = () => { worker.terminated += 1; if (worker.failures > 0) { worker.failures -= 1; throw new Error('terminate threw'); } return Promise.resolve(); };
    worker.postMessage = (message) => { worker.posted.push(message); if (message.type === 'start') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } })); };
    workers.push(worker);
    return worker;
  };
  const service = createLabService({ storeDir: createOwnedTempDir('lab-service'), createWorker: spawn });
  const first = await service.spot(RIVER, () => {});
  const second = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  const a = await service.solve({ spotId: first.spotId });
  assert.equal(await codeOf(service.solve({ spotId: second.spotId, replace: a.solveId })), 'LAB_STUCK');
  assert.deepEqual([workers.length, workers[0].terminated], [1, 1]);
  // The second attempt is really made, and succeeds: the lab spawns again.
  assert.equal((await service.solve({ spotId: second.spotId })).state, 'running');
  assert.deepEqual([workers.length, workers[0].terminated], [2, 2]);
  assert.equal(await codeOf(service.dispose()), null);
});

test('sessions written by the drill itself: an ordinary run passes, a measurement run blocks until its last answer, an empty one never blocks', async (t) => {
  const { service, store } = lab(t);
  const shown = async () => codeOf(service.spot(RIVER, () => {}));
  const answerOne = async (started) => {
    const next = await nextQuestion(store);
    if (next.done) return false;
    await answerQuestion(store, { action: 'fold', sessionId: started.sessionId, questionId: next.question.questionId, attemptNo: next.attemptNo });
    return true;
  };
  assert.equal(await shown(), null, 'no session at all');
  // Ordinary practice, before and after an answer.
  const practice = await startDrill(store, { mode: 'free', seed: 'lab-1', idempotencyKey: 'lab-free' });
  assert.equal(await shown(), null);
  assert.equal(await answerOne(practice), true);
  assert.equal(await shown(), null);
  // An assessment: closed from its start to the answer to its last question.
  const assessment = await startDrill(store, { mode: 'assessment', seed: 'lab-2', idempotencyKey: 'lab-assessment' });
  assert.ok(assessment.queue.length >= 2, `an assessment of ${assessment.queue.length} questions`);
  assert.equal(await shown(), 'GRID_LOCKED');
  for (let answered = 1; answered < assessment.queue.length; answered += 1) {
    assert.equal(await answerOne(assessment), true);
    if (answered === 1 || answered === assessment.queue.length - 1) assert.equal(await shown(), 'GRID_LOCKED', `after ${answered} of ${assessment.queue.length}`);
  }
  assert.equal(await answerOne(assessment), true);
  assert.equal((await nextQuestion(store)).done, true);
  assert.equal(await shown(), null, 'the run the drill reports as done is done for the lab too');
  // A measurement run with no question in it (a transfer run on a store with nothing to transfer) is done at once.
  const fresh = lab(t);
  const transfer = await startDrill(fresh.store, { mode: 'transfer', seed: 'lab-3', idempotencyKey: 'lab-transfer' });
  assert.deepEqual([transfer.queue.length, transfer.studyRun, (await nextQuestion(fresh.store)).done], [0, null, true], 'the drill writes an empty run without a study run, and reports it done');
  assert.equal(await codeOf(fresh.service.spot(RIVER, () => {})), null);
  // Empty runs of every schema, each put to the drill's own reader first: what the drill reads as a finished session
  // the lab lets through, what the drill refuses the lab keeps closed.
  const written = readJson(training(fresh.store, 'drill-session.json'));
  const { assistanceContractVersion, ...second } = written;
  const { sourceIdentity, studyRun, ...first } = second;
  const boards = [['Qs', '8d', '3c', '7h', '2s'], ['Js', '8d', '3c', '6h', '2s'], ['Ts', '8d', '3c', '6h', '2s'], ['9s', '8d', '3c', '6h', '2s']];
  let n = 0;
  // What the drill's own reader says of the record: true when it reads it as a finished session, otherwise the code it refuses it with.
  const drillReads = async () => { try { return (await nextQuestion(fresh.store)).done === true; } catch (error) { return error.code ?? String(error); } };
  const judged = async (session) => { writeSession(fresh.store, session); const sink = collector(); const drill = await drillReads(); n += 1;
    return { drill, lab: await codeOf(fresh.service.spot({ ...RIVER, board: boards[n % boards.length] }, sink.send)), sent: sink.sent.length }; };
  for (const [label, session] of [['schema 3', written], ['schema 2', { ...second, schemaVersion: 2 }], ['schema 1', { ...first, schemaVersion: 1 }], ['schema 3 assessment', { ...written, mode: 'assessment' }]]) {
    assert.deepEqual(await judged(session), { drill: true, lab: null, sent: 1 }, label);
  }
  for (const [label, session] of [
    ['a study run that says it had questions', { ...written, studyRun: { id: 'x', mode: 'transfer', total: 10, index: 0, startedAt: '2026-12-01T00:00:00.000Z' } }],
    ['no study-run field in schema 3', { ...written, studyRun: undefined }],
    ['schema 1 assessment (that schema had none)', { ...first, schemaVersion: 1, mode: 'assessment' }],
    ['schema 1 with later fields', { ...written, schemaVersion: 1 }],
    ['no source identity', { ...written, sourceIdentity: undefined }],
    ['schema 3 without its assistance contract', { ...second, schemaVersion: 3 }],
    ['an unknown schema', { ...written, schemaVersion: 9 }],
    ['no session id', { ...written, sessionId: undefined }],
    ['a bare record', { mode: 'assessment', queue: [], index: 0, answers: [], studyRun: null, pending: null }],
  ]) {
    const verdict = await judged(session);
    assert.ok(['PENDING_UNRESOLVED', 'SOURCE_CHANGED'].includes(verdict.drill), `${label}: the drill refuses the record as a session (${verdict.drill}), not by accident`);
    assert.deepEqual([verdict.lab, verdict.sent], ['GRID_LOCKED', 0], label);
  }
});

test('a termination that never answers does not hold the lab for ever: an exit that is seen settles it, and so does time', async () => {
  const make = (limits) => {
    const workers = [];
    const spawn = () => {
      const worker = silentWorker();
      worker.terminate = () => { worker.terminated += 1; return new Promise(() => {}); };
      worker.postMessage = (message) => { worker.posted.push(message); if (message.type === 'start') queueMicrotask(() => worker.emit('message', { id: message.id, ok: true, result: { status: { iteration: 0, revision: 0, running: true } } })); };
      workers.push(worker);
      return worker;
    };
    return { workers, service: createLabService({ storeDir: createOwnedTempDir('lab-service'), createWorker: spawn, limits: { ...LAB_LIMITS, ...limits } }) };
  };
  // The exit is seen while terminate() is still pending: closing completes.
  const seen = make({ terminateMs: 60_000 });
  const spot = await seen.service.spot(RIVER, () => {});
  await seen.service.solve({ spotId: spot.spotId });
  const closing = seen.service.dispose();
  await sleep(10);
  const exitedAt = Date.now();
  seen.workers[0].emit('exit', 1);
  assert.equal(await codeOf(closing), null);
  assert.ok(Date.now() - exitedAt < 1000, 'at the exit, not at the end of the minute the termination was given');
  // No exit and no answer: after the bound the worker counts as not confirmed gone, and closing says so.
  const silent = make({ terminateMs: 40 });
  const other = await silent.service.spot(RIVER, () => {});
  await silent.service.solve({ spotId: other.spotId });
  const before = Date.now();
  assert.equal(await codeOf(silent.service.dispose()), 'LAB_FAILED');
  assert.ok(Date.now() - before < 2000);
  assert.equal(silent.workers[0].terminated, 1, 'asked, and waited for, once: the end of the study service waits for this');
  // Closing while a solve is being replaced and another waits its turn: still one wait, and no worker after it.
  const queued = make({ terminateMs: 300 });
  const held = await queued.service.spot(RIVER, () => {});
  const next = await queued.service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  const { solveId } = await queued.service.solve({ spotId: held.spotId });
  const waiting = [1, 2].map(() => codeOf(queued.service.solve({ spotId: next.spotId, replace: solveId })));
  await sleep(0);
  assert.equal(await codeOf(queued.service.dispose()), 'LAB_FAILED');
  assert.deepEqual([queued.workers.length, queued.workers[0].terminated], [1, 1]);
  assert.deepEqual(await Promise.all(waiting), ['LAB_STUCK', 'LAB_NOT_FOUND']);
});

// ---- #364: the range editor ----------------------------------------------------------------------------------------

test('#364: an edit makes a spot of its own, through the gate, and the spot it came from stays as it was', async (t) => {
  // No goal: a solve runs to its target, so two solves can be brought to the same revision.
  const { store, service } = lab(t, { dealSeed: () => 3, limits: { ...LAB_LIMITS, goalShare: 0 } });
  assert.equal(service.presets().edit, true, 'the service offers the editor');
  const base = await service.spot(RIVER, () => {});
  const original = structuredClone(base.spec.ranges);
  const shown = collector();
  let lockHeld = null;
  const read = await service.spotRanges({ spotId: base.spotId }, (payload) => { lockHeld = fs.existsSync(training(store, 'drill.lock.d')); shown.send(payload); });
  assert.equal(lockHeld, true, 'the ranges are handed over with the drill lock held');
  assert.deepEqual(shown.sent, [read]);
  assert.deepEqual(read, { spotId: base.spotId, ranges: original, defaults: original });

  const sent = collector();
  const edited = await service.editSpot({ spotId: base.spotId, ranges: [{ AA: 1 }, original[1]] }, sent.send);
  assert.deepEqual(sent.sent, [edited]);
  assert.match(edited.spotId, /^[0-9a-f]{24}$/);
  assert.notEqual(edited.spotId, base.spotId);
  assert.deepEqual(edited.spec.ranges, [{ AA: 1 }, original[1]]);
  assert.deepEqual(edited.context.edited, [true, false]);
  assert.equal(edited.context.origin, 'preset');
  assert.deepEqual(edited.defaults, original);
  assert.deepEqual({ ...edited.spec, ranges: null }, { ...base.spec, ranges: null }, 'only the ranges differ');
  assert.notEqual(specDigest(edited.spec), specDigest(base.spec));
  assert.deepEqual((await service.spotRanges({ spotId: base.spotId }, () => {})).ranges, original, 'the spot it came from is unchanged');

  // An edit of the edited spot starts from the same defaults; back to them is the same content as the preset.
  const back = await service.editSpot({ spotId: edited.spotId, ranges: original }, () => {});
  assert.notEqual(back.spotId, base.spotId, 'every edit is a spot of its own');
  assert.deepEqual(back.context.edited, [false, false]);
  assert.deepEqual(back.defaults, original);
  assert.equal(specDigest(back.spec), specDigest(base.spec), 'the same normalized content has the same digest');
  assert.deepEqual((await service.spotRanges({ spotId: edited.spotId }, () => {})), { spotId: edited.spotId, ranges: [{ AA: 1 }, original[1]], defaults: original });

  // The edited spot is solved with its own ranges: the first player to act holds aces only.
  const done = await solved(service, edited.spotId, { iterations: 20 });
  assert.equal(done.revision, 20);
  const root = await service.node({ solveId: done.solveId, path: [] }, () => {});
  assert.equal(root.node.player, 0);
  assert.deepEqual(root.node.classes.map((row) => row.cls), ['AA']);
  const dealt = await service.deal({ solveId: done.solveId, side: 0 }, () => {});
  assert.equal(dealt.question.hand.every((card) => card[0] === 'A'), true);
  const graded = await service.grade({ solveId: done.solveId, path: dealt.question.path, side: 0, hand: dealt.question.hand, action: 0, revision: dealt.solve.revision }, () => {});
  assert.equal(graded.grade.comparable, true);
  // Replaced by the preset's solve, the edited solve's id is refused even at the same revision number.
  const replaced = await solved(service, base.spotId, { replace: done.solveId, iterations: 20 });
  assert.equal(replaced.revision, done.revision);
  assert.equal(await codeOf(service.node({ solveId: done.solveId, path: [], revision: done.revision }, () => {})), 'LAB_NOT_FOUND');
  assert.equal(await codeOf(service.grade({ solveId: done.solveId, path: dealt.question.path, side: 0, hand: dealt.question.hand, action: 0, revision: done.revision }, () => {})), 'LAB_NOT_FOUND');
});

test('#364: edits that cannot be solved, spots that are not edited and unknown spots are refused before anything is written or kept', async (t) => {
  // A table of two, both places taken, and a chart-view record due: a refusal that took a place in the table or
  // passed the gate would show.
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const { store, service } = lab(t, { now: () => clock, limits: { ...LAB_LIMITS, spots: 2 } });
  const river = await service.spot(RIVER, () => {});
  const turn = await service.spot({ ...TURN, flopLine: 'xx' }, () => {});
  clock += LAB_LIMITS.ledgerEveryMs;
  const rows = ledgerRows(store).length;
  const sink = collector();
  const all = Object.fromEntries(Object.keys(river.spec.ranges[0]).length ? [...new Set([...Object.keys(river.spec.ranges[0]), ...Object.keys(river.spec.ranges[1])])].map((cls) => [cls, 1]) : []);
  const full = (await import('../shared/poker-eval.js')).HAND_CLASSES.reduce((out, cls) => Object.assign(out, { [cls]: 1 }), {});
  assert.equal(Object.keys(all).length > 0, true);
  for (const [spotId, ranges, code] of [
    [river.spotId, [{}, river.spec.ranges[1]], 'LAB_RANGE_EMPTY'],
    [river.spotId, [{ KK: 1 }, { KK: 1 }], 'LAB_RANGE_EMPTY'],     // one pair of kings is on the board: no two hands of KK can be dealt together
    [turn.spotId, [full, full], 'LAB_TOO_LARGE'],                   // a turn with the standard sizes and every hand on both sides
    [river.spotId, [{ AA: 2 }, {}], 'LAB_SPEC_INVALID'],
    [river.spotId, [{ XX: 1 }, {}], 'LAB_SPEC_INVALID'],
    ['f'.repeat(24), [{ AA: 1 }, { KK: 1 }], 'LAB_NOT_FOUND'],
  ]) {
    assert.equal(await codeOf(service.editSpot({ spotId, ranges }, sink.send)), code, JSON.stringify(ranges).slice(0, 60));
  }
  assert.equal(await codeOf(service.spotRanges({ spotId: 'f'.repeat(24) }, sink.send)), 'LAB_NOT_FOUND');
  // A body that is not an object is refused as an omitted one is (a coded error, not a TypeError).
  assert.equal(await codeOf(service.editSpot(null, sink.send)), await codeOf(service.editSpot(undefined, sink.send)));
  assert.equal(await codeOf(service.editSpot(null, sink.send)), 'LAB_SPEC_INVALID');
  assert.equal(await codeOf(service.editSpot(7, sink.send)), 'LAB_SPEC_INVALID');
  assert.equal(await codeOf(service.spotRanges(null, sink.send)), await codeOf(service.spotRanges(undefined, sink.send)));
  assert.match(String(await codeOf(service.spotRanges(null, sink.send))), /^LAB_/);
  assert.equal(sink.sent.length, 0);
  assert.equal(ledgerRows(store).length, rows, 'a refused edit records nothing, though a record was due');
  // Neither refusal took a place in the table of two: both spots made above are still there. And a read that does
  // pass the gate is on record (the record was due all along).
  for (const spot of [river, turn]) assert.equal((await service.spotRanges({ spotId: spot.spotId }, () => {})).spotId, spot.spotId);
  assert.ok(ledgerRows(store).length > rows, 'the read that passed the gate is on record');
});

test('#364: what a caller in the same process passes or is handed cannot reach what the service keeps', async (t) => {
  const { service } = lab(t);
  const base = await service.spot(RIVER, () => {});
  const original = structuredClone(base.spec.ranges);
  // Handed objects are copies: changing them changes nothing kept.
  base.spec.ranges[0].AA = 0.5;
  base.spec.board[0] = '2c';
  base.spec.ranges = [{}, {}];
  base.context.positions = ['X', 'Y'];
  const read = await service.spotRanges({ spotId: base.spotId }, () => {});
  assert.deepEqual(read.ranges, original);
  read.defaults[0] = { AA: 1 };
  read.ranges[1].KK = 0;
  const edit = await service.editSpot({ spotId: base.spotId, ranges: [{ AA: 1 }, original[1]] }, () => {});
  assert.deepEqual(edit.defaults, original, 'the defaults are the kept ones');
  assert.deepEqual(edit.context.edited, [true, false]);
  edit.defaults[1] = {};
  edit.spec.ranges[0].KK = 1;
  // The edited spot itself, read again: what it was handed did not change it.
  assert.deepEqual((await service.spotRanges({ spotId: edit.spotId }, () => {})).ranges, [{ AA: 1 }, original[1]]);
  const again = await service.editSpot({ spotId: edit.spotId, ranges: [{ AA: 1 }, original[1]] }, () => {});
  assert.deepEqual(again.defaults, original);
  assert.deepEqual(again.spec.ranges, [{ AA: 1 }, original[1]]);
  assert.equal(again.spec.board[0], RIVER.board[0]);
  const done = await solved(service, again.spotId);
  assert.deepEqual((await service.node({ solveId: done.solveId, path: [] }, () => {})).node.classes.map((row) => row.cls), ['AA'], 'the solve uses the kept ranges');

  // Ranges given in the same process are read as plain data: an accessor is refused, never called.
  let called = 0;
  const getter = { get() { called += 1; return { AA: 1 }; }, enumerable: true, configurable: true };
  const withIndexGetter = [undefined, {}];
  Object.defineProperty(withIndexGetter, 0, getter);
  const weightGetter = {};
  Object.defineProperty(weightGetter, 'AA', { get() { called += 1; return 1; }, enumerable: true });
  const hiddenWeight = {};
  Object.defineProperty(hiddenWeight, 'AA', { value: 1, enumerable: false });
  const sparse = [];
  sparse[1] = {};
  const revoked = (target) => { const { proxy, revoke } = Proxy.revocable(target, {}); revoke(); return proxy; };
  const refused = [null, {}, [{}], [{}, {}, {}], sparse, withIndexGetter, [weightGetter, {}], [hiddenWeight, { KK: 1 }], [JSON.parse('{"__proto__":1,"AA":1}'), { KK: 1 }],
    [Object.create({ AA: 1 }), { KK: 1 }], [[], { KK: 1 }], [new Map(), { KK: 1 }], [{ [Symbol('x')]: 1, AA: 1 }, { KK: 1 }],
    // A key that is listed but has no property behind it.
    [new Proxy({}, { ownKeys: () => ['AA'], getOwnPropertyDescriptor: () => undefined }), { KK: 1 }],
    // Reading that throws by itself: a revoked proxy (as a range and as the pair), keys listed twice.
    [revoked({}), { KK: 1 }], revoked([{ AA: 1 }, { KK: 1 }]), [new Proxy({ AA: 1 }, { ownKeys: () => ['AA', 'AA'] }), { KK: 1 }],
    // A trap that throws something that is itself unreadable: a revoked proxy, an error whose code is an accessor
    // that throws (what was thrown is never looked at).
    [new Proxy({ AA: 1 }, { ownKeys: () => { throw revoked({}); } }), { KK: 1 }],
    [new Proxy({ AA: 1 }, { ownKeys: () => { const error = new Error('x'); Object.defineProperty(error, 'code', { get() { called += 1; throw new Error('code'); } }); throw error; } }), { KK: 1 }],
    // Three ranges whose `length`, asked through `get`, says two: the length is read as data (the trap is not asked).
    new Proxy([{ AA: 1 }, { KK: 1 }, { QQ: 1 }], { get: (target, key, receiver) => { if (key === 'length') { called += 1; return 2; } return Reflect.get(target, key, receiver); } }),
    // Proxies that report a pair through their descriptors: three ranges with the third hidden, a sparse array whose
    // fourth slot is there. And a range that is a proxy of a plain map.
    new Proxy([{ AA: 1 }, { KK: 1 }, { QQ: 1 }], { getOwnPropertyDescriptor: (target, key) => {
      called += 1;
      if (key === 'length') return { value: 2, writable: true, enumerable: false, configurable: false };
      return key === '2' ? undefined : Reflect.getOwnPropertyDescriptor(target, key);
    } }),
    (() => { const holes = [{ AA: 1 }, { KK: 1 }]; holes[3] = { QQ: 1 }; return new Proxy(holes, { getOwnPropertyDescriptor: (target, key) => { called += 1; return key === 'length' ? { value: 2, writable: true, enumerable: false, configurable: false } : Reflect.getOwnPropertyDescriptor(target, key); } }); })(),
    [new Proxy({ AA: 1 }, {}), { KK: 1 }]];
  for (const [index, ranges] of refused.entries()) {
    // (The message names the case by its place: turning the case into text would run its accessors.)
    assert.equal(await codeOf(service.editSpot({ spotId: base.spotId, ranges }, () => {})), 'LAB_SPEC_INVALID', `case ${index}`);
  }
  // The request itself is read the same way, on both editor routes: a revoked request, a field that is an accessor.
  const fieldGetter = (name, value) => Object.defineProperty({ spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }, name, { get() { called += 1; return value; }, enumerable: true });
  // A request that is a proxy whose descriptors hand back a value that is an accessor of its own.
  const disguised = (fields) => new Proxy(fields, { getOwnPropertyDescriptor: (target, key) => {
    called += 1;
    const value = Reflect.get(target, key);
    return { get value() { called += 1; return value; }, writable: true, enumerable: true, configurable: true };
  } });
  // (A callable proxy too: one around a function carrying the fields.)
  const callable = (fields) => new Proxy(Object.assign(function request() {}, fields), {});
  for (const [index, input] of [revoked({}), fieldGetter('spotId', base.spotId), fieldGetter('ranges', [{ AA: 1 }, { KK: 1 }]),
    disguised({ spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }), new Proxy({ spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }, {}),
    callable({ spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] })].entries()) {
    assert.equal(await codeOf(service.editSpot(input, () => {})), 'LAB_SPEC_INVALID', `editSpot request ${index}`);
  }
  for (const [index, input] of [revoked({}), fieldGetter('spotId', base.spotId), disguised({ spotId: base.spotId }), new Proxy({ spotId: base.spotId }, {}),
    callable({ spotId: base.spotId })].entries()) {
    assert.equal(await codeOf(service.spotRanges(input, () => {})), 'LAB_SPEC_INVALID', `spotRanges request ${index}`);
  }
  assert.equal(called, 0, 'no accessor was run');
  // A callable proxy is refused as a request, before any of it is looked at: not one of its traps runs (and so the
  // refusal is not one of the ranges' checks further on, which would give the same code).
  const reasonOf = async (promise) => { try { await promise; return null; } catch (error) { return [error.code, error.message]; } };
  let trapped = 0;
  const counting = (fields) => new Proxy(Object.assign(function request() {}, fields), Object.fromEntries(['get', 'has', 'ownKeys', 'getOwnPropertyDescriptor', 'getPrototypeOf', 'apply']
    .map((trap) => [trap, (...args) => { trapped += 1; return Reflect[trap](...args); }])));
  assert.deepEqual(await reasonOf(service.editSpot(counting({ spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }), () => {})), ['LAB_SPEC_INVALID', 'request'], 'editSpot');
  assert.deepEqual(await reasonOf(service.spotRanges(counting({ spotId: base.spotId }), () => {})), ['LAB_SPEC_INVALID', 'request'], 'spotRanges');
  assert.equal(trapped, 0, 'no trap of a callable proxy ran');
});

test('#364: the editor\'s reads and edits pass the gate of the spot they came from: blocked by a measurement run, on record once per interval', async (t) => {
  let clock = Date.parse('2026-12-01T00:00:00.000Z');
  const { store, service } = lab(t, { now: () => clock });
  const base = await service.spot({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN', street: 'river', flopLine: 'bet33-call', turnLine: 'xx',
    board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' }, () => {});
  const keys = ['6max-100bb-co-rfi-v3', '6max-100bb-btn-vs-co-open-v3', '6max-100bb-co-vs-btn-3bet-v3'];
  assert.deepEqual(ledgerRows(store).map((row) => row.spotKey), keys);
  clock += 30_000;
  await service.spotRanges({ spotId: base.spotId }, () => {});
  const edited = await service.editSpot({ spotId: base.spotId, ranges: [{ AA: 1, KK: 1 }, base.spec.ranges[1]] }, () => {});
  assert.equal(ledgerRows(store).length, 3, 'within the interval nothing is written');
  clock += LAB_LIMITS.ledgerEveryMs;
  await service.spotRanges({ spotId: base.spotId }, () => {});
  assert.deepEqual(ledgerRows(store).slice(3).map((row) => [row.spotKey, row.at]), keys.map((key) => [key, '2026-12-01T01:00:30.000Z']), 'the editor\'s read records all three charts');
  clock += LAB_LIMITS.ledgerEveryMs;
  await service.editSpot({ spotId: edited.spotId, ranges: [{ QQ: 1 }, base.spec.ranges[1]] }, () => {});
  assert.deepEqual(ledgerRows(store).slice(6).map((row) => row.spotKey), keys, 'an edit of an edited spot records the charts it came from');
  // Within the hour, a practice run that started meanwhile: the editor's next read records all three charts afresh;
  // read again under the same run, nothing new.
  clock += 5_000;
  writeSession(store, { sessionId: '22222222-2222-4222-8222-222222222222', mode: 'free', queue: [{}, {}], index: 0, answers: [], pending: null });
  await service.spotRanges({ spotId: base.spotId }, () => {});
  assert.deepEqual(ledgerRows(store).slice(9).map((row) => row.spotKey), keys, 'a run that started within the hour gets all three charts');
  clock += 5_000;
  await service.spotRanges({ spotId: edited.spotId }, () => {});
  assert.equal(ledgerRows(store).length, 12, 'the same run: nothing new');
  // A measurement run that opened after the spot was made: nothing of it leaves.
  writeSession(store, { sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null });
  const sink = collector();
  assert.equal(await codeOf(service.spotRanges({ spotId: base.spotId }, sink.send)), 'GRID_LOCKED');
  assert.equal(await codeOf(service.editSpot({ spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }, sink.send)), 'GRID_LOCKED');
  assert.equal(sink.sent.length, 0);
  assert.equal(ledgerRows(store).length, 12);
  // A client that hung up gets nothing and nothing is recorded for it.
  fs.rmSync(training(store, 'drill-session.json'));
  clock += LAB_LIMITS.ledgerEveryMs;
  const gone = Object.assign(() => { throw new Error('must not be sent'); }, { gone: () => true });
  assert.equal(await codeOf(service.spotRanges({ spotId: base.spotId }, gone)), 'CLIENT_GONE');
  assert.equal(await codeOf(service.editSpot({ spotId: base.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }, gone)), 'CLIENT_GONE');
  assert.equal(ledgerRows(store).length, 12);
});

test('#364: the spot of the live solve is edited after the spot table has let it go; an expired one is not, and a played hand\'s spot never is', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
  const game = await playScriptedHands(store, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  const { service } = lab(t, { store, readHand: async (gameId, handNo) => ({ replay: game.replays[handNo - 1] }), limits: { ...LAB_LIMITS, spots: 2 } });
  const listed = await service.hand({ gameId: game.gameId, handNo: 1 });
  const played = await service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: listed.decisions[2].decisionId, tree: 'light' }, () => {});
  assert.equal(await codeOf(service.spotRanges({ spotId: played.spotId }, () => {})), 'LAB_SPEC_INVALID');
  assert.equal(await codeOf(service.editSpot({ spotId: played.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }, () => {})), 'LAB_SPEC_INVALID');

  const base = await service.spot(RIVER, () => {});
  const done = await solved(service, base.spotId, { iterations: 20 });
  const expired = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  for (const board of [['Js', '8d', '3c', '6h', '2s'], ['Ts', '8d', '3c', '6h', '2s']]) await service.spot({ ...RIVER, board }, () => {});
  assert.equal(await codeOf(service.spotRanges({ spotId: expired.spotId }, () => {})), 'LAB_NOT_FOUND', 'let go by the table and not the live solve\'s');
  assert.equal(await codeOf(service.editSpot({ spotId: expired.spotId, ranges: [{ AA: 1 }, { KK: 1 }] }, () => {})), 'LAB_NOT_FOUND');
  assert.equal(service.status(done.solveId).spotId, base.spotId);
  assert.deepEqual((await service.spotRanges({ spotId: base.spotId }, () => {})).ranges, base.spec.ranges, 'the live solve\'s spot is still known');
  assert.deepEqual((await service.editSpot({ spotId: base.spotId, ranges: [{ AA: 1 }, base.spec.ranges[1]] }, () => {})).context.edited, [true, false]);
});

// ---- #363: the trainer record ------------------------------------------------------------------------------------

const trainerRows = (store) => (fs.existsSync(training(store, 'lab-trainer.json')) ? readJson(training(store, 'lab-trainer.json')).rows : []);
const viewMark = (store) => JSON.stringify([ledgerRows(store), recent(store)]);
// A worker that answers from a script: a finished solve, one question and the grade of an answer to it. `hold(message)`
// may return a promise the answer waits for (one that never settles: never answered).
function scriptedWorker({ hold = () => null } = {}) {
  const worker = silentWorker();
  const done = { iteration: 300, revision: 300, target: 300, running: false, stopped: 'target', exploitabilityShare: 0.002, converged: true, hands: [200, 200] };
  const actions = [{ kind: 'check' }, { kind: 'bet' }, { kind: 'allin' }];
  worker.postMessage = (message) => {
    worker.posted.push(message);
    const reply = (result) => worker.emit('message', { id: message.id, ok: true, result });
    void (async () => {
      await hold(message);
      if (message.type === 'start') { reply({ status: { ...done, iteration: 0, revision: 0, running: true } }); worker.emit('message', { event: 'done', status: done }); return; }
      // Asked to go on, it turns the request down (the finished solve stays as it was).
      if (message.type === 'more') { worker.emit('message', { id: message.id, ok: false, code: 'LAB_BUSY' }); return; }
      if (message.type === 'deal') { reply({ question: { path: [0], side: 1, hand: ['As', 'Kd'], node: { kind: 'decision', street: 'river', player: 1, actions }, history: [{ action: 0 }] }, status: done }); return; }
      if (message.type === 'grade') {
        if (message.action >= actions.length) { worker.emit('message', { id: message.id, ok: false, code: 'LAB_SPEC_INVALID' }); return; }
        // Public share 0.01, unrounded a little more: "clear", not "close", in the record.
        reply({ grade: { comparable: true, action: message.action, frequency: 0.4, outside: false, alternatives: 3, gapShare: 0.01, exact: { gapShare: 0.010_049 }, band: 'clear', node: { kind: 'decision', player: 1, actions } }, status: done });
        return;
      }
      reply({ node: { kind: 'decision' }, status: done });
    })();
  };
  return worker;
}

test('#363: the first answer to a question is graded from the lab\'s own record of it, recorded inside the drill lock after the chart views, and sent once', async (t) => {
  let clock = Date.parse('2026-12-01T10:00:00.000Z');
  const { store, service } = lab(t, { dealSeed: () => 7, now: () => clock });
  assert.equal(service.presets().trainerLog, true, 'the service offers the record');
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  const dealt = await service.deal({ solveId: done.solveId, side: 1 }, () => {});
  assert.match(dealt.question.questionId, /^[0-9a-f]{24}$/);
  // The same seed deals the same question under another id.
  const twin = await service.deal({ solveId: done.solveId, side: 1 }, () => {});
  const { questionId: first, ...one } = dealt.question;
  const { questionId: second, ...two } = twin.question;
  assert.notEqual(first, second);
  assert.deepEqual(one, two);
  // The old route (a hand compared, a question of a played hand) is graded as before and never recorded.
  const expected = await service.grade({ solveId: done.solveId, path: dealt.question.path, side: 1, hand: dealt.question.hand, action: 0, revision: dealt.solve.revision }, () => {});
  assert.equal(Object.hasOwn(expected.grade, 'exact'), false, 'the unrounded share stays inside');
  assert.deepEqual(trainerRows(store), []);
  // The caller changes what it was handed: the lab grades its own record of the question.
  const hand = [...dealt.question.hand];
  dealt.question.path.push(3);
  dealt.question.hand[0] = dealt.question.hand[0] === '2c' ? '3c' : '2c';
  // Two hours on, so this release writes the ledger and the recent view: both are on disk before the reply leaves,
  // and so is the trainer row.
  clock += 2 * 60 * 60_000;
  const before = sourceSnapshot(store);
  const ledger = ledgerRows(store).length;
  const stamps = JSON.stringify(recent(store));
  let inside = null;
  const sent = [];
  const answered = await service.answer({ questionId: first, action: 0 }, (payload) => {
    inside = { lock: fs.existsSync(training(store, 'drill.lock.d')), ledger: ledgerRows(store).length, recent: JSON.stringify(recent(store)) !== stamps, rows: trainerRows(store).length };
    sent.push(payload);
  });
  assert.deepEqual(inside, { lock: true, ledger: ledger + 2, recent: true, rows: 1 });
  assert.ok(sent.length === 1 && sent[0] === answered);
  assert.equal(answered.recorded, true);
  assert.deepEqual(answered.grade, expected.grade);
  const [row] = trainerRows(store);
  assert.equal(row.at, new Date(clock).toISOString());
  assert.deepEqual([row.question.hand, row.question.side, row.question.position, row.question.inPosition, row.spot.tree, row.spot.edited], [hand, 1, 'BTN', true, 'light', [false, false]]);
  assert.equal(row.solve.exploitabilityShare, answered.solve.exploitabilityShare);
  assert.ok(Math.abs(row.grade.gapShare - answered.grade.gapShare) <= 0.00005, 'the row keeps the share before rounding');
  const after = sourceSnapshot(store);
  assert.deepEqual(Object.keys(after).filter((file) => after[file] !== before[file]).sort(), ['.training/grid-exposure-log.json', '.training/grid-exposures.json', '.training/lab-trainer.json']);
  // The same answer again: the same reply, whatever the caller did to its copy, and no other row. Another action is refused.
  const original = structuredClone(answered);
  answered.grade.action = 9;
  assert.deepEqual(await service.answer({ questionId: first, action: 0 }, () => {}), original);
  assert.equal(await codeOf(service.answer({ questionId: first, action: 1 }, () => {})), 'LAB_ANSWERED');
  assert.equal(trainerRows(store).length, 1);
  for (const questionId of ['f'.repeat(24), undefined, 7]) assert.equal(await codeOf(service.answer({ questionId, action: 0 }, () => {})), 'LAB_QUESTION_GONE', String(questionId));
  // The twin is a question of its own.
  assert.equal((await service.answer({ questionId: second, action: 1 }, () => {})).recorded, true);
  assert.equal(trainerRows(store).length, 2);
});

test('#363: answers to one question that arrive together make one row; the same action gets the same reply, another is refused', async (t) => {
  const { store, service } = lab(t, { dealSeed: () => 5 });
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  const { question } = await service.deal({ solveId: done.solveId, side: 0 }, () => {});
  const [a, b] = await Promise.all([0, 0].map((action) => service.answer({ questionId: question.questionId, action }, () => {})));
  assert.deepEqual(a, b);
  assert.equal(trainerRows(store).length, 1);
  const next = (await service.deal({ solveId: done.solveId, side: 0 }, () => {})).question;
  const codes = await Promise.all([0, 1].map((action) => codeOf(service.answer({ questionId: next.questionId, action }, () => {}))));
  assert.deepEqual([codes.filter((code) => code === null).length, codes.filter((code) => code === 'LAB_ANSWERED').length], [1, 1], codes.join());
  assert.equal(trainerRows(store).length, 2);
});

test('#363: a question of a played hand\'s solve carries no id: its grade is the old route\'s and is never recorded', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const game = await playScriptedHands(store, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } }] });
  const readHand = async (gameId, handNo) => ({ replay: game.replays[handNo - 1] });
  const { service } = lab(t, { store, readHand });
  const listed = await service.hand({ gameId: game.gameId, handNo: 1 });
  const river = listed.decisions.find((row) => row.eligible && row.street === 'river');
  const spot = await service.handSpot({ gameId: game.gameId, handNo: 1, decisionId: river.decisionId, tree: 'light' }, () => {});
  const done = await solved(service, spot.spotId, { iterations: 30 });
  const { question } = await service.deal({ solveId: done.solveId }, () => {});
  assert.equal(Object.hasOwn(question, 'questionId'), false);
  await service.grade({ solveId: done.solveId, path: spot.hero.path, side: spot.hero.side, hand: spot.hero.hand, action: 0 }, () => {});
  assert.deepEqual(trainerRows(store), []);
});

test('#363: a row that cannot be written does not stop the reply, and the same answer again says so again; a reply that could not leave writes nothing', async (t) => {
  const store = createOwnedTempDir('lab-service');
  let failViews = false;
  const gate = (dir, options) => labGate(dir, { ...options, fault: (stage) => { if (failViews && stage === 'recent-view') { failViews = false; throw Object.assign(new Error('disk'), { code: 'EIO' }); } } });
  let clock = Date.parse('2026-12-01T10:00:00.000Z');
  const { service } = lab(t, { store, gate, now: () => clock, createWorker: () => scriptedWorker() });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId });
  await sleep(5);
  const deal = async () => (await service.deal({ solveId: started.solveId }, () => {})).question;
  // The chart views cannot be recorded: nothing is sent and no row is written; the question can still be answered.
  let question = await deal();
  clock += 2 * 60 * 60_000;
  failViews = true;
  const sink = collector();
  assert.equal(await codeOf(service.answer({ questionId: question.questionId, action: 0 }, sink.send)), 'LAB_RECORD_FAILED');
  assert.deepEqual([sink.sent.length, trainerRows(store).length], [0, 0]);
  // The client hung up while the answer waited: nothing is sent and no row is written; answered again, it is.
  const gone = Object.assign(() => { throw new Error('must not be sent'); }, { gone: () => true });
  assert.equal(await codeOf(service.answer({ questionId: question.questionId, action: 0 }, gone)), 'CLIENT_GONE');
  assert.equal(trainerRows(store).length, 0);
  assert.equal((await service.answer({ questionId: question.questionId, action: 0 }, () => {})).recorded, true);
  assert.equal(trainerRows(store).length, 1);
  // The record cannot be written (a directory where the file goes): the reply leaves all the same, saying so ...
  question = await deal();
  const file = training(store, 'lab-trainer.json');
  const kept = fs.readFileSync(file);
  fs.rmSync(file);
  fs.mkdirSync(file);
  const first = await service.answer({ questionId: question.questionId, action: 1 }, () => {});
  assert.equal(first.recorded, false);
  // ... and so does the same answer sent again once the store has recovered (as if the first reply had been lost).
  fs.rmdirSync(file);
  fs.writeFileSync(file, kept);
  assert.deepEqual(await service.answer({ questionId: question.questionId, action: 1 }, () => {}), first);
  assert.equal(trainerRows(store).length, 1);
});

test('#363: the same answer again is the lab\'s own reply: a solver with a full queue is not asked; the trends read the record without recording a view', async (t) => {
  let free = null;
  const worker = scriptedWorker({ hold: (message) => (message.type === 'node' ? new Promise((resolve) => { free = resolve; }) : null) });
  let clock = Date.parse('2026-12-01T10:00:00.000Z');
  const { store, service } = lab(t, { createWorker: () => worker, now: () => clock, limits: { ...LAB_LIMITS, pending: 1, replyMs: 60_000 } });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId });
  await sleep(5);
  const { question } = await service.deal({ solveId: started.solveId }, () => {});
  const first = await service.answer({ questionId: question.questionId, action: 1 }, () => {});
  const waiting = service.node({ solveId: started.solveId, path: [] }, () => {});
  assert.equal(await codeOf(service.node({ solveId: started.solveId, path: [1] }, () => {})), 'LAB_BUSY', 'the queue is full');
  const posted = worker.posted.length;
  assert.deepEqual(await service.answer({ questionId: question.questionId, action: 1 }, () => {}), first);
  assert.equal(worker.posted.length, posted, 'the solver was not asked');
  assert.equal(trainerRows(store).length, 1);
  free();
  await waiting;
  // The trends: the unrounded share a little over 0.01 is "clear". Reading them records no chart view (two hours on, when
  // any release of chart content would write both view records again).
  clock += 2 * 60 * 60_000;
  const mark = viewMark(store);
  const sink = collector();
  const history = await service.trainerHistory({ period: 'all' }, sink.send);
  assert.deepEqual(sink.sent, [history]);
  assert.deepEqual([history.available, history.totals.answers, history.totals.comparable, history.metrics.bands], [true, 1, 1, { close: 0, clear: 1, wide: 0 }]);
  assert.equal(viewMark(store), mark);
  for (const period of ['90d', undefined, 7]) assert.equal(await codeOf(service.trainerHistory({ period }, () => {})), 'LAB_SPEC_INVALID');
});

test('#363: what became of the solve says what an answer is told, and nothing is sent, recorded as viewed or written for it', async (t) => {
  const store = createOwnedTempDir('lab-service');
  let hold = null;
  const gate = async (dir, options) => { if (hold) await hold(); return labGate(dir, options); };
  let holdGrade = false;
  let goOn = null;
  const workers = [];
  const createWorker = () => {
    const worker = scriptedWorker({ hold: (message) => (message.type === 'more' ? new Promise((resolve) => { goOn = resolve; }) : message.type === 'grade' && holdGrade ? new Promise(() => {}) : null) });
    workers.push(worker);
    return worker;
  };
  let clock = Date.parse('2026-12-01T10:00:00.000Z');
  const { service } = lab(t, { store, gate, createWorker, now: () => clock, limits: { ...LAB_LIMITS, replyMs: 60_000 } });
  const first = await service.spot(RIVER, () => {});
  const second = await service.spot({ ...RIVER, board: ['Qs', '8d', '3c', '7h', '2s'] }, () => {});
  let live = await service.solve({ spotId: first.spotId });
  await sleep(5);
  const deal = async () => (await service.deal({ solveId: live.solveId }, () => {})).question;
  // Every case: the clock moves two hours first, so that a release would record both views; then nothing may change.
  let mark = null;
  const ready = () => { clock += 2 * 60 * 60_000; mark = viewMark(store); };
  const answered = async (question, what) => {
    const sink = collector();
    const code = await codeOf(service.answer({ questionId: question.questionId, action: 0 }, sink.send));
    assert.deepEqual([sink.sent.length, viewMark(store) === mark, trainerRows(store).length], [0, true, 0], what);
    return code;
  };
  // A measurement run opens while the answer waits for the drill lock.
  let question = await deal();
  hold = async () => { hold = null; writeSession(store, { sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null }); ready(); };
  assert.equal(await answered(question, 'a run opened'), 'GRID_LOCKED');
  fs.rmSync(training(store, 'drill-session.json'));
  // The same solve lets the question go (64 newer ones) while the answer waits for the drill lock.
  hold = async () => { hold = null; for (let k = 0; k < 64; k += 1) await deal(); ready(); };
  assert.equal(await answered(question, 'let go'), 'LAB_QUESTION_GONE');
  // A live solver's own refusal is passed on as it is (the control).
  question = await deal();
  ready();
  assert.equal(await codeOf(service.answer({ questionId: question.questionId, action: 7 }, () => {})), 'LAB_SPEC_INVALID');
  // The solve is replaced while the answer waits for the drill lock.
  hold = async () => { hold = null; live = await service.solve({ spotId: second.spotId, replace: live.solveId }); await sleep(5); ready(); };
  assert.equal(await answered(question, 'replaced while waiting'), 'LAB_NOT_FOUND');
  // A question of the solve that was replaced, answered now.
  ready();
  assert.equal(await answered(question, 'replaced before'), 'LAB_QUESTION_GONE');
  // The same solve is asked to go on while the answer waits (the request is taken, not yet acknowledged).
  question = await deal();
  let continuing = null;
  hold = async () => { hold = null; continuing = codeOf(service.solve({ spotId: second.spotId, iterations: 400 })); await sleep(5); ready(); };
  assert.equal(await answered(question, 'moved'), 'LAB_STALE');
  goOn();
  assert.equal(await continuing, 'LAB_BUSY');
  // The solver says that it failed while the answer waits for the drill lock: a graded answer, and one given before
  // (the lab's own reply, which no solver is asked for).
  for (const [what, replay] of [['failed while waiting', false], ['failed while waiting, answered before', true]]) {
    live = await service.solve({ spotId: first.spotId, replace: live.solveId });
    await sleep(5);
    question = await deal();
    if (replay) await service.answer({ questionId: question.questionId, action: 0 }, () => {});
    const rows = trainerRows(store).length;
    const asked = workers.at(-1).posted.length;
    ready();
    let held = 0;
    hold = async () => { hold = null; held += 1; workers.at(-1).emit('message', { event: 'failed', code: 'SOLVER_INTERNAL' }); };
    const sink = collector();
    assert.equal(await codeOf(service.answer({ questionId: question.questionId, action: 0 }, sink.send)), 'LAB_STALE', what);
    assert.deepEqual([held, sink.sent.length, viewMark(store) === mark, trainerRows(store).length, workers.at(-1).posted.length - asked], [1, 0, true, rows, replay ? 0 : 1], what);
    live = await service.solve({ spotId: second.spotId });
    await sleep(5);
  }
  // The solver says that it failed and then is gone while the answer waits: as main's worker that did, the solve is
  // retired, and nothing leaves.
  for (const [what, replay] of [['failed and gone while waiting', false], ['failed and gone while a node waits', null]]) {
    live = await service.solve({ spotId: first.spotId, replace: live.solveId });
    await sleep(5);
    question = await deal();
    const rows = trainerRows(store).length;
    ready();
    hold = async () => { hold = null; const worker = workers.at(-1); worker.emit('message', { event: 'failed', code: 'SOLVER_INTERNAL' }); worker.emit('exit', 1); };
    const sink = collector();
    const asking = replay === null ? service.node({ solveId: live.solveId, path: [] }, sink.send) : service.answer({ questionId: question.questionId, action: 0 }, sink.send);
    assert.equal(await codeOf(asking), 'LAB_NOT_FOUND', what);
    assert.deepEqual([hold, sink.sent.length, viewMark(store) === mark, trainerRows(store).length, service.status(live.solveId).state], [null, 0, true, rows, 'failed'], what);
    live = await service.solve({ spotId: second.spotId });
    await sleep(5);
  }
  // The solver ends while it grades.
  fs.rmSync(training(store, 'lab-trainer.json'));
  live = await service.solve({ spotId: first.spotId, replace: live.solveId });
  await sleep(5);
  question = await deal();
  ready();
  holdGrade = true;
  const ending = answered(question, 'ended');
  await sleep(5);
  assert.equal(workers.at(-1).posted.at(-1).type, 'grade');
  workers.at(-1).emit('exit', 1);
  assert.equal(await ending, 'LAB_NOT_FOUND');
});

test('#363: the drill lock held by someone else: a measurement run that opens, or a client that leaves, while the answer waits for it writes nothing', async (t) => {
  for (const what of ['a run opens', 'the client leaves']) {
    const store = createOwnedTempDir('lab-service');
    let refused = 0;
    let onRefused = null;
    // The real gate; a refusal for the held lock is counted (and acted on, once) before the answer tries again.
    const gate = async (dir, options) => {
      try { return await labGate(dir, options); } catch (error) {
        if (error?.code === 'LOCKED') { refused += 1; const act = onRefused; onRefused = null; act?.(); }
        throw error;
      }
    };
    let clock = Date.parse('2026-12-01T10:00:00.000Z');
    const { service } = lab(t, { store, gate, now: () => clock, createWorker: () => scriptedWorker(), limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 400 } });
    const spot = await service.spot(RIVER, () => {});
    const started = await service.solve({ spotId: spot.spotId });
    await sleep(5);
    const { question } = await service.deal({ solveId: started.solveId }, () => {});
    clock += 2 * 60 * 60_000;
    const mark = viewMark(store);
    let free;
    const holding = withDrillLock(store, () => new Promise((resolve) => { free = resolve; }));
    await sleep(5);
    let left = false;
    const sent = [];
    const send = Object.assign((payload) => sent.push(payload), { gone: () => left });
    onRefused = what === 'a run opens'
      ? () => writeSession(store, { sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null })
      : () => { left = true; };
    const answering = codeOf(service.answer({ questionId: question.questionId, action: 0 }, send));
    // Waits for the first refusal of the held lock, for as long as the answer is still waiting and at most 10 s (an
    // answer that settles without one, or never meets one, fails here instead of polling forever); the lock is let go
    // whatever happened.
    let settled = false;
    void answering.then(() => { settled = true; });
    const deadline = Date.now() + 10_000;
    try {
      while (refused === 0 && !settled && Date.now() < deadline) await sleep(2);
      assert.ok(refused >= 1, `${what}: the held lock was refused before the answer settled`);
    } finally {
      free();
      await holding;
    }
    assert.equal(await answering, what === 'a run opens' ? 'GRID_LOCKED' : 'CLIENT_GONE', what);
    assert.deepEqual([sent.length, viewMark(store) === mark, trainerRows(store).length], [0, true, 0], what);
  }
});

test('#363: an answer from an edited spot is kept as such and left out as edited; one from an edit back to the defaults is not edited', async (t) => {
  const { store, service } = lab(t, { createWorker: () => scriptedWorker() });
  const base = await service.spot(RIVER, () => {});
  const { defaults } = await service.spotRanges({ spotId: base.spotId }, () => {});
  const answerOn = async (spotId) => {
    const started = await service.solve({ spotId, replace: answerOn.live });
    answerOn.live = started.solveId;
    await sleep(5);
    const { question } = await service.deal({ solveId: started.solveId }, () => {});
    return service.answer({ questionId: question.questionId, action: 1 }, () => {});
  };
  // One side's range changed: edited.
  const changed = await service.editSpot({ spotId: base.spotId, ranges: [{ ...defaults[0], '22': 1 }, defaults[1]] }, () => {});
  assert.deepEqual(changed.context.edited, [true, false]);
  assert.equal((await answerOn(changed.spotId)).recorded, true);
  // Edited back to what the preset starts from: not edited.
  const restored = await service.editSpot({ spotId: changed.spotId, ranges: defaults }, () => {});
  assert.deepEqual(restored.context.edited, [false, false]);
  assert.equal((await answerOn(restored.spotId)).recorded, true);
  assert.deepEqual(trainerRows(store).map((row) => row.spot.edited), [[true, false], [false, false]]);
  const history = await service.trainerHistory({ period: 'all' }, () => {});
  assert.deepEqual([history.totals.answers, history.totals.excluded.edited, history.totals.comparable], [2, 1, 1]);
});

test('#363 t5: an answer is said saved when its row is in the record and not saved when it is not, and so on its replay', async (t) => {
  const { store, service } = lab(t, { dealSeed: () => 7 });
  const spot = await service.spot(RIVER, () => {});
  const done = await solved(service, spot.spotId);
  const ask = async () => (await service.deal({ solveId: done.solveId, side: 1 }, () => {})).question.questionId;
  const [zeroth, first, second] = [await ask(), await ask(), await ask()];
  assert.equal((await service.answer({ questionId: zeroth, action: 0 }, () => {})).recorded, true);
  // The record is given a second name (a backup made with a hard link): it is neither read nor written.
  const backup = training(store, 'backup.json');
  fs.linkSync(training(store, 'lab-trainer.json'), backup);
  assert.equal((await service.answer({ questionId: first, action: 0 }, () => {})).recorded, false);
  assert.equal((await service.answer({ questionId: first, action: 0 }, () => {})).recorded, false, 'the replay says the same');
  fs.unlinkSync(backup);
  assert.equal(trainerRows(store).length, 1, 'the row not saved is not there');
  assert.equal((await service.answer({ questionId: second, action: 1 }, () => {})).recorded, true);
  assert.equal(trainerRows(store).length, 2);
});

test('#363 t7: an answer whose staged row is no longer exactly what was written (its name taken by another file, or the file written in place) is said not saved, and so on its replay', async (t) => {
  // (Renaming another file onto the staging name while the staged file is open is not something every Windows file
  // system allows a test: that case is taken where it is.)
  for (const how of [...(process.platform === 'win32' ? [] : ['replaced']), 'written in place']) {
    const { store, service } = lab(t, { dealSeed: () => 7 });
    const spot = await service.spot(RIVER, () => {});
    const done = await solved(service, spot.spotId);
    const ask = async () => (await service.deal({ solveId: done.solveId, side: 1 }, () => {})).question.questionId;
    const [zeroth, first] = [await ask(), await ask()];
    assert.equal((await service.answer({ questionId: zeroth, action: 0 }, () => {})).recorded, true, how);
    const before = fs.readFileSync(training(store, 'lab-trainer.json'));
    // Once the row's bytes are staged and synced, another file is renamed onto the staging name, or the old record's
    // bytes are written into the staged file itself.
    const foreign = Buffer.from('{"schemaVersion":1,"kind":"lab-trainer","rows":[]}');
    const staging = () => fs.readdirSync(path.join(store, '.training')).filter((name) => name.startsWith('.lab-trainer.json.') && name.endsWith('.tmp'));
    let taken = null;
    const realSync = fs.fsyncSync;
    fs.fsyncSync = (fd) => {
      const out = realSync(fd);
      const [name] = taken === null ? staging() : [];
      if (name) {
        if (how === 'replaced') { fs.writeFileSync(training(store, 'other.part'), foreign); fs.renameSync(training(store, 'other.part'), training(store, name)); }
        else fs.writeFileSync(training(store, name), before);
        // (Marked once the change is made: a change that failed is not taken for one that was refused.)
        taken = name;
      }
      return out;
    };
    t.after(() => { fs.fsyncSync = realSync; });
    const answered = await service.answer({ questionId: first, action: 0 }, () => {});
    fs.fsyncSync = realSync;
    assert.ok(taken, `${how}: the staged file was changed`);
    assert.equal(answered.recorded, false, how);
    assert.equal((await service.answer({ questionId: first, action: 0 }, () => {})).recorded, false, `${how}: the replay says the same`);
    assert.ok(fs.readFileSync(training(store, 'lab-trainer.json')).equals(before), `${how}: the record is as it was`);
    if (how === 'replaced') assert.ok(fs.readFileSync(training(store, taken)).equals(foreign), 'the file under the staging name is left as it is');
  }
});

test('#378: the record\'s timing is a diagnostic: a CPU clock that cannot be read, before the row or after it, changes no reply and no row', async (t) => {
  // The service writes its lab-gate events to the platform diagnostics directory, read back here.
  const before = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  const diagnostics = createOwnedTempDir('lab-diagnostics');
  process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = diagnostics;
  t.after(() => { if (before === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS; else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = before; });
  const events = () => (fs.existsSync(path.join(diagnostics, 'events.jsonl')) ? fs.readFileSync(path.join(diagnostics, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)) : [])
    .filter((row) => row.kind === 'lab-gate' && row.pid === process.pid && typeof row.trainerMs === 'number');
  const { store, service } = lab(t, { createWorker: () => scriptedWorker() });
  const spot = await service.spot(RIVER, () => {});
  const started = await service.solve({ spotId: spot.spotId });
  await sleep(5);
  const real = process.cpuUsage;
  for (const failing of [1, 2]) {
    const { question } = await service.deal({ solveId: started.solveId }, () => {});
    // The failing read: the first (before the row is written) or the second (once it is).
    let calls = 0;
    t.mock.method(process, 'cpuUsage', (...args) => { calls += 1; if (calls >= failing) throw new Error('no CPU time'); return real.apply(process, args); });
    const rows = trainerRows(store).length;
    const seen = events().length;
    const answered = await service.answer({ questionId: question.questionId, action: 0 }, () => {});
    process.cpuUsage.mock.restore();
    assert.equal(answered.recorded, true, `read ${failing}`);
    assert.equal(trainerRows(store).length, rows + 1, `read ${failing}: one row`);
    // The same answer again is the same reply and writes nothing.
    assert.deepEqual(await service.answer({ questionId: question.questionId, action: 0 }, () => {}), answered);
    assert.equal(trainerRows(store).length, rows + 1, `read ${failing}: still one row`);
    const [event] = events().slice(seen);
    assert.equal(event.trainerCpuMs, null, `read ${failing}: ${JSON.stringify(event)}`);
    assert.deepEqual(Object.keys(event.trainerSteps), ['read', 'build', 'stage', 'look', 'publish'], JSON.stringify(event));
  }
  // With the clock readable, the CPU time is there; reading it, however slow, is not in the record's wall time (the
  // record call alone, its steps and what builds the row).
  const { question } = await service.deal({ solveId: started.solveId }, () => {});
  const seen = events().length;
  const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  t.mock.method(process, 'cpuUsage', (...args) => { pause(300); return real.apply(process, args); });
  await service.answer({ questionId: question.questionId, action: 0 }, () => {});
  process.cpuUsage.mock.restore();
  const [event] = events().slice(seen);
  assert.ok(Number.isFinite(event.trainerCpuMs) && event.trainerCpuMs >= 0, JSON.stringify(event));
  const steps = Object.values(event.trainerSteps).reduce((sum, ms) => sum + ms, 0);
  assert.ok(event.trainerMs - steps < 250, `the CPU readings are outside the wall time: ${JSON.stringify(event)}`);
  assert.ok(steps <= event.trainerMs + Object.keys(event.trainerSteps).length, `the steps are within the record call: ${JSON.stringify(event)}`);
});

// #384: the gate tries the drill lock once. On Windows a judging read that the engine deferred and then threw — a dead
// owner's pid file held without sharing reads (EBUSY), or a name pending deletion (EPERM) — is a lock that cannot be
// judged just now: contention (LOCKED, which the lab tries again later), never an internal error. Nothing else is:
// an error of a reclaim step (an rmdir that already waited two seconds, say) or of the critical section leaves as it
// was — made LOCKED, the lab would retry that synchronous wait thirty times. `lockHooks` stands in for that program;
// its `platform` decides whether the engine defers a refused judging read.
test('#384: only a judging read of the drill lock that the engine deferred fails the gate LOCKED, before entering', async (t) => {
  const deadLockAt = (store) => {
    fs.mkdirSync(training(store, 'drill.lock.d'), { recursive: true });
    fs.writeFileSync(path.join(training(store, 'drill.lock.d'), 'pid'), '4194300');
  };
  const refused = (code, syscall = 'open') => Object.assign(new Error(`refused (${code})`), { code, syscall });
  const cases = [
    // [label, platform, where, code, expected]
    ['judging EBUSY', 'win32', 'judge', 'EBUSY', 'LOCKED'],
    ['judging EPERM', 'win32', 'judge', 'EPERM', 'LOCKED'],
    // The record opens, and its read is refused (a byte-range lock).
    ['judging EBUSY at the read', 'win32', 'judge-read', 'EBUSY', 'LOCKED'],
    ['judging EPERM at the read', 'win32', 'judge-read', 'EPERM', 'LOCKED'],
    // The very first judging read, the lookup of the lock's directory (a stat): deferred and thrown as any other.
    ['the first lookup EPERM', 'win32', 'present', 'EPERM', 'LOCKED'],
    ['the first lookup EBUSY', 'win32', 'present', 'EBUSY', 'LOCKED'],
    ['judging EBUSY elsewhere', 'linux', 'judge', 'EBUSY', 'EBUSY'],
    ['judging EIO', 'win32', 'judge', 'EIO', 'EIO'],
    ['reclaim step EBUSY', 'win32', 'reclaim', 'EBUSY', 'EBUSY'],
    ['reclaim step EPERM', 'win32', 'reclaim', 'EPERM', 'EPERM'],
    // The reclaim leaves the directory (its rmdir meets a name that is not the lock's, ENOTEMPTY): the engine's own
    // "not this time", which is contention as ever — a control on main too.
    ['reclaim leaves the directory', 'win32', 'leave', null, 'LOCKED'],
  ];
  // Every case runs; the outcomes are compared at once, so one that fails does not hide the next.
  const seen = [], wanted = [];
  for (const [label, platform, where, code, expected] of cases) {
    const store = createOwnedTempDir('lab-service');
    deadLockAt(store);
    let entered = 0, refusals = 0;
    const lockHooks = { platform };
    if (where === 'judge' || where === 'judge-read' || where === 'present') {
      const at = where === 'present' ? 'present' : 'decided';
      const syscall = where === 'present' ? 'stat' : where === 'judge-read' ? 'read' : 'open';
      lockHooks.judgeRead = (stage) => { if (stage === at) { refusals += 1; throw refused(code, syscall); } };
    }
    else if (where === 'reclaim') lockHooks.beforeRmdir = () => { refusals += 1; throw refused(code); };
    else lockHooks.beforeRmdir = (dir) => { refusals += 1; fs.writeFileSync(path.join(dir, 'not-the-lock'), ''); };
    const outcome = await labGate(store, { lockHooks, entered: () => { entered += 1; } }).then(() => 'entered', (error) => error.code);
    const judged = where === 'judge' || where === 'judge-read';
    const pidKept = judged ? fs.readFileSync(path.join(training(store, 'drill.lock.d'), 'pid'), 'utf8') === '4194300' : null;
    seen.push([label, outcome, entered, refusals, pidKept]);
    wanted.push([label, expected, 0, 1, judged ? true : null]);
  }
  assert.deepEqual(seen, wanted);
  // With no lockHooks (production): the dead owner's pid file refused by the file system itself, at its open or at the
  // read of the descriptor it opened, on Windows (stood in) — LOCKED, nothing entered, the pid file kept. And the read
  // that confirms the dead owner (`confirmed`, the pid file's opens after the first refused): LOCKED too. So are the
  // first look at the lock's directory (`fs.statSync`) and, for a lock with no pid file, the listing of its reclaim
  // names (`fs.readdirSync`) refused. Each is refused once only, so a second round of the same call would read it: the
  // gate's own acquisition budget is zero, so that call ends after its one round, refused once, LOCKED — and a separate
  // call, the refusal gone, takes the lock (the lock with no pid file is older than main's 6 s rule).
  const judgingCells = [['open', 'EBUSY'], ['open', 'EPERM'], ['read', 'EBUSY'], ['read', 'EPERM'], ['confirmation', 'EBUSY'], ['confirmation', 'EPERM'],
    ['confirmation read', 'EBUSY'], ['confirmation read', 'EPERM'], ['look', 'EBUSY'], ['look', 'EPERM'], ['listing', 'EBUSY'], ['listing', 'EPERM']];
  for (const [at, code] of judgingCells) {
    const store = createOwnedTempDir('lab-service');
    const lockDir = training(store, 'drill.lock.d');
    if (at === 'listing') {
      fs.mkdirSync(lockDir, { recursive: true });
      const old = new Date(Date.now() - 60_000);
      fs.utimesSync(lockDir, old, old);
    } else deadLockAt(store);
    const pidFile = path.join(lockDir, 'pid');
    const fds = new Set();
    let refusals = 0, entered = 0, opens = 0, reads = 0;
    const realOpen = fs.openSync, realRead = fs.readFileSync, realStat = fs.statSync, realList = fs.readdirSync;
    const stat = (file, ...rest) => {
      if (at === 'look' && refusals === 0 && typeof file === 'string' && path.resolve(file) === path.resolve(lockDir)) { refusals += 1; throw refused(code, 'stat'); }
      return realStat(file, ...rest);
    };
    const list = (file, ...rest) => {
      if (at === 'listing' && refusals === 0 && typeof file === 'string' && path.resolve(file) === path.resolve(lockDir)) { refusals += 1; throw refused(code, 'scandir'); }
      return realList(file, ...rest);
    };
    const open = (file, ...rest) => {
      if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) {
        opens += 1;
        if (refusals === 0 && (at === 'open' || (at === 'confirmation' && opens > 1))) { refusals += 1; throw refused(code, 'open'); }
        const fd = realOpen(file, ...rest);
        fds.add(fd);
        return fd;
      }
      return realOpen(file, ...rest);
    };
    const read = (file, ...rest) => {
      if (typeof file === 'number' && fds.has(file)) {
        reads += 1;
        if (refusals === 0 && (at === 'read' || (at === 'confirmation read' && reads > 1))) { refusals += 1; throw refused(code, 'read'); }
      }
      return realRead(file, ...rest);
    };
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    fs.openSync = open;
    fs.readFileSync = read;
    fs.statSync = stat;
    fs.readdirSync = list;
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome, refusedThen, then, counts, enteredLater = 0, later;
    try {
      outcome = await labGate(store, { entered: () => { entered += 1; } }).then(() => 'entered', (error) => error.code);
      refusedThen = refusals;
      counts = [opens, reads, refusals];
      then = at === 'listing' ? fs.readdirSync(lockDir) : fs.readFileSync(pidFile, 'utf8');
      // A separate call: the one refusal is spent.
      later = await labGate(store, { entered: () => { enteredLater += 1; } }).then(() => 'entered', (error) => error.code);
    } finally {
      Object.defineProperty(process, 'platform', platform);
      fs.openSync = realOpen;
      fs.readFileSync = realRead;
      fs.statSync = realStat;
      fs.readdirSync = realList;
    }
    // The confirmation cells are refused at the confirming read itself: the record's second open, or that open's
    // descriptor read — once.
    const confirming = at.startsWith('confirmation');
    seen.push([`no lockHooks, refused at the ${at} (${code})`, outcome, entered, refusedThen, then,
      confirming ? counts : null, later, enteredLater]);
    wanted.push([`no lockHooks, refused at the ${at} (${code})`, 'LOCKED', 0, 1, at === 'listing' ? [] : '4194300',
      confirming ? [2, at === 'confirmation' ? 1 : 2, 1] : null, 'entered', 1]);
  }
  assert.deepEqual(seen.slice(-judgingCells.length), wanted.slice(-judgingCells.length));
  // With no lockHooks either, a step after the judging reads fails as itself, never LOCKED for being a Windows EPERM
  // (design §2.4: the reclaim's steps — its link and unlink, its rmdir — leave as their errors): the reclaim's pin of a
  // dead owner's pid file refused (`fs.linkSync`, EACCES or a sharing violation, EBUSY; an EPERM there is main's no-link
  // fallback), the unlink of that pid file refused (`fs.unlinkSync`, EPERM or EBUSY), the rmdir of the lock refused
  // (`fs.rmdirSync`, EPERM or EBUSY; each step's error leaves as that very object) — after main's 2 s
  // wait for it, on the engine's default clock, driven here (`performance.now()`, moved by its synchronous sleep,
  // `Atomics.wait`) — and the training folder's own preparation before the lock (`fs.chmodSync`, EPERM). An install's
  // rename refused (EPERM) is the engine's occupancy (main's), LOCKED for a gate that tries once. Windows stood in;
  // nothing entered.
  const reclaims = ['the reclaim\'s link', 'the reclaim\'s unlink', 'the reclaim\'s rmdir'];
  const steps = [['the reclaim\'s link', 'EACCES link', 'EACCES'], ['the reclaim\'s link', 'EBUSY link', 'EBUSY'],
    ['the reclaim\'s unlink', 'EPERM unlink', 'EPERM'], ['the reclaim\'s unlink', 'EBUSY unlink', 'EBUSY'], ['the reclaim\'s rmdir', 'EPERM rmdir'],
    ['the reclaim\'s rmdir', 'EBUSY rmdir', 'EBUSY'],
    ['the install\'s rename', 'LOCKED'], ['the training folder', 'EPERM chmod']];
  for (const [step, expected, code = 'EPERM'] of steps) {
    const store = createOwnedTempDir('lab-service');
    fs.mkdirSync(path.join(store, '.training'), { recursive: true, mode: 0o700 });
    if (reclaims.includes(step)) deadLockAt(store);
    const lockDir = training(store, 'drill.lock.d');
    const pidFile = path.join(lockDir, 'pid');
    // The last refusal thrown: a step's error leaves the gate as that very object.
    let last = null;
    const refusal = (syscall, code = 'EPERM') => { last = Object.assign(new Error(`${code}: refused, ${syscall}`), { code, syscall }); return last; };
    const real = { rmdirSync: fs.rmdirSync, renameSync: fs.renameSync, chmodSync: fs.chmodSync, linkSync: fs.linkSync, unlinkSync: fs.unlinkSync };
    let refusals = 0, entered = 0, mono = 0;
    fs.linkSync = (from, to, ...rest) => {
      if (step === 'the reclaim\'s link' && path.resolve(String(from)) === path.resolve(pidFile)) { refusals += 1; throw refusal('link', code); }
      return real.linkSync(from, to, ...rest);
    };
    fs.unlinkSync = (file, ...rest) => {
      if (step === 'the reclaim\'s unlink' && path.resolve(String(file)) === path.resolve(pidFile)) { refusals += 1; throw refusal('unlink', code); }
      return real.unlinkSync(file, ...rest);
    };
    fs.rmdirSync = (file, ...rest) => {
      if (step === 'the reclaim\'s rmdir' && path.resolve(String(file)) === path.resolve(lockDir)) { refusals += 1; throw refusal('rmdir', code); }
      return real.rmdirSync(file, ...rest);
    };
    fs.renameSync = (from, to, ...rest) => {
      if (step === 'the install\'s rename' && path.resolve(String(to)) === path.resolve(lockDir)) { refusals += 1; throw refusal('rename'); }
      return real.renameSync(from, to, ...rest);
    };
    fs.chmodSync = (file, ...rest) => {
      if (step === 'the training folder' && path.resolve(String(file)) === path.resolve(path.join(store, '.training'))) { refusals += 1; throw refusal('chmod'); }
      return real.chmodSync(file, ...rest);
    };
    const clock = t.mock.method(performance, 'now', () => mono);
    const wait = t.mock.method(Atomics, 'wait', (array, index, value, ms) => { mono += ms; return 'timed-out'; });
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
    let outcome;
    try {
      outcome = await labGate(store, { entered: () => { entered += 1; } }).then(() => 'entered',
        (error) => (error.code === 'LOCKED' ? 'LOCKED' : `${error === last ? '' : 'another '}${error.code} ${error.syscall}`));
    } finally {
      Object.defineProperty(process, 'platform', platform);
      Object.assign(fs, real);
      wait.mock.restore();
      clock.mock.restore();
    }
    seen.push([`no lockHooks, ${step} refused (${code})`, outcome, entered, refusals > 0]);
    wanted.push([`no lockHooks, ${step} refused (${code})`, expected, 0, true]);
  }
  assert.deepEqual(seen.slice(-steps.length), wanted.slice(-steps.length));
  // One error object thrown by a judging read of one call, and again by a reclaim step of the next: only the first
  // call, whose acquire deferred it, fails LOCKED.
  const shared = refused('EBUSY');
  const store = createOwnedTempDir('lab-service');
  deadLockAt(store);
  const first = await labGate(store, { lockHooks: { platform: 'win32', judgeRead: (stage) => { if (stage === 'decided') throw shared; } } })
    .then(() => 'entered', (error) => error);
  const second = await labGate(store, { lockHooks: { platform: 'win32', beforeRmdir: () => { throw shared; } } })
    .then(() => 'entered', (error) => error);
  assert.deepEqual([first?.code, second === shared], ['LOCKED', true]);
  // Inside the lock an EBUSY is the section's own failure: it leaves as it was, and the lock is released — with lock
  // hooks, and with none (production), Windows stood in.
  const free = createOwnedTempDir('lab-service');
  const failure = Object.assign(new Error('busy inside'), { code: 'EBUSY' });
  await assert.rejects(labGate(free, { lockHooks: { platform: 'win32' }, entered: () => { throw failure; } }), (error) => error === failure);
  assert.equal(fs.existsSync(training(free, 'drill.lock.d')), false);
  const bare = createOwnedTempDir('lab-service');
  const bareFailure = Object.assign(new Error('busy inside'), { code: 'EBUSY' });
  const platform = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { ...platform, value: 'win32' });
  let bareOutcome;
  try {
    bareOutcome = await labGate(bare, { entered: () => { throw bareFailure; } }).then(() => 'entered', (error) => error);
  } finally { Object.defineProperty(process, 'platform', platform); }
  assert.deepEqual([bareOutcome === bareFailure, fs.existsSync(training(bare, 'drill.lock.d'))], [true, false], 'no lock hooks');
  // Outside Windows (the platform as it is, no lockHooks): the judging open of a dead owner's pid file refused (`EBUSY`,
  // `EPERM`) is not deferred, so it is no contention either: that very error leaves the gate after one refused open,
  // nothing entered, the pid file kept.
  if (process.platform !== 'win32') {
    for (const code of ['EBUSY', 'EPERM']) {
      const posix = createOwnedTempDir('lab-service');
      deadLockAt(posix);
      const pidFile = path.join(training(posix, 'drill.lock.d'), 'pid');
      const realOpen = fs.openSync;
      let opens = 0, entered = 0, thrown = null;
      fs.openSync = (file, ...rest) => {
        if (typeof file === 'string' && path.resolve(file) === path.resolve(pidFile)) {
          opens += 1;
          if (opens === 1) { thrown = refused(code, 'open'); throw thrown; }
        }
        return realOpen(file, ...rest);
      };
      let outcome;
      try {
        outcome = await labGate(posix, { entered: () => { entered += 1; } }).then(() => 'entered', (error) => error);
      } finally { fs.openSync = realOpen; }
      assert.deepEqual([outcome === thrown && thrown !== null, opens, entered, fs.readFileSync(pidFile, 'utf8')], [true, 1, 0, '4194300'],
        `no lock hooks, ${process.platform}, the judging open refused (${code}): ${outcome?.code}`);
    }
  }
});

// #384: before the gate enters, an install step that fails — the drill lock's temporary directory cannot be made, or
// the pid cannot be written into it — is not a lock that cannot be judged: its error leaves as it is. Before, every
// EPERM there was LOCKED on Windows (the RED is Windows's); elsewhere it already left as it is.
test('#384: an install step of the drill lock that fails before the gate enters leaves as its error, not LOCKED', async (t) => {
  const seen = [];
  for (const step of ['mkdir', 'pid']) {
    const store = createOwnedTempDir('lab-service');
    const isTmp = (file) => path.basename(file).startsWith('drill.lock.d.') && file.endsWith('.tmp');
    let last = null;
    const refusal = () => (last = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM', syscall: step === 'mkdir' ? 'mkdir' : 'open' }));
    const realMkdir = fs.mkdirSync, realWrite = fs.writeFileSync;
    let refused = 0;
    const mkdir = t.mock.method(fs, 'mkdirSync', function mkdirRefused(file, ...rest) {
      if (step === 'mkdir' && isTmp(String(file))) { refused += 1; throw refusal(); }
      return realMkdir.call(this, file, ...rest);
    });
    const write = t.mock.method(fs, 'writeFileSync', function writeRefused(file, ...rest) {
      if (step === 'pid' && typeof file === 'string' && path.basename(file) === 'pid' && isTmp(path.dirname(file))) { refused += 1; throw refusal(); }
      return realWrite.call(this, file, ...rest);
    });
    let entered = 0;
    let outcome;
    try {
      outcome = await labGate(store, { entered: () => { entered += 1; } })
        .then(() => 'entered', (error) => (error === last ? `${error.code} itself` : `another ${error.code ?? error.message}`));
    } finally {
      mkdir.mock.restore();
      write.mock.restore();
    }
    const leftovers = fs.readdirSync(path.join(store, '.training')).filter((name) => name.startsWith('drill.lock.d'));
    seen.push([step, outcome, entered, refused, leftovers]);
  }
  // Each leaves as the very error its step threw.
  assert.deepEqual(seen, [['mkdir', 'EPERM itself', 0, 1, []], ['pid', 'EPERM itself', 0, 1, []]]);
});

// #384: the lab's own wait. A drill lock whose judging read is refused (a dead owner's pid file held without sharing)
// is contention: the request waits on its timer and tries again; while refused, nothing is recorded or sent, and the
// try that can judge the lock takes it, records and sends once.
test('#384: a request that meets a drill lock refused by a sharing violation waits and tries again, recording and sending nothing until it can judge the lock', async (t) => {
  const store = createOwnedTempDir('lab-service');
  fs.mkdirSync(training(store, 'drill.lock.d'), { recursive: true });
  fs.writeFileSync(path.join(training(store, 'drill.lock.d'), 'pid'), '4194300');
  let refusals = 0;
  const atRefusal = [];
  const sink = collector();
  const lockHooks = { platform: 'win32', judgeRead: (stage) => {
    if (stage !== 'decided' || refusals >= 3) return;
    refusals += 1;
    atRefusal.push([sink.sent.length, ledgerRows(store).length, recent(store).length]);
    throw Object.assign(new Error('refused (EBUSY)'), { code: 'EBUSY', syscall: 'open' });
  } };
  let tries = 0;
  const gate = (dir, options) => { tries += 1; return labGate(dir, { ...options, lockHooks }); };
  const { service } = lab(t, { store, gate, limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 10 } });
  const spot = await service.spot(RIVER, sink.send);
  assert.equal(typeof spot.spotId, 'string');
  assert.deepEqual([refusals, tries, sink.sent.length, ledgerRows(store).map((row) => row.spotKey)], [3, 4, 1, KEYS]);
  assert.deepEqual(recent(store).map((row) => row.spotKey).sort(), [...KEYS].sort(), 'both chart views are in the recent views');
  assert.deepEqual(atRefusal, [[0, 0, 0], [0, 0, 0], [0, 0, 0]], 'recorded or sent while the lock could not be judged');
  assert.equal(fs.existsSync(training(store, 'drill.lock.d')), false);
  // Refused past every try: the poll says "ask again", the content fails LOCKED, and nothing is recorded or sent.
  const held = createOwnedTempDir('lab-service');
  fs.mkdirSync(training(held, 'drill.lock.d'), { recursive: true });
  fs.writeFileSync(path.join(training(held, 'drill.lock.d'), 'pid'), '4194300');
  const always = { platform: 'win32', judgeRead: (stage) => { if (stage === 'decided') throw Object.assign(new Error('refused (EBUSY)'), { code: 'EBUSY', syscall: 'open' }); } };
  const { service: stuck } = lab(t, { store: held, gate: (dir, options) => labGate(dir, { ...options, lockHooks: always }), limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 2 } });
  const quiet = collector();
  assert.deepEqual(await stuck.gate(), { locked: false, retry: true });
  assert.equal(await codeOf(stuck.spot(RIVER, quiet.send)), 'LOCKED');
  assert.deepEqual([quiet.sent.length, ledgerRows(held).length, recent(held).length], [0, 0, 0]);
  assert.equal(fs.readFileSync(path.join(training(held, 'drill.lock.d'), 'pid'), 'utf8'), '4194300');
});

// #384: one request, two tries. The first meets the drill lock's judging read refused (LOCKED: the lab tries again);
// the second judges the dead owner's lock and fails to remove it (a reclaim step's EPERM: an error, not tried again).
// Nothing is recorded or sent.
test('#384: a lab request whose retry meets a reclaim step that fails ends with that failure, recording and sending nothing', async (t) => {
  const mixed = createOwnedTempDir('lab-service');
  fs.mkdirSync(training(mixed, 'drill.lock.d'), { recursive: true });
  fs.writeFileSync(path.join(training(mixed, 'drill.lock.d'), 'pid'), '4194300');
  let judged = 0, mixedTries = 0;
  const thenFails = { platform: 'win32',
    judgeRead: (stage) => { if (stage === 'decided' && ++judged === 1) throw Object.assign(new Error('refused (EBUSY)'), { code: 'EBUSY', syscall: 'open' }); },
    beforeRmdir: () => { throw Object.assign(new Error('refused (EPERM)'), { code: 'EPERM', syscall: 'rmdir' }); } };
  const { service: failing } = lab(t, { store: mixed, gate: (dir, options) => { mixedTries += 1; return labGate(dir, { ...options, lockHooks: thenFails }); },
    limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 10 } });
  const lost = collector();
  assert.equal(await codeOf(failing.spot(RIVER, lost.send)), 'LAB_RECORD_FAILED');
  assert.deepEqual([mixedTries, lost.sent.length, ledgerRows(mixed).length, recent(mixed).length], [2, 0, 0, 0]);
  // The poll on the same schedule: the reclaim step's EPERM leaves the gate as its error (the gate route's 500 ERROR),
  // not "ask again".
  const polled = createOwnedTempDir('lab-service');
  fs.mkdirSync(training(polled, 'drill.lock.d'), { recursive: true });
  fs.writeFileSync(path.join(training(polled, 'drill.lock.d'), 'pid'), '4194300');
  let polledJudged = 0, polledTries = 0;
  const pollThenFails = { platform: 'win32',
    judgeRead: (stage) => { if (stage === 'decided' && ++polledJudged === 1) throw Object.assign(new Error('refused (EBUSY)'), { code: 'EBUSY', syscall: 'open' }); },
    beforeRmdir: () => { throw Object.assign(new Error('refused (EPERM)'), { code: 'EPERM', syscall: 'rmdir' }); } };
  const { service: polling } = lab(t, { store: polled, gate: (dir, options) => { polledTries += 1; return labGate(dir, { ...options, lockHooks: pollThenFails }); },
    limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 10 } });
  const answer = await polling.gate().then((value) => value, (error) => `${error.code} ${error.syscall}`);
  assert.deepEqual([answer, polledTries], ['EPERM rmdir', 2]);
});

// #384: what a caller sees over HTTP (tools/drill-server.js and main's code → status table). On the schedule above —
// the first try's judging read refused (EBUSY), the retry's reclaim step failing (EPERM) — the content route answers
// 503 LAB_RECORD_FAILED and the poll 500 ERROR. Refused to the end instead (every try's judging read), the content
// route answers 409 LOCKED and the poll 200 "ask again". Nothing is recorded or sent.
test('#384: over HTTP a lab request whose retry meets a reclaim step that fails is 503 LAB_RECORD_FAILED, and the poll 500 ERROR', async (t) => {
  const TOKEN = 'lab-service-http';
  const seen = [];
  for (const [schedule, route] of [['mixed', 'spot'], ['mixed', 'gate'], ['refused', 'spot'], ['refused', 'gate']]) {
    const store = createOwnedTempDir('lab-service');
    fs.mkdirSync(training(store, 'drill.lock.d'), { recursive: true });
    fs.writeFileSync(path.join(training(store, 'drill.lock.d'), 'pid'), '4194300');
    let judged = 0, tries = 0;
    const lockHooks = { platform: 'win32',
      judgeRead: (stage) => {
        if (stage === 'decided' && (++judged === 1 || schedule === 'refused')) throw Object.assign(new Error('refused (EBUSY)'), { code: 'EBUSY', syscall: 'open' });
      },
      beforeRmdir: () => { throw Object.assign(new Error('refused (EPERM)'), { code: 'EPERM', syscall: 'rmdir' }); } };
    const { service } = lab(t, { store, gate: (dir, options) => { tries += 1; return labGate(dir, { ...options, lockHooks }); },
      limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: schedule === 'refused' ? 2 : 10 } });
    const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
    t.after(() => handle.close());
    const content = route === 'spot';
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, {
      method: content ? 'POST' : 'GET',
      headers: { 'x-drill-token': TOKEN, ...(content ? { 'content-type': 'application/json' } : {}) },
      body: content ? JSON.stringify(RIVER) : undefined,
    });
    const answer = await response.json();
    // The mixed schedule takes exactly two tries; refused to the end, more than one.
    seen.push([schedule, route, response.status, answer, schedule === 'mixed' ? tries : tries > 1, ledgerRows(store).length, recent(store).length]);
  }
  assert.deepEqual(seen, [
    ['mixed', 'spot', 503, { ok: false, code: 'LAB_RECORD_FAILED' }, 2, 0, 0],
    ['mixed', 'gate', 500, { ok: false, code: 'ERROR' }, 2, 0, 0],
    ['refused', 'spot', 409, { ok: false, code: 'LOCKED' }, true, 0, 0],
    ['refused', 'gate', 200, { ok: true, locked: false, retry: true }, true, 0, 0],
  ]);
  // An install step refused before the gate enters (the temporary directory's `mkdir`, the pid write into it; `EPERM`)
  // leaves as its error over HTTP too: content 503 LAB_RECORD_FAILED, the poll 500 ERROR; nothing recorded or sent.
  const installs = [];
  for (const [step, route] of [['mkdir', 'spot'], ['mkdir', 'gate'], ['pid', 'spot'], ['pid', 'gate']]) {
    const store = createOwnedTempDir('lab-service');
    const isTmp = (file) => path.basename(file).startsWith('drill.lock.d.') && file.endsWith('.tmp');
    let refused = 0;
    const refusal = () => Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM', syscall: step === 'mkdir' ? 'mkdir' : 'open' });
    const { service } = lab(t, { store, limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 2 } });
    const handle = await startDrillServer({ storeDir: store, token: TOKEN, labService: service });
    t.after(() => handle.close());
    const realMkdir = fs.mkdirSync, realWrite = fs.writeFileSync;
    const mkdir = t.mock.method(fs, 'mkdirSync', function mkdirRefused(file, ...rest) {
      if (step === 'mkdir' && isTmp(String(file))) { refused += 1; throw refusal(); }
      return realMkdir.call(this, file, ...rest);
    });
    const write = t.mock.method(fs, 'writeFileSync', function writeRefused(file, ...rest) {
      if (step === 'pid' && typeof file === 'string' && path.basename(file) === 'pid' && isTmp(path.dirname(file))) { refused += 1; throw refusal(); }
      return realWrite.call(this, file, ...rest);
    });
    const content = route === 'spot';
    let response, answer;
    try {
      response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, {
        method: content ? 'POST' : 'GET',
        headers: { 'x-drill-token': TOKEN, ...(content ? { 'content-type': 'application/json' } : {}) },
        body: content ? JSON.stringify(RIVER) : undefined,
      });
      answer = await response.json();
    } finally {
      mkdir.mock.restore();
      write.mock.restore();
    }
    installs.push([step, route, response.status, answer, refused > 0, ledgerRows(store).length, recent(store).length]);
  }
  assert.deepEqual(installs, [
    ['mkdir', 'spot', 503, { ok: false, code: 'LAB_RECORD_FAILED' }, true, 0, 0],
    ['mkdir', 'gate', 500, { ok: false, code: 'ERROR' }, true, 0, 0],
    ['pid', 'spot', 503, { ok: false, code: 'LAB_RECORD_FAILED' }, true, 0, 0],
    ['pid', 'gate', 500, { ok: false, code: 'ERROR' }, true, 0, 0],
  ]);
});

// #384: a reclaim that leaves the lock's directory (its rmdir meets a name that is not the lock's) is the engine's
// ordinary "not this time": LOCKED, which the lab tries again. Here the directory is cleared between the tries, the way
// a later reclaim would; the next try takes the lock, records and sends once.
test('#384: a lab request whose reclaim leaves the drill lock\'s directory tries again and gets in once it is gone', async (t) => {
  const store = createOwnedTempDir('lab-service');
  const lockDir = training(store, 'drill.lock.d');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'pid'), '4194300');
  let left = 0, tries = 0;
  const leaves = { platform: 'win32', beforeRmdir: (dir) => { if (left === 0) { left += 1; fs.writeFileSync(path.join(dir, 'not-the-lock'), ''); } } };
  const gate = async (dir, options) => {
    tries += 1;
    try { return await labGate(dir, { ...options, lockHooks: leaves }); } finally { if (tries === 1) fs.rmSync(lockDir, { recursive: true, force: true }); }
  };
  const { service } = lab(t, { store, gate, limits: { ...LAB_LIMITS, lockRetryMs: 5, lockRetries: 10 } });
  const sink = collector();
  const spot = await service.spot(RIVER, sink.send);
  assert.equal(typeof spot.spotId, 'string');
  assert.deepEqual([left, tries, sink.sent.length, ledgerRows(store).map((row) => row.spotKey)], [1, 2, 1, KEYS]);
  assert.deepEqual(recent(store).map((row) => row.spotKey).sort(), [...KEYS].sort(), 'both chart views are in the recent views');
  assert.equal(fs.existsSync(lockDir), false);
});

// #384 on Windows, for real: PowerShell holds the pid file of a drill lock whose owner is dead without sharing anything.
// The gate's one try is refused (LOCKED, which the lab tries again later); once the program lets go, it takes the lock.
test('#384 Windows: the gate fails LOCKED while a program holds the drill lock\'s pid file without sharing, and enters once it lets go', async (t) => {
  if (process.platform !== 'win32') { t.skip('Windows sharing modes'); return; }
  const store = createOwnedTempDir('lab-service');
  const pidFile = path.join(training(store, 'drill.lock.d'), 'pid');
  fs.mkdirSync(path.dirname(pidFile), { recursive: true });
  fs.writeFileSync(pidFile, '4194300');
  const holder = holdWithoutSharing(pidFile, { goFile: path.join(createOwnedTempDir('lab-service-go'), 'go'), holdMs: 0 });
  const realOpen = fs.openSync;
  const opens = [];
  try {
    await holder.held;
    // The engine's own judging read opens the pid file (fs.openSync): what each open of it met is recorded.
    fs.openSync = function openWatched(file, ...rest) {
      try { const fd = realOpen.call(this, file, ...rest); if (sameFile(file, pidFile)) opens.push('opened'); return fd; } catch (error) {
        if (sameFile(file, pidFile)) opens.push(error.code);
        throw error;
      }
    };
    let entered = 0;
    const refused = await labGate(store, { entered: () => { entered += 1; } }).then(() => 'entered', (error) => error.code ?? error.message);
    fs.openSync = realOpen;
    t.diagnostic(`node ${process.versions.node}: ${refused}; opens of the pid file ${opens.join(',')}`);
    assert.deepEqual(opens, ['EBUSY'], 'the gate\'s judging read of the pid file was not refused by the sharing violation');
    assert.deepEqual([refused, entered], ['LOCKED', 0]);
    assert.deepEqual(fs.readdirSync(path.dirname(pidFile)), ['pid'], 'the refused try changed the lock');
    holder.go();
    assert.equal(await holder.closed, 0, holder.output());
    assert.equal(await labGate(store, { entered: () => { entered += 1; } }).then(() => 'entered', (error) => error.code ?? error.message), 'entered');
    assert.equal(entered, 1);
    assert.equal(fs.existsSync(training(store, 'drill.lock.d')), false);
  } finally {
    fs.openSync = realOpen;
    await holder.stop();
  }
});
