// When a study service that nobody asks anything of ends by itself (#613): the rule (tools/study-idle.js) on a clock of the test's,
// the bound it is given (tools/lab-service.js UNWATCHED_WORK_MS), and what the lab says is under way (`working`).
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createIdleRule } from '../tools/study-idle.js';
import { LAB_LIMITS, LONGEST_SOLVE_MS, PREFLOP_ICM_DEADLINE_FACTOR, UNWATCHED_WORK_MS, preflopDeadlineMs } from '../tools/lab-service.js';
import { THREEWAY_DEADLINES } from '../training/solver/threeway-limits.js';
import { labGate } from '../tools/drill-cli.js';
import { createPushFoldLab } from '../tools/pushfold-lab-service.js';
import { FOLD, pushed } from './helpers/lab-analysis-game.mjs';
import { lab, recorded, sleep, states, stub, thread, until } from './helpers/lab-analysis-service.mjs';

// (The lab keeps nothing in the event loop: see test/lab-service.test.js.)
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const MINUTE = 60_000;
/** A service of ten minutes, looked at every minute: `run` says after how many minutes it ends, or null within `most`. */
function service({ bound = { workMs: 120 * MINUTE }, everyMs = MINUTE } = {}) {
  const clock = { now: 5_000_000 };
  const rule = createIdleRule({ idleMs: 10 * MINUTE, ...bound, now: () => clock.now });
  const look = ({ parent = false, working = false } = {}, ms = everyMs) => { clock.now += ms; return rule.due({ parent, working }); };
  const run = (what, most = 1000) => { for (let k = 1; k <= most; k += 1) if (look(typeof what === 'function' ? what(k) : what)) return k; return null; };
  return { clock, rule, look, run };
}

test('nothing asked and nothing under way: it ends after ten minutes, and not a look before', () => {
  assert.equal(service().run({}), 10);
});

test('a request, or a live game, starts the ten minutes again', () => {
  const it = service();
  assert.equal(it.run({}, 9), null);
  it.rule.asked();
  assert.equal(it.run({}, 9), null);
  assert.equal(it.look(), true);
  const other = service();
  assert.equal(other.run((k) => ({ parent: k <= 400 })), 410, 'a game that is played keeps it for as long as it is');
  assert.equal(service().run((k) => ({ parent: k === 6 })), 16, 'and one seen once, after a while of nothing, from then on');
  // a request between two looks counts from when it came, not from the look before it
  const between = service();
  assert.equal(between.look({}, MINUTE), false);
  between.clock.now += MINUTE - 1;
  between.rule.asked();
  assert.equal(between.look({}, 10 * MINUTE - 1), false);
  assert.equal(between.look({}, 1), true);
});

test('work under way keeps it, and the ten minutes run from the last look that saw it', () => {
  assert.equal(service().run((k) => ({ working: k <= 45 })), 55);
  // seen again before the ten minutes are over (the gap between two solves is no end)
  assert.equal(service().run((k) => ({ working: k % 9 === 0 && k <= 45 })), 55);
});

test('work that never ends keeps it for no longer than the bound after the last request or live game: then the ten minutes run', () => {
  // (Under way at every look: the last one that counts is the one before the bound.)
  assert.equal(service().run({ working: true }), 129);
  assert.equal(service({ bound: { workMs: 1 } }).run({ working: true }), 10, 'a bound of nothing: as if nothing were under way');
  // asked for again within it: the bound starts again
  const it = service();
  assert.equal(it.run({ working: true }, 100), null);
  it.rule.asked();
  assert.equal(it.run({ working: true }), 129);
  // and a game that was played meanwhile
  assert.equal(service().run((k) => ({ working: true, parent: k === 100 })), 229);
});

test('a clock set back puts nothing off: what had passed stays passed', () => {
  const it = service();
  assert.equal(it.run({ working: true }, 119), null);
  it.clock.now -= 24 * 60 * MINUTE;
  assert.equal(it.look({ working: true }, 0), false);
  assert.equal(it.run({ working: true }), 10);
  const quiet = service();
  assert.equal(quiet.run({}, 6), null);
  quiet.clock.now -= 60 * MINUTE;
  assert.equal(quiet.look({}, 0), false);
  assert.equal(quiet.run({}), 4);
});

