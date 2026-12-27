// The losses of prize money the tournament analysis puts on record (#545 PR-C), against values computed apart from the solvers:
// after the flop by every finishing order over the solve's own strategies (test/helpers/icm-oracle.mjs), before it by a count over
// the pairs of hands behind a decision. And what the lab keeps to itself of a grade (`exact`) is in no answer of its routes.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { startDrillServer } from '../tools/drill-server.js';
import { createLabService } from '../tools/lab-service.js';
import { readPushFoldTables } from '../tools/pushfold-tables.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import { openAllin3 } from '../training/pushfold/allin-tables.js';
import { createPushFoldJob } from '../training/pushfold/pf-lab-job.js';
import { prizeRequest, prizesOf } from '../training/solver/analysis-prizes.js';
import { createPushFoldAnalysisJob } from '../training/solver/analysis-pushfold.js';
import { pairedRow, postflopAnswer, pushFoldAnswer } from '../training/solver/analysis-record.js';
import { presetSpot } from '../training/solver/presets.js';
import { normalizeSpec } from '../training/solver/spot.js';
import { expectedAt, prizeValues, solveIcm } from './helpers/icm-oracle.mjs';
import { plannedRow } from './helpers/lab-analysis-rows.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { chartOf } from './helpers/solver-kernel-fixtures.mjs';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const SNG = [5000, 3000, 2000];
const DONE = { stopped: 'goal', exploitabilityShare: 0.002, iteration: 6 };
const RANGES = [{ AKs: 1, AKo: 0.5, '98s': 1, A5s: 0.75, JJ: 0.5 }, { AKo: 1, KQs: 1, JTs: 1, '76s': 0.5, QQ: 0.25 }];

// ---- after the flop ----------------------------------------------------------------------------------------------------

// Three are left of a table that pays three: the third prize is certain, and 40% of the pool is what they play for.
const prizes = prizesOf(SNG, 3);
const spotOf = (street, board, fields) => normalizeSpec({ ...presetSpot({ seated: 3, potType: 'srp', opener: 'BTN', defender: 'BB', street, board, tree: 'light', depth: 20, ...fields }, chartOf).spec, ranges: RANGES });
const inTheMoney = (spec) => normalizeSpec({ ...spec, utility: { kind: 'icm', stacks: [spec.stack, 20, spec.stack], seats: [2, 0], payouts: prizes.rest, contested: prizes.contested } });

for (const [street, spec, iterations, queries] of [
  ['turn', spotOf('turn', ['Kd', 'Qh', '8c', '5s'], { flopLine: 'bet33-call' }), 6, [
    [[], 0, [['Ah', 'Kh'], ['As', 'Kc'], ['9s', '8s']]], [[0], 1, [['Js', 'Ts'], ['As', 'Kc'], ['9c', '9d']]], [[1], 1, [['Ks', 'Qs'], ['7h', '6h'], ['Ac', 'Ks'], ['3c', '2c']]], [[2], 1, [['Js', 'Ts'], ['As', 'Kc'], ['Qc', 'Qd']]]]],
  ['flop', spotOf('flop', ['Kd', 'Qh', '8c'], {}), 3, [[[], 0, [['Ah', 'Kh'], ['9s', '8s']]], [[1], 1, [['Js', 'Ts'], ['As', 'Kc']]]]],
]) {
  test(`a ${street} decision with two of three prizes to be won: what is on record is the whole pool's, as the finishing orders say`, { timeout: 900_000 }, () => {
    const whole = street === 'flop';
    const solved = solveIcm(inTheMoney(spec), iterations, { whole });
    assert.equal(solved.spec.utility.contested, 4000);
    let compared = 0;
    let lost = 0;
    for (const [path, side, hands] of queries) for (const hand of hands) {
      const want = expectedAt(solved, path, side, hand);
      const grades = want.ev.map((_, action) => solved.solution.grade(path, { side, hand, action, converged: true }));
      const supported = grades.map(({ comparable }) => comparable);
      const best = Math.max(...want.ev.filter((_, a) => supported[a]));
      grades.forEach((grade, action) => {
        if (!grade.comparable) return;
        const plan = { kind: 'postflop', tree: 'light', prizes, chipsBb: spec.pot + 2 * spec.stack + 20, spotKeys: ['k'] };
        // (The chips' solve is not what is looked at here: the prizes' stands for both.)
        const row = pairedRow(plannedRow({ prizes }), plan, postflopAnswer(plan, DONE, grade), postflopAnswer(plan, DONE, grade));
        const share = ((best - want.ev[action]) * 4000) / 10000;
        assert.ok(Math.abs(row.value.lossBb.prize - share) <= 5e-4 + 1e-9, `${street} ${path} ${hand} ${action}: ${row.value.lossBb.prize} is not ${share}`);
        assert.ok(Math.abs(row.value.lossPool - (share / plan.chipsBb) * 1e10) <= 1 + 1e-9 * 1e10 / plan.chipsBb, `${row.value.lossPool}`);
        assert.ok(Math.abs(row.value.lossBb.chip - (best - want.ev[action])) <= 5e-4 + 1e-9, 'and in the unit of the solve what the solve says');
        compared += 1;
        if (share > 0.01) lost += 1;
      });
    }
    assert.ok(compared >= (whole ? 6 : 20) && lost >= 3, `${compared} ${lost}`);
  });
}

