// What a row of the tournament analysis may say and how rows add up (#545 PR-A; training/solver/analysis-record.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYSIS_REASONS, ANALYSIS_RULES, documentState, documentText, leaksOf, mergeRows, pairedRow, postflopAnswer, postflopCause, pushFoldAnswer, rowOk, totalsOf, unanswered } from '../training/solver/analysis-record.js';
import { GAIN_CLAIM_BB, createPushFoldJob } from '../training/pushfold/pf-lab-job.js';
import { ANALYSIS_TREES } from '../training/solver/analysis-plan.js';
import { CONVERGED_SHARE, SOLUTION_LIMITS } from '../training/solver/solution.js';
import { LAB_LIMITS } from '../tools/lab-service.js';
import { readPushFoldTables } from '../tools/pushfold-tables.js';
import { FLAT, ICM, LINEAR, PAID, POSTFLOP, PRIZED, PUSHFOLD, WTA, plannedRow, pushedRow, solvedRow, unsolvedRow } from './helpers/lab-analysis-rows.mjs';

const GAME = '11111111-1111-4111-8111-111111111111';
const META = { createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:01.000Z', savedAt: null, solveMs: 12 };
const documentOf = (decisions, over = {}) => ({ gameId: GAME, meta: META, game: { seats: 6, hands: 20, unreadableHands: 0 }, decisions, ...over });
const GRADE = { comparable: true, reason: null, outside: false, action: 0, bestAction: 1, alternatives: 3, gap: 0.412, gapShare: 0.05, band: 'far', frequency: 0.125, exact: { gapShare: 0.05, gap: 0.4124 },
  best: 2.5, node: { actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 3 }, { kind: 'bet', to: 7 }], hand: { cards: ['As', 'Kd'], strategy: [0.125, 0.8, 0.075], ev: [2.088, 2.5, 2.4] },
    range: ['SECRET'], opponent: ['SECRET'] } };
const STATUS = { stopped: 'goal', exploitabilityShare: 0.0028, iteration: 140, revision: 140 };
const MEASURED = { tree: 'standard', exploitability: 0.0028, iterations: 140, stopped: 'goal' };
const planOf = (fields = {}) => ({ kind: 'postflop', tree: 'standard', spotKeys: ['a', 'b'], prizes: WTA, chipsBb: 200, ...fields });
const alone = (row, plan, answer) => pairedRow(row, plan, answer);
const isFailure = (error) => error.code === 'LAB_FAILED';

test('a postflop value is copied field by field: nothing of the solver\'s node goes with it', () => {
  const row = alone(plannedRow(), planOf(), postflopAnswer(planOf(), STATUS, GRADE));
  assert.equal(row.status, 'solved');
  assert.deepEqual(row.value, { lossBb: { chip: 0.412, prize: 0.412 }, lossPool: 20_620_000, chosen: { kind: 'check', to: null }, best: { kind: 'bet', to: 3 }, compared: 3, actions: 3,
    frequency: 0.125, evBb: { chosen: 2.088, best: 2.5 }, outside: false, spotKeys: ['a', 'b'], prize: null });
  assert.deepEqual([row.measured, row.side], [{ ...MEASURED, prize: null }, null]);
  assert.equal(JSON.stringify(row).includes('SECRET'), false);
  assert.ok(rowOk(row));
  const rare = alone(plannedRow(), planOf(), postflopAnswer(planOf(), STATUS, { ...GRADE, comparable: false, reason: 'line-not-reached' }));
  assert.deepEqual([rare.status, rare.reason, rare.detail, rare.side, rare.value], ['excluded', 'rarely-played', 'line-not-reached', 'chip', null]);
  assert.deepEqual(rare.measured, row.measured, 'how well it was solved is told without a value too');
  assert.ok(rowOk(rare));
  // Of a solve that ran its iterations and missed, how far it got is told; of one that was cut short, nothing.
  const light = planOf({ tree: 'light' });
  const missed = alone(plannedRow(), light, postflopAnswer(light, { stopped: 'target', exploitabilityShare: 0.02, iteration: 1000 }));
  assert.deepEqual([missed.status, missed.cause, missed.side, missed.measured, missed.value], ['not-solved', 'accuracy', 'chip', { tree: 'light', exploitability: 0.02, iterations: 1000, stopped: 'target', prize: null }, null]);
  const cut = alone(plannedRow(), light, postflopAnswer(light, { stopped: 'deadline', exploitabilityShare: 0.004, iteration: 900 }));
  assert.deepEqual([cut.cause, cut.side, cut.measured, cut.value], ['deadline', 'chip', null, null]);
  assert.ok(rowOk(missed) && rowOk(cut));
  assert.throws(() => postflopAnswer(planOf(), STATUS, { ...GRADE, comparable: false, reason: 'something-new' }), TypeError);
  assert.throws(() => unanswered('accuracy'), TypeError);
  assert.throws(() => unanswered('unheard-of'), TypeError);
});