test('a machine that slept: with work under way it goes on after less than the bound, and ends after more', () => {
  const it = service();
  assert.equal(it.look({ working: true }, 90 * MINUTE), false);
  assert.equal(it.look({ working: true }, 29 * MINUTE), false);
  const long = service();
  assert.equal(long.look({ working: true }, 121 * MINUTE), true);
  assert.equal(service().look({}, 11 * MINUTE), true, 'with nothing under way, as ever');
});

test('the bound comes from the limits of the lab: four of the longest solve it lets be, which none of its kinds is longer than; a service has it unless a test says another', () => {
  const { flop, preflop } = LAB_LIMITS;
  const kinds = { postflop: LAB_LIMITS.deadlineMs + LAB_LIMITS.runGraceMs, flop: flop.deadlineMs + flop.runGraceMs, threeway: Math.max(...Object.values(THREEWAY_DEADLINES)),
    preflop: preflopDeadlineMs(preflop, 9, {}) + preflop.graceMs, headsUp: preflopDeadlineMs(preflop, 2, {}) + preflop.graceMs };
  assert.equal(PREFLOP_ICM_DEADLINE_FACTOR > 1, true);
  assert.equal(LONGEST_SOLVE_MS, Math.max(...Object.values(kinds)));
  assert.equal(UNWATCHED_WORK_MS, 4 * LONGEST_SOLVE_MS);
  // and it is the one a service has that is told of no other
  const minutes = UNWATCHED_WORK_MS / MINUTE;
  assert.equal(service({ bound: {} }).run({ working: true }), minutes + 9);
});

// ---- what is under way ------------------------------------------------------------------------------------------------
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 5 };
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Qs', '8d', '3c', '7h', '2s'], tree: 'light' };
test('a postflop solve is under way as it starts and runs and while it is told to go on; one that stands, failed, was lost or was replaced is not', async (t) => {
  const { service: it, workers } = await lab(t, { solvers: [{ hold: true }] });
  const spot = (await it.spot(RIVER, () => {})).spotId;
  const started = it.solve({ spotId: spot, iterations: 100 });
  await until(() => workers.length === 1, 'its solver is made');
  assert.equal(it.working(), true, 'it starts');
  await started;
  assert.equal(it.working(), true, 'it runs');
  workers[0].finish();
  assert.equal(it.working(), false, 'it stands, and is there to be looked at');
  const more = it.solve({ spotId: spot, iterations: 500 });
  await until(() => workers[0].posted.some(({ type }) => type === 'more'), 'it is told to go on');
  assert.equal(it.working(), true, 'told to go on, it says it stands until its solver answers');
  workers[0].emit('message', { event: 'failed', code: 'SOLVER_INTERNAL' });
  assert.equal(it.working(), false, 'it failed');
  workers[0].emit('exit', 1);
  await assert.rejects(more, { code: 'LAB_FAILED' });
  await it.solve({ spotId: spot, iterations: 100 });
  assert.equal(it.working(), true);
  workers[1].emit('exit', 1);
  assert.equal(it.working(), false, 'its solver was lost');
});

test('a flop solve is under way before its solver has answered the start', async (t) => {
  const { service: it, workers } = await lab(t, { solvers: [{ hold: true, quiet: 'start' }] });
  const spot = (await it.spot(FLOP, () => {})).spotId;
  const started = it.solve({ spotId: spot, iterations: 100 }, () => {});
  await until(() => workers[0]?.answer, 'its solver is asked to start');
  assert.equal(it.working(), true);
  workers[0].answer();
  await started;
  assert.equal(it.working(), true);
  workers[0].finish();
  assert.equal(it.working(), false);
});

