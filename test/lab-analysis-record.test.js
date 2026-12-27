// What a row of the tournament analysis may say and how rows add up (#545 PR-A; training/solver/analysis-record.js).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ANALYSIS_REASONS, ANALYSIS_RULES, documentState, documentText, leaksOf, mergeRows, notSolved, postflopCause, postflopRow, postflopUnsolved, pushFoldRow, rowOk, totalsOf } from '../training/solver/analysis-record.js';
import { GAIN_CLAIM_BB, createPushFoldJob } from '../training/pushfold/pf-lab-job.js';
import { ANALYSIS_TREES } from '../training/solver/analysis-plan.js';
import { CONVERGED_SHARE, SOLUTION_LIMITS } from '../training/solver/solution.js';
import { LAB_LIMITS } from '../tools/lab-service.js';
import { readPushFoldTables } from '../tools/pushfold-tables.js';
import { POSTFLOP, PUSHFOLD, plannedRow, pushedRow, solvedRow } from './helpers/lab-analysis-rows.mjs';

const GAME = '11111111-1111-4111-8111-111111111111';
const META = { createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:01.000Z', savedAt: null, solveMs: 12 };
const documentOf = (decisions, over = {}) => ({ gameId: GAME, meta: META, game: { seats: 6, hands: 20, unreadableHands: 0 }, decisions, ...over });
const GRADE = { comparable: true, reason: null, outside: false, action: 0, bestAction: 1, alternatives: 3, gap: 0.412, gapShare: 0.05, band: 'far', frequency: 0.125, exact: false,
  best: 2.5, node: { actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 3 }, { kind: 'bet', to: 7 }], hand: { cards: ['As', 'Kd'], strategy: [0.125, 0.8, 0.075], ev: [2.088, 2.5, 2.4] },
    range: ['SECRET'], opponent: ['SECRET'] } };
const STATUS = { stopped: 'goal', exploitabilityShare: 0.0028, iteration: 140, revision: 140 };

test('a postflop value is copied field by field: nothing of the solver\'s node goes with it', () => {
  const row = postflopRow(plannedRow(), { tree: 'standard', spotKeys: ['a', 'b'] }, GRADE, STATUS);
  assert.equal(row.status, 'solved');
  assert.deepEqual(row.value, { lossBb: { chip: 0.412, prize: 0.412 }, prizeBasis: 'winner-take-all', chosen: { kind: 'check', to: null }, best: { kind: 'bet', to: 3 }, compared: 3, actions: 3,
    frequency: 0.125, evBb: { chosen: 2.088, best: 2.5 }, outside: false, spotKeys: ['a', 'b'] });
  assert.deepEqual(row.measured, { tree: 'standard', exploitability: 0.0028, iterations: 140, stopped: 'goal' });
  assert.equal(JSON.stringify(row).includes('SECRET'), false);
  assert.ok(rowOk(row));
  const rare = postflopRow(plannedRow(), { tree: 'standard', spotKeys: [] }, { ...GRADE, comparable: false, reason: 'line-not-reached' }, STATUS);
  assert.deepEqual([rare.status, rare.reason, rare.detail, rare.value], ['excluded', 'rarely-played', 'line-not-reached', null]);
  assert.deepEqual(rare.measured, row.measured, 'how well it was solved is told without a value too');
  assert.ok(rowOk(rare));
  // Of a solve that ran its iterations and missed, how far it got is told; of one that was cut short, nothing.
  const missed = postflopUnsolved(plannedRow(), { tree: 'light' }, { stopped: 'target', exploitabilityShare: 0.02, iteration: 1000 }, 'accuracy');
  assert.deepEqual([missed.status, missed.cause, missed.measured, missed.value], ['not-solved', 'accuracy', { tree: 'light', exploitability: 0.02, iterations: 1000, stopped: 'target' }, null]);
  const cut = postflopUnsolved(plannedRow(), { tree: 'light' }, { stopped: 'deadline', exploitabilityShare: 0.004, iteration: 900 }, 'deadline');
  assert.deepEqual([cut.cause, cut.measured, cut.value], ['deadline', null, null]);
  assert.ok(rowOk(missed) && rowOk(cut));
  assert.throws(() => postflopRow(plannedRow(), { tree: 'standard', spotKeys: [] }, { ...GRADE, comparable: false, reason: 'something-new' }, STATUS), TypeError);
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
  const asked = () => plannedRow({ street: 'preflop', kind: 'pushfold', potType: null });
  const row = pushFoldRow(asked(), { action: 0, enter: 'allin', stacks }, answer);
  assert.deepEqual(row.value.lossBb, { chip: 0.123, prize: 0.123 });
  assert.deepEqual([row.value.chosen, row.value.best, row.value.compared, row.value.marginBb], [{ kind: 'fold', to: null }, { kind: 'allin', to: null }, 2, 0.123]);
  assert.deepEqual(row.measured, { model: answer.model, maxGainBb: 0.004, iterations: 30, stacks });
  assert.deepEqual(pushFoldRow(asked(), { action: 1, enter: 'call', stacks }, { ...answer, best: 0 }).value.chosen, { kind: 'call', to: null }, 'going in after an all-in is a call');
  assert.ok(rowOk(row));
  const missed = pushFoldRow(asked(), { action: 0, enter: 'allin', stacks }, { accurate: false, maxGainBb: 0.4, iterations: 3000, model: answer.model });
  assert.deepEqual([missed.status, missed.cause, missed.value, missed.measured.maxGainBb], ['not-solved', 'accuracy', null, 0.4]);
  const rare = pushFoldRow(asked(), { action: 0, enter: 'allin', stacks }, { ...answer, refused: 'hand-not-possible' });
  assert.deepEqual([rare.reason, rare.detail, rare.value], ['rarely-played', 'hand-not-possible', null]);
  assert.ok(rowOk(missed) && rowOk(rare));
});

