// The analysis of a tournament that pays several places, in the lab service (#545 PR-C; tools/lab-service.js, tools/lab-analysis.js):
// a decision's two solves, one after the other under the rules of any solve of the analysis, what is on record when either gives
// nothing, and what the answers say of the prizes. (What a run is and how it ends: test/lab-analysis-service.test.js.)
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { labGate } from '../tools/drill-cli.js';
import { startAnalysisWorker } from '../tools/lab-analysis.js';
import { LAB_LIMITS } from '../tools/lab-service.js';
import { startLabSolver } from '../tools/lab-solver-process.js';
import { TRIPLE_FILE } from '../tools/pushfold-tables.js';
import { documentState } from '../training/solver/analysis-record.js';
import { ICM_PUSH, FOLD, GAME, SRP, pushed, scripted } from './helpers/lab-analysis-game.mjs';
import { documentState as documentStateV1 } from './helpers/lab-analysis-record-v1.mjs';
import { DONE, FILE, SNG, codeOf, lab, measured, measuring, paidFor, recorded, sleep, states, stub, thread, until } from './helpers/lab-analysis-service.mjs';
import { pushedRow, unsolvedRow } from './helpers/lab-analysis-rows.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

let srp = null;
/** The lab over a hand of a tournament with prizes for three of its six seats. */
async function prized(t, options = {}) {
  srp ??= (await scripted([SRP], { payouts: 'sng-50-30-20' }))[0];
  return lab(t, { hands: [srp], terms: SNG, ...options });
}
const starts = (workers) => workers.map((worker) => worker.posted[0]).map(({ type, spec, active }) => [type, spec.street, spec.utility?.kind ?? 'chips', active]);
const PAIRS = ['flop', 'turn', 'river'].flatMap((street) => [['start', street, 'chips', 2], ['start', street, 'icm', 2]]);

test('a run says the JavaScript kernel while a flop is solved for the prizes, whose own solve says no engine (#568)', async (t) => {
  const { store, service, workers, start } = await prized(t, { solvers: [{ hold: true, first: { engine: 'wasm' } }, { hold: true }, { hold: true }, { hold: true }] });
  const run = await start();
  const current = async () => (await service.analysisRun(run.id, () => {})).run.current;
  const pass = async (count) => {
    await until(() => workers.length === count && workers[count - 1].posted.length > 0, `solve ${count} begins`);
    await sleep(10);
    return current();
  };
  assert.deepEqual(await pass(1), { id: '1:7', street: 'flop', kind: 'postflop', engine: 'wasm' });
  workers[0].finish();
  assert.deepEqual(await pass(2), { id: '1:7', street: 'flop', kind: 'postflop', engine: 'js' });
  workers[1].finish();
  // (A turn's solves say none, in chips and for the prizes.)
  assert.deepEqual(await pass(3), { id: '1:10', street: 'turn', kind: 'postflop' });
  workers[2].finish();
  assert.deepEqual(await pass(4), { id: '1:10', street: 'turn', kind: 'postflop' });
  await service.analysisStop(run.id, () => {});
  assert.doesNotMatch(fs.readFileSync(path.join(store, FILE), 'utf8'), /engine/);
});