test('a loss that is no number is a failure of the solve, whichever solver says it', () => {
  // (A solver child of the version before says no unrounded loss.)
  for (const exact of [undefined, {}, { gap: null }, { gap: NaN }, { gap: '0.4' }, { gap: -1 }]) assert.throws(() => postflopAnswer(planOf(), STATUS, { ...GRADE, exact }), isFailure, JSON.stringify(exact));
  for (const lossBb of [undefined, null, NaN, Infinity]) {
    assert.throws(() => pushFoldAnswer({ action: 0, enter: 'allin', stacks: {} }, { accurate: true, refused: null, model: { kind: 'x', maxIn: 2, tables: {} }, maxGainBb: 0, iterations: 1, lossBb }), isFailure, String(lossBb));
  }
});

test('two solves make one value: each says its own best action, and the loss of the prizes is of the whole pool', () => {
  const plan = planOf({ prizes: PAID, chipsBb: 160 });
  const chip = postflopAnswer(plan, STATUS, GRADE);
  const second = { ...STATUS, exploitabilityShare: 0.0021, iteration: 200 };
  const prize = postflopAnswer(plan, second, { ...GRADE, action: 0, bestAction: 0, alternatives: 2, exact: { gap: 0 }, frequency: 0.9 });
  const asked = () => plannedRow({ prizes: PAID });
  const row = pairedRow(asked(), plan, chip, prize);
  assert.deepEqual([row.value.lossBb, row.value.lossPool, row.value.best, row.value.prize], [{ chip: 0.412, prize: 0 }, 0, { kind: 'bet', to: 3 }, { best: { kind: 'check', to: null }, compared: 2, frequency: 0.9 }]);
  assert.deepEqual(row.measured, { ...MEASURED, prize: { ...MEASURED, exploitability: 0.0021, iterations: 200 } });
  assert.ok(rowOk(row));
  // 40% of the pool is contested: 1.75274 BB of it are 0.701096 of the whole, and that is 0.438185% of 160 BB.
  const losing = pairedRow(asked(), plan, chip, postflopAnswer(plan, second, { ...GRADE, exact: { gap: 1.75274 } }));
  assert.deepEqual([losing.value.lossBb.prize, losing.value.lossPool], [0.701, 43_818_500]);
  // Without the second solve the prizes' loss is the chips' own, at what is contested; or none, where all are paid the same.
  const linear = pairedRow(plannedRow({ prizes: LINEAR }), planOf({ prizes: LINEAR }), chip);
  assert.deepEqual([linear.value.lossBb, linear.value.lossPool, linear.value.prize], [{ chip: 0.412, prize: 0.082 }, 4_124_000, null]);
  const flat = pairedRow(plannedRow({ prizes: FLAT }), planOf({ prizes: FLAT }), chip);
  assert.deepEqual([flat.value.lossBb, flat.value.lossPool], [{ chip: 0.412, prize: 0 }, 0]);
  assert.ok(rowOk(linear) && rowOk(flat));
  // A loss too small for a thousandth is not no loss, however small.
  for (const [gap, pool] of [[0.0000035, 175], [1e-12, 1], [0, 0]]) {
    const small = pairedRow(plannedRow(), planOf(), postflopAnswer(planOf(), STATUS, { ...GRADE, exact: { gap } }));
    assert.deepEqual([small.value.lossBb, small.value.lossPool], [{ chip: 0, prize: 0 }, pool], String(gap));
  }
});