test('every decision is in exactly one count, and only counted ones are in the sum', () => {
  const rows = [solvedRow({ loss: 0.1 }), solvedRow({ loss: 0.2 }), solvedRow({ loss: 5, outside: true }), solvedRow({ loss: 7, compared: 1 }), solvedRow({ loss: 9, outside: true, compared: 1 }),
    pushedRow({ loss: 2.002 }), plannedRow(), notSolved(plannedRow(), 'deadline'), notSolved(plannedRow(), 'accuracy', POSTFLOP),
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
  assert.deepEqual(Object.keys(leaksOf([])), ['street', 'position', 'depth', 'seats', 'shift', 'hand']);
});

test('an earlier record gives only what is settled for the very same input', () => {
  const planned = [1, 2, 3, 4, 5, 6].map((at, k) => plannedRow({ at, input: String(k).repeat(64) }));
  const settled = [solvedRow({ at: 1, input: '0'.repeat(64), loss: 0.2 }), { ...solvedRow({ at: 2, input: 'f'.repeat(64) }) }, notSolved({ ...planned[2] }, 'accuracy', POSTFLOP),
    notSolved({ ...planned[3] }, 'deadline'), notSolved({ ...planned[4] }, 'failed'), { ...planned[5], status: 'excluded', reason: 'rarely-played', detail: 'line-not-reached', measured: POSTFLOP }];
  const merged = mergeRows(planned, settled);
  assert.deepEqual(merged.map((row) => [row.id, row.status]), [['1:1', 'solved'], ['1:2', 'pending'], ['1:3', 'not-solved'], ['1:4', 'pending'], ['1:5', 'pending'], ['1:6', 'excluded']]);
  assert.deepEqual([merged[0].value, merged[2].measured], [settled[0].value, POSTFLOP]);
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
  for (const cause of ['deadline', 'memory', 'failed']) assert.deepEqual(mergeRows([notSolved({ ...planned[0] }, cause)], [first])[0].value, first.value);
  assert.deepEqual(mergeRows([second], [first])[0].value, second.value);
});

test('a document is read as what it is: its own, newer, of other rules, or broken', () => {
  const rows = [solvedRow({ loss: 0.1 }), pushedRow({ loss: 0.2 }), plannedRow(), plannedRow({ status: 'excluded', reason: 'multiway' }), notSolved(plannedRow(), 'memory'), plannedRow({ status: 'excluded', reason: 'unreadable', street: null })];
  const doc = JSON.parse(documentText(documentOf(rows)));
  assert.equal(doc.rules, ANALYSIS_RULES);
  assert.equal(documentState(doc, GAME), 'ok');
  assert.equal(documentState(doc, GAME.replace('1', '2')), 'corrupt', 'another game\'s');
  assert.equal(documentState({ schemaVersion: 2, whatever: true }, GAME), 'newer');
  assert.equal(documentState({ ...doc, rules: '0', decisions: [{ older: 'row' }] }, GAME), 'outdated');
  for (const broken of [null, [], 'x', { ...doc, schemaVersion: 0 }, { ...doc, kind: 'other' }, { ...doc, extra: 1 }, { ...doc, meta: { ...META, createdAt: 'yesterday' } }, { ...doc, game: {} }, { ...doc, decisions: {} }]) {
    assert.equal(documentState(broken, GAME), 'corrupt');
  }
  const bad = [
    [0, { value: null }], [0, { status: 'pending' }], [0, { reason: 'multiway' }], [0, { value: { ...doc.decisions[0].value, lossBb: { chip: -1, prize: 0 } } }],
    [0, { value: { ...doc.decisions[0].value, range: [] } }], [0, { measured: null }], [0, { measured: PUSHFOLD }], [2, { measured: POSTFLOP }], [4, { measured: POSTFLOP }], [0, { id: '9:9' }], [0, { kind: 'pushfold' }], [0, { input: 'x' }], [2, { value: doc.decisions[0].value }],
    [3, { reason: 'unheard-of' }], [3, { reason: null }], [3, { detail: 'line-not-reached' }], [3, { reason: 'rarely-played' }], [4, { cause: 'unheard-of' }], [4, { cause: null }], [2, { status: 'other' }],
    [0, { street: null }], [2, { street: null }], [4, { street: null }], [3, { street: 7 }],
  ];
  for (const [at, change] of bad) {
    const decisions = doc.decisions.map((row, k) => (k === at ? { ...row, ...change } : row));
    assert.equal(documentState({ ...doc, decisions }, GAME), 'corrupt', JSON.stringify(change));
    assert.throws(() => documentText(documentOf(decisions)), undefined, JSON.stringify(change));
  }
});

test('a row has a bound, and so has a document', () => {
  assert.throws(() => documentText(documentOf([solvedRow({ spotKeys: Array(40).fill('k'.repeat(60)) })])), RangeError);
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
    { rules: '1', trees: { flop: 'light', turn: 'standard', river: 'standard' }, goal: 0.003, bound: 0.005, iterations: [1000, 1000], pushFold: [500, 0.01], support: [0.005, 0.001, 1e-9] });
});