test('every decision is solved in chips and then for the prizes, each with a solver of its own, and is one row', async (t) => {
  const { store, service, workers, start, over } = await prized(t, { solvers: [{ gap: 0.25 }, { gap: 0.5, status: { ...DONE, iteration: 90, exploitabilityShare: 0.002 } }, { gap: 0.25 }] });
  assert.equal((await over(await start())).state, 'done');
  assert.deepEqual(starts(workers), PAIRS);
  // The second solve is of the first one's game, with every seat's stack and the prizes in it.
  for (let k = 0; k < workers.length; k += 2) {
    const [{ spec: chips }, { spec: { utility, ...rest } }] = [workers[k].posted[0], workers[k + 1].posted[0]];
    assert.deepEqual(rest, chips);
    assert.deepEqual([utility.payouts, utility.stacks.length, Object.hasOwn(utility, 'contested')], [[5000, 3000, 2000], 6, false]);
    assert.deepEqual(workers[k].posted.at(-1).path, workers[k + 1].posted.at(-1).path);
    assert.equal(workers[k].terminated, 1);
  }
  const doc = recorded(store);
  assert.equal(documentState(doc, GAME), 'ok');
  assert.deepEqual(states(doc.decisions), ['1:3 excluded stack-range', '1:7 solved', '1:10 solved', '1:13 solved']);
  const [, flop, turn] = doc.decisions;
  assert.deepEqual([flop.prizes, flop.side, flop.value.lossBb, flop.value.lossPool], [{ basis: 'icm', contested: 10000, rest: [5000, 3000, 2000] }, null, { chip: 0.25, prize: 0.5 }, Math.round((0.5 / 600) * 1e10)]);
  assert.deepEqual([flop.measured.iterations, flop.measured.prize], [120, { tree: 'light', exploitability: 0.002, iterations: 90, stopped: 'goal' }]);
  assert.deepEqual([turn.value.lossBb, turn.measured.prize.tree], [{ chip: 0.25, prize: 0.25 }, 'standard']);
  const { analysis, summary, terms, rules } = await service.analysis(GAME, () => {});
  assert.deepEqual([terms, rules], [{ shares: [5000, 3000, 2000], result: { place: 2, placeTo: 3, share: 0.25 } }, '2']);
  assert.deepEqual([summary.totals.lossBb, summary.totals.by, summary.totals.lossPool], [{ chip: 0.75, prize: 1 }, { 'winner-take-all': 0, flat: 0, linear: 0, icm: 3 }, analysis.decisions.slice(1).reduce((sum, { value }) => sum + value.lossPool, 0)]);
  // (The host's own cards and the board's are the only ones; the spot of the prizes is not said.)
  assert.equal(JSON.stringify([doc, analysis]).includes('utility'), false);
});

test('a tournament with an ante is planned with the ante it was set to', async (t) => {
  const [hand] = await scripted([SRP], { payouts: 'sng-50-30-20', ante: 100 });
  const { store, workers, start, over } = await lab(t, { hands: [hand], terms: { ...SNG, ante: { bbPercent: 100 } } });
  assert.equal((await over(await start())).state, 'done');
  assert.deepEqual(states(recorded(store).decisions), ['1:3 excluded stack-range', '1:7 solved', '1:10 solved', '1:13 solved']);
  // Two and a half from each, half a big blind of the small blind's and one of ante.
  assert.equal(workers[0].posted[0].spec.pot, 6.5);
  assert.deepEqual(recorded(store).decisions.map(({ shown }) => shown.anteBb), [1, 1, 1, 1]);
  // Hands with an ante in a tournament that is on record without one: two records that do not agree.
  const none = await lab(t, { hands: [hand], terms: SNG });
  assert.equal((await none.over(await none.start())).state, 'done');
  assert.deepEqual([states(recorded(none.store).decisions), none.workers.length], [['1:3 excluded unreadable', '1:7 excluded unreadable', '1:10 excluded unreadable', '1:13 excluded unreadable'], 0]);
});