test('whichever solve gives no value, there is none, and the row says which it was and how well the other was solved', () => {
  const plan = planOf({ prizes: PAID });
  const good = postflopAnswer(plan, STATUS, GRADE);
  const rough = postflopAnswer(plan, { stopped: 'target', exploitabilityShare: 0.02, iteration: 1000 });
  const rarely = postflopAnswer(plan, STATUS, { ...GRADE, comparable: false, reason: 'action-not-supported' });
  const measured = { ...MEASURED, prize: null };
  const bad = { ...MEASURED, exploitability: 0.02, iterations: 1000, stopped: 'target' };
  const rows = [
    [rough, null, ['not-solved', null, null, 'accuracy', 'chip', { ...bad, prize: null }]],
    [rarely, null, ['excluded', 'rarely-played', 'action-not-supported', null, 'chip', measured]],
    [good, rough, ['not-solved', null, null, 'accuracy', 'prize', { ...measured, prize: bad }]],
    [good, rarely, ['excluded', 'rarely-played', 'action-not-supported', null, 'prize', { ...measured, prize: MEASURED }]],
    ...['deadline', 'memory', 'failed'].flatMap((cause) => [
      [unanswered(cause), null, ['not-solved', null, null, cause, 'chip', null]],
      [good, unanswered(cause), ['not-solved', null, null, cause, 'prize', measured]],
    ]),
  ];
  for (const [chip, prize, expected] of rows) {
    const row = pairedRow(plannedRow({ prizes: PAID }), plan, chip, prize);
    assert.deepEqual([row.status, row.reason, row.detail, row.cause, row.side, row.measured], expected);
    assert.equal(row.value, null);
    assert.ok(rowOk(row), JSON.stringify(expected));
    // Told of the other solve, or of a decision that has no second one, it is no row.
    assert.equal(rowOk({ ...row, side: row.side === 'chip' ? 'prize' : 'chip' }), false);
    assert.equal(rowOk({ ...row, side: null }), false);
    if (row.side === 'prize') assert.equal(rowOk({ ...row, prizes: LINEAR }), false);
  }
});

test('only a solve that met its goal, or ran out its iterations close enough, gives a value', () => {
  assert.equal(postflopCause({ stopped: 'goal', exploitabilityShare: 0.003 }), null);
  assert.equal(postflopCause({ stopped: 'target', exploitabilityShare: 0.005 }), null);
  assert.equal(postflopCause({ stopped: 'target', exploitabilityShare: 0.0051 }), 'accuracy');
  assert.equal(postflopCause({ stopped: 'target', exploitabilityShare: null }), 'accuracy', 'never measured');
  assert.equal(postflopCause({ stopped: 'deadline', exploitabilityShare: 0.001 }), 'deadline', 'however close it was');
  for (const stopped of ['stopped', 'failed', null, undefined]) assert.equal(postflopCause({ stopped, exploitabilityShare: 0.001 }), 'failed', String(stopped));
  assert.equal(postflopCause(null), 'failed');
});

test('a push/fold value says the model it was solved in and the stacks that were solved', () => {
  const stacks = { played: [1234, 2000], bb: 100, solved: [1234, 2000], rounded: false, tied: false };
  const answer = { accurate: true, maxGainBb: 0.004, iterations: 30, model: { kind: 'exact-pair', maxIn: 2, tables: { pair: 'c'.repeat(64) } }, refused: null, lossBb: 0.12345, marginBb: 0.12345, best: 1,
    compared: 2, frequency: 0.25 };
  const asked = (fields = {}) => plannedRow({ street: 'preflop', kind: 'pushfold', potType: null, ...fields });
  const plan = { kind: 'pushfold', action: 0, enter: 'allin', stacks, prizes: WTA, chipsBb: 32.34 };
  const made = (given, fields = {}) => alone(asked(), { ...plan, ...fields }, pushFoldAnswer({ ...plan, ...fields }, given));
  const row = made(answer);
  assert.deepEqual([row.value.lossBb, row.value.lossPool, row.value.prize], [{ chip: 0.123, prize: 0.123 }, 38_172_542, null]);
  assert.deepEqual([row.value.chosen, row.value.best, row.value.compared, row.value.marginBb], [{ kind: 'fold', to: null }, { kind: 'allin', to: null }, 2, 0.123]);
  assert.deepEqual(row.measured, { model: answer.model, maxGainBb: 0.004, iterations: 30, stacks, prize: null });
  assert.deepEqual(made({ ...answer, best: 0 }, { action: 1, enter: 'call' }).value.chosen, { kind: 'call', to: null }, 'going in after an all-in is a call');
  assert.ok(rowOk(row));
  const missed = made({ accurate: false, maxGainBb: 0.4, iterations: 3000, model: answer.model });
  assert.deepEqual([missed.status, missed.cause, missed.side, missed.value, missed.measured.maxGainBb], ['not-solved', 'accuracy', 'chip', null, 0.4]);
  const rare = made({ ...answer, refused: 'hand-not-possible' });
  assert.deepEqual([rare.reason, rare.detail, rare.value], ['rarely-played', 'hand-not-possible', null]);
  assert.ok(rowOk(missed) && rowOk(rare));
  // Of the prizes' solve only what is its own is told: the model and the stacks are the same.
  const priced = { ...plan, prizes: PAID };
  const both = pairedRow(asked({ prizes: PAID }), priced, pushFoldAnswer(priced, answer), pushFoldAnswer(priced, { ...answer, maxGainBb: 0.009, iterations: 70, best: 0, lossBb: 0, frequency: 0.75 }));
  assert.deepEqual([both.measured.prize, both.value.prize], [{ maxGainBb: 0.009, iterations: 70 }, { best: { kind: 'fold', to: null }, compared: 2, frequency: 0.75 }]);
  assert.ok(rowOk(both));
});