// ---- before the flop ---------------------------------------------------------------------------------------------------

const cls = (name) => HAND_CLASSES.indexOf(name);
const over = (job) => { while (job.progress().phase === 'running') job.advance({ budgetMs: 1000 }); return job; };

test('heads-up, a loss of prizes made of the chips\' is what a solve for the two prizes themselves says', () => {
  const { pair } = readPushFoldTables();
  const request = { seats: 2, stacksBb: [7.26, 12.74], ante: false, payouts: null };
  const left = prizesOf(SNG, 2);
  assert.deepEqual(left, { basis: 'linear', contested: 2000, rest: [2000] });
  const chips = over(createPushFoldAnalysisJob(request, { pair }));
  // The first two prizes as they stand: 80% of the pool, 30% of it certain.
  const both = over(createPushFoldAnalysisJob({ ...request, payouts: [5000, 3000], contested: 8000 }, { pair }));
  let lost = 0;
  for (const [node, names] of [['0:', ['AA', 'KTo', '72o', '94s', 'J5o']], ['1:1', ['AA', '22', 'Q8o', '72o', 'T7s']]]) for (const name of names) for (const action of [0, 1]) {
    const plan = { kind: 'pushfold', enter: node === '0:' ? 'allin' : 'call', action, prizes: left, chipsBb: 20, stacks: { played: [726, 1274], bb: 100, solved: [726, 1274], rounded: false, tied: false } };
    const row = pairedRow(plannedRow({ kind: 'pushfold', street: 'preflop', prizes: left }), plan, pushFoldAnswer(plan, chips.grid({ node, cls: cls(name), action })));
    const direct = both.grid({ node, cls: cls(name), action }).lossBb * 0.8;
    assert.ok(Math.abs(row.value.lossBb.prize - direct) <= 0.01, `${node} ${name} ${action}: ${row.value.lossBb.prize} is not ${direct}`);
    if (direct > 0.05) lost += 1;
  }
  assert.ok(lost >= 4, `${lost}`);
});