test('what a tournament paid is told as it is read, and an answer goes without it when it is not', async (t) => {
  let terms = SNG;
  const { store, service, start, over } = await prized(t, { readTerms: async () => { if (terms instanceof Error) throw terms; return structuredClone(terms); } });
  await over(await start());
  const told = async () => (await service.analysis(GAME, () => {})).terms;
  terms = { ...SNG, result: null };
  assert.deepEqual(await told(), { shares: [5000, 3000, 2000], result: null });
  terms = { ...SNG, result: { place: 4, placeTo: 4 } };
  assert.deepEqual((await told()).result, { place: 4, placeTo: 4, share: 0 });
  for (const gone of [Object.assign(new Error('gone'), { code: 'REPLAY_NOT_FOUND' }), Object.assign(new Error('broken'), { code: 'REPLAY_UNAVAILABLE' }), null]) {
    terms = gone;
    const { analysis, ...rest } = await service.analysis(GAME, () => {});
    assert.deepEqual([rest.terms, analysis.decisions.length], [null, 4]);
  }
  // A start asks for them as for the hands: without them nothing is planned, and what is on record stays.
  const kept = fs.readFileSync(path.join(store, FILE));
  terms = Object.assign(new Error('broken'), { code: 'REPLAY_UNAVAILABLE' });
  assert.equal(await codeOf(start()), 'REPLAY_UNAVAILABLE');
  assert.ok(fs.readFileSync(path.join(store, FILE)).equals(kept));
  // While a measurement run is open they are not said either: nothing is.
  terms = SNG;
  measuring(store);
  assert.equal(await codeOf(service.analysis(GAME, () => {})), 'GRID_LOCKED');
  measured(store);
  // One that opens as they are read is met by the answer's own hold.
  const late = await prized(t, { store, readTerms: async () => { measuring(store); return structuredClone(SNG); } });
  assert.equal(await codeOf(late.service.analysis(GAME, () => {})), 'GRID_LOCKED');
  measured(store);
});

test('a decision without a value in chips has no second solve, one without a value for the prizes has none at all', async (t) => {
  const short = { status: { ...DONE, stopped: 'target', exploitabilityShare: 0.02 } };
  const cut = { status: { ...DONE, stopped: 'deadline' } };
  const { store, workers, start, over } = await prized(t, { solvers: [short, {}, short, {}, cut, {}, {}] });
  assert.equal((await over(await start())).state, 'done');
  assert.deepEqual(starts(workers).map(([, street, utility]) => `${street} ${utility}`), ['flop chips', 'turn chips', 'turn icm', 'river chips', 'river icm']);
  const rows = recorded(store).decisions.slice(1);
  assert.deepEqual(rows.map(({ status, cause, side, value }) => [status, cause, side, value]), [['not-solved', 'accuracy', 'chip', null], ['not-solved', 'accuracy', 'prize', null], ['not-solved', 'deadline', 'prize', null]]);
  assert.deepEqual(rows.map(({ measured: of }) => [of.exploitability, of.prize && of.prize.exploitability]), [[0.02, null], [0.0025, 0.02], [0.0025, null]]);
  // What came out too rough would again; the one that was cut off is solved again, both of it.
  assert.equal((await over(await start())).state, 'done');
  assert.deepEqual(starts(workers).slice(5).map(([, street, utility]) => `${street} ${utility}`), ['river chips', 'river icm']);
  assert.deepEqual(states(recorded(store).decisions).at(-1), '1:13 solved');
});

test('a solver that does not start fails its own decision, whichever solve it was for, and the next one comes', async (t) => {
  for (const [nth, side] of [[0, 'chip'], [1, 'prize']]) {
    const made = [];
    const { store, start, over } = await prized(t, { createWorker: () => { made.push(stub()); if (made.length === nth + 1) throw new Error('no child'); return made.at(-1); } });
    assert.equal((await over(await start())).state, 'done');
    const [, flop, turn, river] = recorded(store).decisions;
    assert.deepEqual([flop.status, flop.cause, flop.side, flop.measured === null, turn.status, river.status], ['not-solved', 'failed', side, side === 'chip', 'solved', 'solved'], side);
    assert.equal(made.length, side === 'chip' ? 5 : 6);
  }
});