test('every decision is in exactly one count, and only counted ones are in the sum', () => {
  const rows = [solvedRow({ loss: 0.1 }), solvedRow({ loss: 0.2 }), solvedRow({ loss: 5, outside: true }), solvedRow({ loss: 7, compared: 1 }), solvedRow({ loss: 9, outside: true, compared: 1 }),
    pushedRow({ loss: 2.002 }), plannedRow(), unsolvedRow('deadline'), unsolvedRow('accuracy'),
    ...ANALYSIS_REASONS.filter((reason) => reason !== 'rarely-played').map((reason) => plannedRow({ status: 'excluded', reason }))];
  const totals = totalsOf(rows);
  assert.deepEqual([totals.decisions, totals.counted, totals.hypothetical, totals.uncompared, totals.notSolved, totals.pending], [rows.length, 3, 2, 1, 2, 1]);
  assert.deepEqual(Object.keys(totals.excluded), [...ANALYSIS_REASONS]);
  assert.deepEqual(Object.values(totals.excluded), [...Array(12).fill(1), 0]);
  assert.deepEqual(totals.lossBb, { chip: 2.302, prize: 2.302 }, 'in whole thousandths, none cut off: 0.1 + 0.2 + 2.002 is 2.302');
  const sum = totals.counted + totals.hypothetical + totals.uncompared + totals.notSolved + totals.pending + Object.values(totals.excluded).reduce((a, b) => a + b, 0);
  assert.equal(sum, totals.decisions);
  assert.deepEqual(totalsOf([...rows].reverse()), totals);
  assert.deepEqual(totalsOf([]).lossBb, { chip: 0, prize: 0 });
});

test('leaks: each axis splits the counted decisions, and nothing else', () => {
  const rows = [
    solvedRow({ at: 1, loss: 0.4, chosen: 'fold', best: 'call', street: 'flop', depthBb: 10, seats: 2, position: 'BB' }),
    solvedRow({ at: 2, loss: 0.2, chosen: 'call', best: 'fold', street: 'river', depthBb: 10.01, seats: 3, position: 'SB' }),
    solvedRow({ at: 3, loss: 0.3, chosen: 'check', best: 'bet', street: 'river', depthBb: 25, seats: 4, position: 'SB' }),
    solvedRow({ at: 4, loss: 0.1, chosen: 'bet', best: 'check', street: 'turn', depthBb: 25.5, seats: 6 }),
    solvedRow({ at: 5, loss: 0.1, chosen: 'raise', best: 'allin', street: 'turn', depthBb: 51, seats: 7 }),
    solvedRow({ at: 6, loss: 0, chosen: 'call', street: 'turn', depthBb: 50, seats: 9 }),
    pushedRow({ at: 7, loss: 0.5, chosen: 'fold', best: 'allin', depthBb: 8, seats: 2 }),
    solvedRow({ at: 8, loss: 9, outside: true }), solvedRow({ at: 9, loss: 9, compared: 1 }), plannedRow(),
  ];
  assert.deepEqual(leaksOf(rows).pressure.map(({ name, decisions }) => [name, decisions]), [['winner-take-all', 7]]);
  const leaks = leaksOf(rows);
  const line = (axis) => leaks[axis].map(({ name, decisions, lossBb }) => [name, decisions, lossBb.chip]);
  assert.deepEqual(line('street'), [['preflop', 1, 0.5], ['flop', 1, 0.4], ['turn', 3, 0.2], ['river', 2, 0.5]]);
  assert.deepEqual(line('depth'), [['0-10', 2, 0.9], ['10-15', 1, 0.2], ['15-25', 1, 0.3], ['25-50', 2, 0.1], ['50+', 1, 0.1]]);
  assert.deepEqual(line('seats'), [['2', 2, 0.9], ['3', 1, 0.2], ['4-6', 2, 0.4], ['7-9', 2, 0.1]]);
  assert.deepEqual(line('shift'), [['folded-too-much', 2, 0.9], ['called-too-much', 1, 0.2], ['too-passive', 1, 0.3], ['too-aggressive', 1, 0.1], ['sizing', 1, 0.1], ['none', 1, 0]]);
  assert.deepEqual(line('position'), [['BB', 1, 0.4], ['BTN', 4, 0.7], ['SB', 2, 0.5]]);
  assert.deepEqual(leaks.street[3].largest, { id: '1:3', lossBb: { chip: 0.3, prize: 0.3 } });
  assert.deepEqual(leaks.street[2].largest.id, '1:4', 'of two that lost the same, the earlier one');
  assert.deepEqual(leaksOf([...rows].reverse()), leaks);
  // Hands are numbers: the second one is before the tenth.
  const tied = [solvedRow({ hand: 10, at: 1, loss: 0.2 }), solvedRow({ hand: 2, at: 9, loss: 0.2 })];
  for (const some of [tied, [...tied].reverse()]) assert.equal(leaksOf(some).street[0].largest.id, '2:9');
  for (const axis of Object.values(leaks)) assert.equal(axis.reduce((sum, cell) => sum + cell.decisions, 0), 7);
});