test('a preflop solve is under way until its result is in, or it is stopped; a push/fold one until it is done', async (t) => {
  const made = [];
  const pushFold = createPushFoldLab({ makeThread: () => { made.push(thread({ hangs: true })); return made.at(-1); } });
  const { service: it, workers } = await lab(t, { pushFold });
  const { solveId } = (await it.preflopSolve({ seats: 2, stacksBb: [15, 15], anteBbPercent: 0, payouts: null }, () => {})).preflop;
  assert.equal(it.working(), true);
  workers[0].emit('message', { event: 'done', status: null });
  assert.deepEqual([(await it.preflopStatus(solveId, () => {})).preflop.state, it.working()], ['finishing', true], 'its result is on its way');
  await it.preflopStop(solveId, () => {});
  assert.equal(it.working(), false);
  await it.pushfoldSolve({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  assert.equal(it.working(), true);
  made[0].emit('message', { event: 'done', progress: { phase: 'done' }, result: {} });
  assert.equal(it.working(), false, 'it stands');
});

test('an analysis is under way from its start to its end, between two decisions and while it waits for somebody else\'s drill lock included; one that is over is not', async (t) => {
  let refused = null;
  const gate = async (...args) => { if (refused !== null) { refused += 1; throw Object.assign(new Error('somebody has the lock'), { code: 'LOCKED' }); } return labGate(...args); };
  const { service: it, workers, start, over } = await lab(t, { gate, limits: { ...LAB_LIMITS, lockRetryMs: 2, lockRetries: 2 }, solvers: [{ hold: true }, {}, {}] });
  assert.equal(it.working(), false);
  const run = await start();
  await until(() => workers.length === 1, 'the solve begins');
  assert.equal(it.working(), true);
  // Its solver is done, and what it came to cannot be put on record yet: no solver of its lives, and the run waits.
  refused = 0;
  workers[0].finish();
  await until(() => refused > 20, 'the run waits for the lock');
  assert.deepEqual([workers[0].terminated > 0, it.working(), workers.length], [true, true, 1]);
  refused = null;
  await over(run);
  assert.equal(it.working(), false);
});

test('an analysis that was stopped is not under way any more, though its solver is not seen to be gone', async (t) => {
  let stays = true;
  const createWorker = () => { const worker = stub({ hold: true }); worker.terminate = () => (stays ? new Promise(() => {}) : Promise.resolve()); return worker; };
  const { service: it, start } = await lab(t, { createWorker, limits: { ...LAB_LIMITS, terminateMs: 10 } });
  const run = await start();
  await sleep(30);
  assert.equal(it.working(), true);
  await it.analysisStop(run.id, () => {});
  assert.equal(it.working(), false);
  // (It can be ended after all, so the lab can close.)
  stays = false;
  await sleep(30);
});

test('a push/fold decision of an analysis, whose thread answers nothing, is under way as the run is', async (t) => {
  const { service: it, start } = await lab(t, { hands: [pushed(FOLD)], makeAnalysisThread: () => thread({ hangs: true }) });
  const run = await start();
  await sleep(30);
  assert.equal(it.working(), true);
  await it.analysisStop(run.id, () => {});
  assert.equal(it.working(), false);
});

test('a run that ended with its service, as an unwatched one does at the bound, keeps what is settled, and the next service goes on from there', async (t) => {
  const first = await lab(t, { solvers: [{}, { hold: true }] });
  await first.start();
  await until(() => first.workers.length === 2, 'the second solve begins');
  await first.service.dispose();
  assert.equal(first.service.working(), false);
  const kept = states(recorded(first.store).decisions);
  assert.equal(kept.filter((row) => row.endsWith(' solved')).length, 1);
  const next = await lab(t, { store: first.store, solvers: [{}, {}] });
  const run = await next.start();
  assert.equal(run.done, kept.filter((row) => !row.endsWith(' pending')).length, 'what was settled is');
  assert.equal((await next.over(run)).state, 'done');
  assert.equal(next.workers.length, kept.filter((row) => row.endsWith(' pending')).length, 'only the rest is solved');
});