test('nothing of a decision is on record until both of its solves are over, and a stop in between leaves it as it was', async (t) => {
  for (const nth of [1, 2]) {
    const { store, service, workers, start, over } = await prized(t, { solvers: [...Array(nth - 1).fill({}), { hold: true }, {}] });
    const run = await start();
    await until(() => workers.length === nth && workers[nth - 1].posted.length > 0, 'the solve begins');
    const kept = fs.readFileSync(path.join(store, FILE));
    assert.deepEqual(states(recorded(store).decisions)[1], '1:7 pending');
    const { run: now } = await service.analysisRun(run.id, () => {});
    // (The second solve of a flop is named as the JavaScript kernel's, #568; this stub says nothing of the first.)
    assert.deepEqual([now.done, now.current], [1, { id: '1:7', street: 'flop', kind: 'postflop', ...(nth === 2 ? { engine: 'js' } : {}) }]);
    assert.deepEqual([(await service.analysisStop(run.id, () => {})).run.state], ['stopped']);
    workers[nth - 1].finish();
    await until(() => workers[nth - 1].terminated > 0, 'its solver is ended');
    await sleep(30);
    assert.deepEqual([workers.length, fs.readFileSync(path.join(store, FILE)).equals(kept)], [nth, true], 'a late answer starts nothing and writes nothing');
    assert.equal((await over(await start())).state, 'done');
    assert.equal(workers.length, nth + 6, 'both are solved again');
  }
});

test('a measurement run that opens during either solve, or between them, ends the run with nothing of the decision on record', async (t) => {
  for (const nth of [1, 2]) {
    const { store, service, workers, start } = await prized(t, { solvers: [...Array(nth - 1).fill({}), { hold: true }, {}] });
    const run = await start();
    await until(() => workers.length === nth && workers[nth - 1].posted.length > 0, 'the solve begins');
    const kept = fs.readFileSync(path.join(store, FILE));
    measuring(store);
    workers[nth - 1].finish();
    await until(() => workers[nth - 1].terminated > 0, 'the solve is over');
    await sleep(50);
    assert.deepEqual([workers.length, fs.readFileSync(path.join(store, FILE)).equals(kept)], [nth, true]);
    measured(store);
    const { run: ended } = await service.analysisRun(run.id, () => {});
    assert.deepEqual([ended.state, ended.code, ended.done], ['stopped', 'GRID_LOCKED', 1]);
  }
});

test('a start in the place of the run, and the closing of the lab, leave nothing of a second solve', async (t) => {
  const { store, workers, start, over } = await prized(t, { solvers: [{}, { hold: true }, {}] });
  const run = await start();
  await until(() => workers.length === 2 && workers[1].posted.length > 0, 'the second solve begins');
  const next = await start({ replace: run.id });
  workers[1].finish();
  assert.equal(workers[1].terminated > 0, true);
  assert.equal((await over(next)).state, 'done');
  assert.equal(workers.length, 8);
  assert.deepEqual(starts(workers).slice(2), PAIRS);
  const closed = await prized(t, { solvers: [{}, { hold: true }, {}] });
  await closed.start();
  await until(() => closed.workers.length === 2 && closed.workers[1].posted.length > 0, 'the second solve begins');
  const kept = fs.readFileSync(path.join(closed.store, FILE));
  await closed.service.dispose();
  closed.workers[1].finish();
  await sleep(30);
  assert.deepEqual([closed.workers.length, closed.workers[1].terminated > 0, fs.readFileSync(path.join(closed.store, FILE)).equals(kept)], [2, true, true]);
  assert.equal(documentState(recorded(store), GAME), 'ok');
});

test('a solver of either solve that is not seen to go ends the run, and nothing is started after it', async (t) => {
  for (const nth of [1, 2]) {
    const { store, workers, start, over } = await prized(t, { solvers: [...Array(nth - 1).fill({}), { terminates: false }, {}], limits: { ...LAB_LIMITS, terminateMs: 20 } });
    const ended = await over(await start());
    assert.deepEqual([ended.state, ended.code, workers.length], ['failed', 'LAB_STUCK', nth]);
    assert.equal(states(recorded(store).decisions)[1], '1:7 pending');
    workers[nth - 1].terminate = async () => {};
  }
});

test('a game that starts between the two solves, or during the second, has it on one thread', async (t) => {
  let playing = false;
  const { workers, start, over } = await prized(t, { playing: () => playing, solvers: [{}, { hold: true }, {}, { hold: true }, {}], limits: { ...LAB_LIMITS, gameEveryMs: 5 } });
  const run = await start();
  await until(() => workers.length === 2 && workers[1].posted.length > 0, 'the second solve begins');
  playing = true;
  await until(() => workers[1].posted.some(({ type, active }) => type === 'threads' && active === 1), 'it goes on with one');
  workers[1].finish();
  await until(() => workers.length === 4 && workers[3].posted.length > 0, 'the next decision\'s second');
  workers[3].finish();
  assert.equal((await over(run)).state, 'done');
  assert.deepEqual(starts(workers).map(([, , , active]) => active), [2, 2, 1, 1, 1, 1]);
});