test('leaks by the hand that was dealt: five classes, the first that holds, whatever the street', () => {
  const HANDS = { pair: ['AsAd', '2s2d', 'TsTd'], broadway: ['AsKs', 'KdQh', 'TsJs'], ace: ['As9s', '2dAh', '5sAs'], suited: ['Ks9s', '3h2h', '9sTs'], offsuit: ['Kd9h', '3h2d', '9sTh'] };
  const rows = Object.values(HANDS).flat().map((hole, k) => solvedRow({ at: k, loss: 0.1 * (1 + Math.floor(k / 3)), street: ['flop', 'turn', 'river'][k % 3], hole: [hole.slice(0, 2), hole.slice(2)] }));
  const { hand } = leaksOf([...rows, solvedRow({ at: 50, loss: 9, outside: true })]);
  assert.deepEqual(hand.map(({ name, decisions, lossBb }) => [name, decisions, lossBb.chip]), [['pair', 3, 0.3], ['broadway', 3, 0.6], ['ace', 3, 0.9], ['suited', 3, 1.2], ['offsuit', 3, 1.5]]);
  for (const [name, holes] of Object.entries(HANDS)) for (const hole of holes) assert.deepEqual(leaksOf([solvedRow({ hole: [hole.slice(0, 2), hole.slice(2)] })]).hand.map((cell) => cell.name), [name], hole);
  assert.deepEqual(Object.keys(leaksOf([])), ['street', 'position', 'depth', 'seats', 'shift', 'pressure', 'hand']);
});

test('sums of tournaments that pay several places: what the prizes lost, of the whole pool, and what the counted ones were played for', () => {
  const rows = [solvedRow({ loss: 0.1 }), pushedRow({ loss: 0.4, prize: 0.08, prizes: LINEAR }), pushedRow({ loss: 0.2, prize: 0, prizes: FLAT }), solvedRow({ loss: 0.3, prize: 0.5, prizes: PAID, projected: ['ante'] }),
    solvedRow({ loss: 0, prize: 0, pool: 7, prizes: ICM, projected: ['depth', 'ante'] }),
    // With nothing to compare the action with in one of the two solves, or outside the range, it is in no sum.
    solvedRow({ loss: 1, prizes: PAID, compared: 1 }), solvedRow({ loss: 1, prizes: PAID, second: { compared: 1 }, projected: ['ante'] }), solvedRow({ loss: 1, prizes: PAID, second: { compared: 1 }, outside: true }),
    unsolvedRow('deadline', { side: 'prize' })];
  const totals = totalsOf(rows);
  assert.deepEqual([totals.counted, totals.uncompared, totals.hypothetical, totals.notSolved], [5, 2, 1, 1]);
  assert.deepEqual([totals.lossBb, totals.lossPool], [{ chip: 1, prize: 0.68 }, 68_000_007]);
  assert.deepEqual([totals.by, totals.anteRanges], [{ 'winner-take-all': 1, flat: 1, linear: 1, icm: 2 }, 2]);
  assert.equal(Object.values(totals.by).reduce((a, b) => a + b, 0), totals.counted);
  assert.deepEqual(totalsOf([...rows].reverse()), totals);
  assert.deepEqual([totalsOf([]).lossPool, totalsOf([]).by, totalsOf([]).anteRanges], [0, { 'winner-take-all': 0, flat: 0, linear: 0, icm: 0 }, 0]);
  // The most one answer adds up: two hundred games of two thousand decisions, each the whole pool.
  assert.ok(Number.isSafeInteger(200 * 2000 * 1e10));
});