const FILE = process.env.PF_ALLIN3_FILE;
test('three-handed with an ante, the big blind facing an all-in and a call for two prizes: a count over every pair of hands behind them', { skip: FILE ? false : 'PF_ALLIN3_FILE is not set', timeout: 600_000 }, () => {
  const digest = fs.readFileSync(new URL('../training/data/allin3-v1.sha256', import.meta.url), 'utf8').split(/\s+/)[0];
  const tables = { ...readPushFoldTables(), triple: { bytes: fs.readFileSync(FILE), sha256: digest } };
  const stacks = [6, 8, 7.5];
  const request = prizeRequest({ seats: 3, stacksBb: stacks, ante: true, payouts: null }, prizesOf(SNG, 3));
  let lab = null;
  const job = over(createPushFoldAnalysisJob(request, tables, { make: (...args) => { lab = createPushFoldJob(...args); return lab; } }));
  const act = (key) => { const out = new Float64Array(169); for (const line of lab.grid(key).rows) for (const one of line) out[cls(one.cls)] = one.p; return out; };
  const [push, second] = [act('0:'), act('1:1')];
  const triple = openAllin3(tables.triple.bytes, digest);
  // What each has left once `ranks` (the lower the better, of those in `alive`) share the layers of what was put in.
  const settle = (put, dead, ranks, alive) => {
    const end = stacks.map((stack, seat) => stack - put[seat] - (seat === 2 ? 1 : 0));
    let below = 0;
    for (const level of [...new Set(alive.map((seat) => put[seat]))].sort((a, b) => a - b)) {
      const inIt = alive.filter((seat) => put[seat] >= level);
      const pot = put.reduce((sum, chips) => sum + Math.max(0, Math.min(chips, level) - below), 0) + (below === 0 ? dead : 0);
      const best = Math.min(...inIt.map((seat) => ranks[seat]));
      const winners = inIt.filter((seat) => ranks[seat] === best);
      for (const seat of winners) end[seat] += pot / winners.length;
      below = level;
    }
    return end;
  };
  // The big blind's prize, in big blinds of what is contested. Of those who go out together the larger stack is placed first.
  const mine = (end) => {
    const left = end.map((chips, seat) => seat).filter((seat) => end[seat] > 1e-9);
    if (end[2] > 1e-9) return (prizeValues(left.map((seat) => end[seat]), [3000, 1000])[left.indexOf(2)] * 21.5) / 4000;
    const out = [0, 1, 2].filter((seat) => !left.includes(seat)).sort((a, b) => stacks[b] - stacks[a]);
    return (([3000, 1000][left.length + out.indexOf(2)] ?? 0) * 21.5) / 4000;
  };
  // Behind an all-in a seat calls it and puts in no more: six big blinds each, of which the last has one in already.
  const called = [6, 6, 6];
  const folded = [6, 6, 1];
  // What calling wins over folding, by how the three hands would come out.
  const gains = WEAK_ORDERINGS.map((ranks) => mine(settle(called, 1, ranks, [0, 1, 2])) - mine(settle(folded, 1, ranks, [0, 1])));
  // (Every answer evaluates the whole game twice more: one of each hand, and both of one.)
  for (const [name, ...asked] of [['AA', 1], ['KTo', 0], ['98s', 1], ['72o', 0, 1]]) {
    const hero = cls(name);
    let weight = 0;
    let sum = 0;
    for (let a = 0; a < 169; a += 1) for (let b = 0; b < 169; b += 1) {
      const { possible, combos, prob } = triple.lookup(a, b, hero);
      const w = possible ? combos * push[a] * second[b] : 0;
      if (w === 0) continue;
      let value = 0;
      gains.forEach((gain, k) => { value += prob[k] * gain; });
      weight += w;
      sum += w * value;
    }
    const expected = sum / weight;
    for (const action of asked) {
      const answer = job.grid({ node: '2:11', cls: hero, action });
      assert.ok(Math.abs(answer.marginBb - expected) < 1e-9, `${name}: ${answer.marginBb} is not ${expected}`);
      assert.ok(Math.abs(answer.lossBb - Math.max(0, action === 1 ? -expected : expected)) < 1e-9);
    }
  }
});

// ---- what a grade keeps to itself --------------------------------------------------------------------------------------