test('where the chips say what the prizes do there is one solve, and what it lost of the pool is said by what is contested', async (t) => {
  // Two are left of a table that pays three: only the first place is worth more.
  const { store, workers, service, start, over } = await lab(t, { hands: paidFor([pushed(FOLD)]), terms: SNG });
  assert.equal((await over(await start())).state, 'done');
  const [row] = recorded(store).decisions;
  assert.deepEqual([row.status, row.prizes, row.measured.prize, row.value.prize, workers.length], ['solved', { basis: 'linear', contested: 2000, rest: [2000] }, null, null, 0]);
  assert.ok(row.value.lossBb.chip > 0.1);
  assert.ok(Math.abs(row.value.lossBb.prize - row.value.lossBb.chip / 5) < 0.0006, `${row.value.lossBb.prize}`);
  assert.ok(Math.abs(row.value.lossPool - (row.value.lossBb.chip / 5 / 25) * 1e10) < (0.0006 / 25) * 1e10);
  const { summary } = await service.analysis(GAME, () => {});
  assert.deepEqual([summary.totals.by.linear, summary.leaks.pressure.map(({ name }) => name)], [1, ['in-the-money']]);
  // Where all that are left are paid the same, chips are lost and no prize money is.
  const flat = await lab(t, { hands: paidFor([pushed(FOLD)], 2), terms: { ...SNG, payouts: { presetId: 'custom', shares: [5000, 5000] } } });
  assert.equal((await flat.over(await flat.start())).state, 'done');
  const [even] = recorded(flat.store).decisions;
  assert.deepEqual([even.prizes.basis, even.value.lossBb, even.value.lossPool], ['flat', { chip: row.value.lossBb.chip, prize: 0 }, 0]);
});

test('without the three-seat table a decision says what it was played for, and no thread is made', async (t) => {
  let threads = 0;
  const { store, start, over } = await lab(t, { hands: paidFor([pushed(ICM_PUSH)]), terms: SNG, pushFoldTablesDir: createOwnedTempDir('lab-analysis-tables'), makeAnalysisThread: () => { threads += 1; return thread(); } });
  assert.equal((await over(await start())).state, 'done');
  const [wanting] = recorded(store).decisions;
  assert.deepEqual([wanting.reason, wanting.prizes, threads], ['table-missing', { basis: 'icm', contested: 4000, rest: [3000, 1000] }, 0]);
});

test('what a push/fold decision lost for the prizes, and how well each of its two solves went, stays without the three-seat table', async (t) => {
  let threads = 0;
  const { store, start, over } = await lab(t, { hands: paidFor([pushed(ICM_PUSH)]), terms: SNG, pushFoldTablesDir: createOwnedTempDir('lab-analysis-tables'), makeAnalysisThread: () => { threads += 1; return thread(); } });
  assert.equal((await over(await start())).state, 'done');
  const doc = recorded(store);
  const [{ id, hand, at, decisionId, input, prizes, shown }] = doc.decisions;
  const own = { id, hand, at, decisionId, input, prizes, shown };
  // (Solved where the table was: a value of both, and one that the solve for the prizes was too rough for.)
  for (const settled of [{ ...pushedRow({ prizes, loss: 0.4, prize: 0.1, chosen: 'allin', best: 'fold' }), ...own }, { ...unsolvedRow('accuracy', { kind: 'pushfold', street: 'preflop', side: 'prize' }), ...own }]) {
    assert.ok(settled.measured.maxGainBb >= 0 && settled.measured.prize.maxGainBb >= 0);
    const there = { ...doc, decisions: [settled] };
    assert.equal(documentState(there, GAME), 'ok');
    fs.writeFileSync(path.join(store, FILE), JSON.stringify(there));
    assert.equal((await over(await start())).state, 'done');
    assert.deepEqual([recorded(store).decisions, threads], [[settled], 0]);
  }
});