test('which way a decision was off, and the largest of a cell, are the prizes\'', () => {
  // In chips a call was best, for the prizes a fold; and the other way round.
  const off = (fields) => leaksOf([solvedRow({ prizes: PAID, ...fields })]).shift.map((cell) => cell.name);
  assert.deepEqual(off({ loss: 0, prize: 0.3, chosen: 'call', best: 'call', second: { best: 'fold' } }), ['called-too-much']);
  assert.deepEqual(off({ loss: 0.4, prize: 0.3, chosen: 'check', best: 'check', second: { best: 'bet' } }), ['too-passive']);
  assert.deepEqual(off({ loss: 0.4, prize: 0, chosen: 'fold', best: 'call', second: { best: 'fold' } }), ['none']);
  assert.deepEqual(leaksOf([pushedRow({ loss: 0.4, prize: 0, prizes: FLAT, best: 'allin' })]).shift.map((cell) => cell.name), ['none']);
  const rows = [solvedRow({ at: 1, loss: 0.9, prize: 0.1, prizes: PAID }), solvedRow({ at: 2, loss: 0.1, prize: 0.3, prizes: PAID }), solvedRow({ at: 3, loss: 0.2, prize: 0.3, prizes: PAID })];
  assert.deepEqual(leaksOf(rows).street[0].largest, { id: '1:3', lossBb: { chip: 0.2, prize: 0.3 } }, 'of two that lost the same of the prizes, the one that lost more chips');
  assert.deepEqual(leaksOf([...rows].reverse()), leaksOf(rows));
});

test('how near the paid places were: one seat over them is the bubble', () => {
  const at = (seats, paid) => leaksOf([solvedRow({ seats, paid })]).pressure[0].name;
  assert.deepEqual([[6, 3], [5, 3], [4, 3], [3, 3], [2, 3], [3, 1], [2, 1], [9, 9], [3, 2]].map(([seats, paid]) => at(seats, paid)),
    ['before-bubble', 'before-bubble', 'bubble', 'in-the-money', 'in-the-money', 'winner-take-all', 'winner-take-all', 'in-the-money', 'bubble']);
});

test('an earlier record gives only what is settled for the very same input', () => {
  const planned = [1, 2, 3, 4, 5, 6].map((at, k) => plannedRow({ at, input: String(k).repeat(64) }));
  const as = (row, cause) => ({ ...unsolvedRow(cause), id: row.id, at: row.at, input: row.input });
  const settled = [solvedRow({ at: 1, input: '0'.repeat(64), loss: 0.2 }), { ...solvedRow({ at: 2, input: 'f'.repeat(64) }) }, as(planned[2], 'accuracy'),
    as(planned[3], 'deadline'), as(planned[4], 'failed'), as(planned[5], 'line-not-reached')];
  const merged = mergeRows(planned, settled);
  assert.deepEqual(merged.map((row) => [row.id, row.status]), [['1:1', 'solved'], ['1:2', 'pending'], ['1:3', 'not-solved'], ['1:4', 'pending'], ['1:5', 'pending'], ['1:6', 'excluded']]);
  assert.deepEqual([merged[0].value, merged[2].measured, merged[2].side, merged[5].side, merged[3].side], [settled[0].value, POSTFLOP, 'chip', 'chip', null]);
  assert.ok(merged.every(rowOk));
  // What is excluded now stays so, whatever was once solved; what was read of the hand now is what is shown.
  const gone = plannedRow({ at: 1, status: 'excluded', reason: 'payouts' });
  assert.deepEqual(mergeRows([gone], settled), [gone]);
  // A decision that only wants its table has an input: what was solved of that very one, where the table is, stands.
  const wanting = (input) => ({ ...plannedRow({ at: 1, input }), status: 'excluded', reason: 'table-missing' });
  assert.deepEqual([mergeRows([wanting('0'.repeat(64))], settled)[0].value, mergeRows([wanting('0'.repeat(64))], settled)[0].reason], [settled[0].value, null]);
  assert.deepEqual(mergeRows([wanting('e'.repeat(64))], settled), [wanting('e'.repeat(64))]);
  assert.equal(mergeRows([plannedRow({ at: 1, input: '0'.repeat(64), position: 'SB' })], settled)[0].shown.position, 'SB');
  assert.deepEqual(mergeRows(planned, null), planned);
  // Nor does a decision that was cut off this time undo what is settled; one that is settled this time stands.
  const [first, second] = [{ ...solvedRow({ at: 1, input: '0'.repeat(64), loss: 0.2 }) }, { ...solvedRow({ at: 1, input: '0'.repeat(64), loss: 0.7 }) }];
  for (const cause of ['deadline', 'memory', 'failed']) assert.deepEqual(mergeRows([as(planned[0], cause)], [first])[0].value, first.value);
  assert.deepEqual(mergeRows([second], [first])[0].value, second.value);
});