test('no answer of the lab\'s routes has the unrounded numbers of a grade, and none of its requests can name what is contested', { timeout: 600_000 }, async (t) => {
  const store = createOwnedTempDir('lab-prize-values');
  const service = createLabService({ storeDir: store, threads: () => 1, playing: () => false });
  t.after(() => service.dispose());
  const handle = await startDrillServer({ storeDir: store, token: 'values', labService: service });
  t.after(() => handle.close());
  const bodies = [];
  const ask = async (method, route, body) => {
    const response = await fetch(`http://127.0.0.1:${handle.port}/api/lab/${route}`, { method, headers: { 'x-drill-token': 'values', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await response.text();
    bodies.push([route, text]);
    return { status: response.status, ...JSON.parse(text) };
  };
  const names = (value) => (value === null || typeof value !== 'object' ? [] : Object.entries(value).flatMap(([key, below]) => [key, ...names(below)]));
  const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Qs', '8d', '3c', '7h', '2s'], tree: 'light' };
  const ICM = { stacks: [30, 25, 20, 10, 15, 10], payouts: 'sng-50-30-20' };
  let held = null;
  for (const input of [RIVER, { ...RIVER, depth: 10, icm: ICM }]) {
    const { spotId, spec } = await ask('POST', 'spot', input);
    assert.equal(spec.utility?.contested, undefined);
    const started = await ask('POST', 'solve', { spotId, iterations: 60, ...(held ? { replace: held } : {}) });
    held = started.solve.solveId;
    let status = started.solve;
    for (let k = 0; status.state === 'running'; k += 1) { assert.ok(k < 3000, 'the solve ends'); await new Promise((resolve) => setTimeout(resolve, 20)); status = (await ask('GET', `solve?id=${held}`)).solve; }
    assert.equal(status.state, 'done');
    const { question, solve: { revision } } = await ask('POST', 'deal', { solveId: held, side: 1, apart: true });
    await ask('POST', 'node', { solveId: held, path: question.path, side: 1, hand: question.hand, revision });
    const { grade } = await ask('POST', 'grade', { solveId: held, path: question.path, side: 1, hand: question.hand, action: 0, revision });
    assert.equal(typeof grade.comparable, 'boolean');
    assert.equal(typeof (await ask('POST', 'answer', { questionId: question.questionId, action: 0 })).grade.comparable, 'boolean');
    await ask('POST', 'trainer-history', { period: 'all' });
  }
  assert.ok(bodies.filter(([route]) => route === 'grade').length === 2 && bodies.length > 12);
  for (const [route, text] of bodies) assert.equal(names(JSON.parse(text)).includes('exact'), false, route);
  // What only the analysis makes of a payout list is refused at every door, as any other thing that is not a request's.
  const refused = async (route, body) => { const { status, code, reason = null } = await ask('POST', route, body); return [status, code, reason]; };
  const usage = [400, 'USAGE', null];
  for (const icm of [{ ...ICM, contested: 4000 }, { ...ICM, payouts: [3000, 1000], contested: 4000 }]) assert.deepEqual(await refused('spot', { ...RIVER, depth: 10, icm }), usage);
  assert.deepEqual(await refused('spot', { ...RIVER, depth: 10, icm: { ...ICM, payouts: [3000, 1000] } }), [400, 'LAB_SPEC_INVALID', 'icm-payouts']);
  const { spotId } = await ask('POST', 'spot', { ...RIVER, depth: 10, icm: ICM });
  const utility = { kind: 'icm', stacks: ICM.stacks, seats: [5, 3], payouts: [3000, 1000], contested: 4000 };
  for (const [route, body] of [['spot-edit', { spotId, ranges: RANGES, utility }], ['solve', { spotId, replace: held, utility }], ['hand-spot', { gameId: crypto.randomUUID(), handNo: 1, decisionId: 'd-1-1', utility }]]) assert.deepEqual(await refused(route, body), usage, route);
  const push = { seats: 3, stacksBb: [10, 15, 20], ante: false };
  assert.deepEqual(await refused('pushfold-solve', { ...push, payouts: [3000, 1000], contested: 4000 }), usage);
  assert.deepEqual((await refused('pushfold-solve', { ...push, payouts: [3000, 1000] })).slice(0, 2), [400, 'PFLAB_INVALID']);
  assert.equal((await ask('GET', `solve?id=${held}`)).solve.state, 'done', 'and the solve that was there is');
});