const TRIPLE = process.env.PF_ALLIN3_FILE;
test('the second solve of a push/fold decision, stopped or met by a measurement run, leaves nothing of either on record', { skip: TRIPLE ? false : 'PF_ALLIN3_FILE is not set' }, async (t) => {
  // (The threads are told what to say; the table is read before one is made.)
  for (const cut of ['stop', 'measure']) {
    const threads = [];
    const { store, service, start, over } = await lab(t, { hands: paidFor([pushed(ICM_PUSH)]), terms: SNG, pushFoldTablesDir: path.dirname(TRIPLE), makeAnalysisThread: () => { threads.push(thread({ hangs: threads.length === 1 })); return threads.at(-1); } });
    const run = await start();
    await until(() => threads.length === 2 && threads[1].asked.includes('start'), 'the second solve begins');
    assert.deepEqual(states(recorded(store).decisions), ['1:0 pending']);
    const kept = fs.readFileSync(path.join(store, FILE));
    if (cut === 'stop') await service.analysisStop(run.id, () => {}); else measuring(store);
    threads[1].emit('message', { event: 'done', progress: { phase: 'done' }, result: {} });
    await until(() => threads[1].terminated > 0, 'its thread is ended');
    await sleep(50);
    assert.deepEqual([threads.length, fs.readFileSync(path.join(store, FILE)).equals(kept)], [2, true], cut);
    if (cut === 'measure') measured(store);
    const { run: ended } = await service.analysisRun(run.id, () => {});
    assert.deepEqual([ended.state, ended.code, ended.done], ['stopped', cut === 'stop' ? 'USER' : 'GRID_LOCKED', 0]);
    // Both are solved again.
    assert.equal((await over(await start())).state, 'done');
    assert.deepEqual([threads.length, states(recorded(store).decisions)], [4, ['1:0 solved']]);
  }
});

test('three seats, with two of three prizes still to be won: the lab\'s own thread solves both, and each says how well', { skip: TRIPLE ? false : 'PF_ALLIN3_FILE is not set', timeout: 600_000 }, async (t) => {
  assert.equal(path.basename(TRIPLE), TRIPLE_FILE);
  const threads = [];
  const { store, start, over } = await lab(t, { hands: paidFor([pushed(ICM_PUSH)]), terms: SNG, pushFoldTablesDir: path.dirname(TRIPLE),
    makeAnalysisThread: (options) => { threads.push([]); const one = startAnalysisWorker(options); const post = one.postMessage.bind(one); const mine = threads.at(-1); one.postMessage = (message) => { mine.push(message); post(message); }; return one; } });
  // (Two whole solves, of some 25 seconds each on a fast machine.)
  assert.equal((await over(await start(), 480_000)).state, 'done');
  const [row] = recorded(store).decisions;
  assert.deepEqual([row.status, row.prizes.basis, row.measured.model.kind], ['solved', 'icm', 'table-triple']);
  assert.deepEqual([Object.keys(row.measured.prize), row.value.prize.compared], [['maxGainBb', 'iterations'], 2]);
  assert.ok(row.measured.maxGainBb <= 0.01 && row.measured.prize.maxGainBb <= 0.01);
  assert.deepEqual(threads.map(([{ type, request }]) => [type, request.payouts, request.contested ?? null]), [['start', null, null], ['start', [3000, 1000], 4000]]);
});