test('a document is read as what it is: its own, newer, of other rules, or broken', () => {
  const rows = [solvedRow({ loss: 0.1 }), pushedRow({ loss: 0.2 }), plannedRow(), plannedRow({ status: 'excluded', reason: 'multiway' }), unsolvedRow('memory'), plannedRow({ status: 'excluded', reason: 'unreadable', street: null }),
    solvedRow({ loss: 0.1, prizes: ICM }), pushedRow({ loss: 0.1, prizes: LINEAR }), unsolvedRow('accuracy', { side: 'prize' }), plannedRow({ status: 'not-solved', cause: 'too-large', input: null })];
  const doc = JSON.parse(documentText(documentOf(rows)));
  assert.equal(doc.rules, ANALYSIS_RULES);
  assert.equal(documentState(doc, GAME), 'ok');
  assert.equal(documentState(doc, GAME.replace('1', '2')), 'corrupt', 'another game\'s');
  assert.equal(documentState({ schemaVersion: 3, whatever: true }, GAME), 'newer');
  // One of the format before is of other rules, whatever its rows are; it is not one with a field too many.
  assert.equal(documentState({ ...doc, schemaVersion: 1, rules: '1', decisions: [{ older: 'row' }] }, GAME), 'outdated');
  assert.equal(documentState({ ...doc, schemaVersion: 1 }, GAME), 'outdated');
  assert.equal(documentState({ ...doc, schemaVersion: 1, extra: 1 }, GAME), 'corrupt');
  assert.equal(documentState({ ...doc, rules: '0', decisions: [{ older: 'row' }] }, GAME), 'outdated');
  for (const broken of [null, [], 'x', { ...doc, schemaVersion: 0 }, { ...doc, schemaVersion: 1.5 }, { ...doc, kind: 'other' }, { ...doc, extra: 1 }, { ...doc, meta: { ...META, createdAt: 'yesterday' } }, { ...doc, game: {} }, { ...doc, decisions: {} }]) {
    assert.equal(documentState(broken, GAME), 'corrupt');
  }
  const bad = [
    [0, { value: null }], [0, { status: 'pending' }], [0, { reason: 'multiway' }], [0, { value: { ...doc.decisions[0].value, lossBb: { chip: -1, prize: 0 } } }],
    [0, { value: { ...doc.decisions[0].value, range: [] } }], [0, { measured: null }], [0, { measured: PUSHFOLD }], [2, { measured: POSTFLOP }], [4, { measured: POSTFLOP }], [0, { id: '9:9' }], [0, { kind: 'pushfold' }], [0, { input: 'x' }], [2, { value: doc.decisions[0].value }],
    [3, { reason: 'unheard-of' }], [3, { reason: null }], [3, { detail: 'line-not-reached' }], [3, { reason: 'rarely-played' }], [4, { cause: 'unheard-of' }], [4, { cause: null }], [2, { status: 'other' }],
    [0, { street: null }], [2, { street: null }], [4, { street: null }], [3, { street: 7 }],
    // What it was played for, which solve a value is missing from, and what is said of the second one.
    [0, { prizes: null }], [3, { prizes: WTA }], [0, { prizes: ICM }], [6, { prizes: WTA }], [6, { prizes: PAID, value: { ...doc.decisions[6].value, prize: null } }], [6, { measured: { ...doc.decisions[6].measured, prize: null } }],
    [0, { value: { ...doc.decisions[0].value, prize: doc.decisions[6].value.prize } }], [0, { measured: { ...POSTFLOP, prize: PRIZED.postflop } }], [6, { measured: { ...POSTFLOP, prize: PRIZED.pushfold } }],
    [0, { side: 'chip' }], [2, { side: 'chip' }], [3, { side: 'chip' }], [4, { side: null }], [4, { side: 'both' }], [8, { side: null }], [8, { measured: POSTFLOP }], [9, { side: 'chip' }], [9, { prizes: WTA }],
    ...[{ basis: 'other', contested: 10000, rest: [10000] }, { basis: 'winner-take-all', contested: 4000, rest: [4000] }, { basis: 'flat', contested: 2000, rest: [2000] }, { basis: 'linear', contested: 2000, rest: [1000, 1000] },
      { basis: 'linear', contested: 2000, rest: [2001] }, { basis: 'linear', contested: 10001, rest: [10001] }, { basis: 'linear', contested: 2000, rest: [2000], low: 1 }, { basis: 'flat', contested: 0 }].map((prizes) => [7, { prizes }]),
    [0, { value: { ...doc.decisions[0].value, lossPool: 0.5 } }], [0, { value: { ...doc.decisions[0].value, lossPool: -1 } }], [0, { shown: { ...doc.decisions[0].shown, paid: 0 } }], [0, { shown: { ...doc.decisions[0].shown, anteBb: '1' } }],
  ];
  for (const [at, change] of bad) {
    const decisions = doc.decisions.map((row, k) => (k === at ? { ...row, ...change } : row));
    assert.equal(documentState({ ...doc, decisions }, GAME), 'corrupt', JSON.stringify(change));
    assert.throws(() => documentText(documentOf(decisions)), undefined, JSON.stringify(change));
  }
});