test('the same tournament decision is the same bytes on one thread and on four', { timeout: 900_000 }, async (t) => {
  const MIB = 1024 * 1024;
  srp ??= (await scripted([SRP], { payouts: 'sng-50-30-20' }))[0];
  const rows = [];
  for (const count of [1, 4]) {
    const made = [];
    const createWorker = () => { const child = startLabSolver(); const post = child.postMessage.bind(child); child.postMessage = (message) => { if (message.type === 'start') made.push([message.spec.street, message.spec.utility?.kind ?? 'chips', message.active]); post(message); }; return child; };
    // (Four real solves, the first time on one thread: a slow runner took over a minute for them. Neither the wait nor the time a solve
    // may take is what this test is about.)
    const { store, start, over } = await prized(t, { memory: () => 600 * MIB, threads: () => count, createWorker, limits: { ...LAB_LIMITS, goalShare: 0.02, deadlineMs: 300_000 } });
    await over(await start(), 420_000);
    assert.deepEqual(made, [['turn', 'chips', count], ['turn', 'icm', count], ['river', 'chips', count], ['river', 'icm', count]]);
    const { decisions, game } = recorded(store);
    assert.deepEqual(states(decisions), ['1:3 excluded stack-range', '1:7 not-solved memory', '1:10 solved', '1:13 solved']);
    assert.equal(decisions[1].side, 'chip');
    rows.push(JSON.stringify({ decisions, game }));
  }
  assert.equal(rows[0], rows[1]);
});

// ---- the record of another version -------------------------------------------------------------------------------------

test('a record of before the prizes is told as that and every decision of it is solved again; the version of before leaves a new one alone', async (t) => {
  const { store, service, workers, start, over } = await prized(t);
  await over(await start());
  const doc = recorded(store);
  assert.deepEqual([documentStateV1(doc, GAME), documentState(doc, GAME)], ['newer', 'ok']);
  // As the version of before wrote it: the same decisions, with a loss of chips alone.
  const old = { ...doc, schemaVersion: 1, rules: '1', decisions: doc.decisions.map(({ prizes: _prizes, side: _side, ...row }) => {
    const { paid: _paid, anteBb: _ante, ...shown } = row.shown;
    if (row.value === null) return { ...row, shown };
    const { prize: _none, ...of } = row.measured;
    const { lossPool: _pool, prize: _of, ...value } = row.value;
    return { ...row, shown, measured: of, value: { ...value, lossBb: { chip: 7, prize: 7 }, prizeBasis: 'winner-take-all' } };
  }) };
  assert.equal(documentStateV1(old, GAME), 'ok');
  fs.writeFileSync(path.join(store, FILE), JSON.stringify(old));
  const answer = await service.analysis(GAME, () => {});
  assert.deepEqual([answer.analysis, answer.summary, answer.terms], [{ gameId: GAME, outdated: true }, null, null]);
  const before = workers.length;
  const run = await start();
  assert.equal(run.done, 0, 'nothing of it counts as done');
  assert.equal((await over(run)).state, 'done');
  assert.equal(workers.length, before + 6);
  const now = recorded(store);
  assert.deepEqual([documentState(now, GAME), now.schemaVersion, JSON.stringify(now.decisions).includes('7,"prize":7')], ['ok', 2, false]);
  assert.deepEqual(now.decisions, doc.decisions);
});

test('what was solved for the prizes stays with its terms when it is planned again without the table, or by two at once', async (t) => {
  // Two listeners of one store: the second begins while the first solves, and finds both of its solves done.
  const store = createOwnedTempDir('lab-analysis-service');
  const first = await prized(t, { store, solvers: [{}, { hold: true }, {}] });
  const run = await first.start();
  await until(() => first.workers.length === 2 && first.workers[1].posted.length > 0, 'the second solve begins');
  const second = await prized(t, { store, solvers: [{ gap: 0.75 }] });
  assert.equal((await second.over(await second.start())).state, 'done');
  const theirs = recorded(store).decisions;
  first.workers[1].finish();
  assert.equal((await first.over(run)).state, 'done');
  const kept = recorded(store).decisions;
  assert.deepEqual(kept.map(({ prizes, side }) => [prizes?.basis ?? null, side]), theirs.map(({ prizes, side }) => [prizes?.basis ?? null, side]));
  assert.deepEqual(kept.slice(2), theirs.slice(2), 'what the other had settled is not solved again');
  assert.equal(documentState(recorded(store), GAME), 'ok');
});