test('a row has a bound, and so has a document', () => {
  assert.throws(() => documentText(documentOf([solvedRow({ spotKeys: Array(40).fill('k'.repeat(60)) })])), RangeError);
  // The longest a decision of nine seats, nine prizes and two solves can be.
  const long = solvedRow({ hand: 999, at: 199, seats: 9, paid: 9, anteBb: 0.123456789012345, potBb: 1234.123456789012, toCallBb: 123.1234567890123, depthBb: 123.1234567890123, toBb: 1234.123456789012, position: 'UTG+3', potType: '3bet', street: 'river',
    board: ['Ks', '9d', '4c', '7h', '2s'], projected: ['depth', 'ante', 'open-size', '3bet-size'], action: 'raise', chosen: 'allin', best: 'check', loss: 123.456, prize: 98.765, pool: 9_999_999_999,
    prizes: { basis: 'icm', contested: 9360, rest: [2430, 1880, 1480, 1080, 880, 730, 480, 330, 70] }, spotKeys: Array(3).fill('v3|9|100|UTG+3|vs-3bet|UTG+3|BB|2.5|11.25') });
  const pushedLong = pushedRow({ ...long.shown, hand: 999, at: 200, street: 'preflop', prizes: long.prizes, loss: 12.345, prize: 11.111, pool: 9_999_999_999, best: 'allin' });
  pushedLong.measured = { ...pushedLong.measured, model: { kind: 'independent-showdown', maxIn: 3, tables: { pair: 'a'.repeat(64), triple: 'b'.repeat(64) } }, stacks: { played: Array(9).fill(2 ** 52), bb: 2 ** 47, solved: Array(9).fill(2499), rounded: true, tied: false } };
  for (const row of [long, pushedLong]) {
    documentText(documentOf([row]));
    assert.ok(JSON.stringify(row).length < 2048 - 256, `${JSON.stringify(row).length}`);
  }
  const one = plannedRow();
  assert.throws(() => documentText(documentOf(Array(2001).fill(one))), RangeError);
  assert.ok(documentText(documentOf(Array(2000).fill(one))).length < 4 * 1024 * 1024);
});

test('the rules a record names are these: whoever changes one of them raises ANALYSIS_RULES', () => {
  // A decision that is settled is not solved again while the rules are the same (its input names the spot, not these). (How far a
  // push/fold solve of four and more seats is taken: lab-analysis-pushfold-real, it needs the three-seat table.)
  const { maxIterations } = createPushFoldJob({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null }, { pair: readPushFoldTables().pair }).progress();
  assert.deepEqual({ rules: ANALYSIS_RULES, trees: { ...ANALYSIS_TREES }, goal: LAB_LIMITS.goalShare, bound: CONVERGED_SHARE, iterations: [LAB_LIMITS.maxIterations, LAB_LIMITS.flop.maxIterations], pushFold: [maxIterations, GAIN_CLAIM_BB],
    support: [SOLUTION_LIMITS.supportShare, SOLUTION_LIMITS.reachShare, SOLUTION_LIMITS.facingShare] },
    { rules: '2', trees: { flop: 'light', turn: 'standard', river: 'standard' }, goal: 0.003, bound: 0.005, iterations: [1000, 1000], pushFold: [500, 0.01], support: [0.005, 0.001, 1e-9] });
});
