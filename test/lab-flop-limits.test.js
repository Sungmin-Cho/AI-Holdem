// What a flop spot of the lab may be and what its solve may take (#445): training/solver/presets.js's flop choices,
// training/solver/flop-limits.js. Pure: no solve runs here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePreflopKeyV3 } from '../shared/preflop-key.js';
import { chartForKey } from '../training/ranges/charts-v3.js';
import { admitFlop, FLOP_CHILD_BYTES, FLOP_HOT, FLOP_DEEP_FROM, FLOP_MAX_ACTIONS, flopActions, flopBytes, flopQueryBytes, flopShape, perIterationMs } from '../training/solver/flop-limits.js';
import { hotChoice } from '../training/solver/kernel-heap.js';
import { buildTemplates } from '../training/solver/kernel-spot.js';
import { estimateKernelBytes, kernelBudget, queryArenaVectors, queryTableBytes } from '../training/solver/kernel-split.js';
import { expandTemplates, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { laneChoice } from '../training/solver/kernel.js';
import { VIEW_LIMITS } from '../training/solver/kernel-view.js';
import { FLOP_DEPTHS, FLOP_TREE_PRESETS, presetOptions, presetSpot, TREE_PRESETS, treePreset } from '../training/solver/presets.js';
import { REPLAY_STREETS } from '../training/solver/from-replay.js';
import { SOLUTION_LIMITS } from '../training/solver/solution.js';
import { normalizeSpec, SOLVED_STREETS } from '../training/solver/spot.js';
import { normalizeTreeConfig } from '../training/solver/tree.js';

const chartOf = (key) => { if (!parsePreflopKeyV3(key)) return null; const chart = chartForKey(key); return { raise: chart.raise, call: chart.call }; };
const refused = (run, code = 'SOLVER_SPEC_INVALID', more = {}) => assert.throws(run, (error) => {
  assert.equal(error.code, code);
  for (const [name, value] of Object.entries(more)) assert.deepEqual(error[name], value, name);
  return true;
});
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 5 };
const flop = (over = {}) => presetSpot({ ...FLOP, ...over }, chartOf);
// Six seats in the preflop order; the button (5) and the big blind (12) are the players.
const ICM = { stacks: [30, 25, 20, 5, 15, 12], payouts: 'sng-50-30-20' };
const TURN = { ...FLOP, street: 'turn', flopLine: 'xx', board: ['Ks', '9d', '4c', '7h'], tree: 'light' };
delete TURN.depth;
// Every pot a preset flop starts with: twice what each put in, and the blinds that folded.
const POTS = [['srp', 2.5, [0, 0.5, 1, 1.5]], ['3bp', 8.5, [0, 0.5, 1, 1.5]]].flatMap(([type, committed, dead]) => dead.map((blinds) => ({ type, committed, pot: 2 * committed + blinds })));
const DECK = Array.from({ length: 49 }, (_, card) => card);

test('the lab solves the flop too; a flop spot has no line, and a played hand gives the turn and the river as before', () => {
  assert.deepEqual(SOLVED_STREETS, ['flop', 'turn', 'river']);
  assert.deepEqual(REPLAY_STREETS, ['turn', 'river']);
  const { spec } = flop();
  assert.equal(normalizeSpec(spec).street, 'flop');
  refused(() => normalizeSpec({ ...spec, line: [{ player: 0, kind: 'check' }] }));
  refused(() => normalizeSpec({ ...spec, observed: { player: 0, kind: 'bet', to: 2 } }));
  refused(() => normalizeSpec({ ...spec, board: [...spec.board, '7h'] }));
});

test('a preset flop: the preflop pot, the stack left of the depth, the 100bb charts, and no earlier line', () => {
  const deep = flop({ depth: undefined, tree: undefined });
  assert.equal(deep.spec.pot, 5.5);
  assert.equal(deep.spec.stack, 97.5, 'a hundred big blinds unless another depth is asked for');
  assert.equal(deep.context.depth, 100);
  assert.equal(deep.context.tree, 'standard');
  assert.deepEqual(deep.context.lines, []);
  assert.equal(deep.spec.line, null);
  for (const depth of FLOP_DEPTHS) {
    const spot = flop({ depth });
    assert.equal(spot.spec.stack, depth - 2.5);
    assert.equal(spot.context.depth, depth);
    assert.deepEqual(spot.spec.ranges, deep.spec.ranges, 'the ranges are the charts\', whatever the depth');
    assert.deepEqual(spot.spotKeys, deep.spotKeys);
  }
  // The ranges are the preflop ones: those a turn spot narrows by the line played on the flop.
  assert.deepEqual(flop({ flopLine: 'bet33-call' }).spec, flop().spec, 'a line is not read');
  assert.equal(flop({ potType: '3bp', depth: 40 }).spec.stack, 31.5);
  for (const depth of [0, 4, 15, 99, 101, 5.5, '100', NaN]) refused(() => flop({ depth }));
  refused(() => flop({ potType: '3bp', depth: 5 }), 'SOLVER_SPEC_INVALID');
  refused(() => flop({ board: ['Ks', '9d'] }));
  refused(() => flop({ board: ['Ks', '9d', '4c', '7h'] }));
});

test('the flop\'s trees: one more preset, and sizes of the user\'s own; the turn and the river take neither', () => {
  assert.deepEqual(Object.keys(TREE_PRESETS), ['light', 'standard', 'big'], 'the names the trainer record knows');
  assert.deepEqual(Object.keys(FLOP_TREE_PRESETS), ['minimal', 'light', 'standard', 'big']);
  assert.deepEqual(treePreset('minimal', 'flop'), { bet: [0.5], raise: [], maxRaises: 0 });
  for (const name of Object.keys(TREE_PRESETS)) assert.deepEqual(treePreset(name, 'flop'), treePreset(name), name);
  for (const street of ['turn', 'river', null]) refused(() => treePreset('minimal', street));
  assert.deepEqual(flop({ tree: 'minimal' }).spec.tree.bet, [0.5]);
  const own = flop({ tree: { bet: [0.25, 1.5], raise: [0.7], maxRaises: 1 } });
  assert.equal(own.context.tree, 'custom');
  assert.deepEqual(normalizeSpec(own.spec).tree, normalizeTreeConfig({ bet: [0.25, 1.5], raise: [0.7], maxRaises: 1 }));
  for (const tree of [{}, { bet: [0.5] }, { bet: [0.5], raise: [] }, { bet: 0.5, raise: [], maxRaises: 0 }, { bet: [0.5], raise: 0.6, maxRaises: 0 },
    { bet: [0.5], raise: [], maxRaises: 0, allInThreshold: 0.5 }, ['minimal']]) refused(() => flop({ tree }));
  for (const tree of [{ bet: [], raise: [], maxRaises: 0 }, { bet: [0.05], raise: [], maxRaises: 0 }, { bet: [4], raise: [], maxRaises: 0 },
    { bet: [0.1, 0.2, 0.3, 0.4], raise: [], maxRaises: 0 }, { bet: [0.5], raise: [], maxRaises: 4 }, { bet: [0.5], raise: [], maxRaises: 0.5 }]) refused(() => normalizeSpec(flop({ tree }).spec));
  // What only the flop takes is refused by name elsewhere, whatever else is wrong with it.
  for (const street of ['turn', 'river']) {
    const spot = { ...TURN, street, turnLine: 'xx', board: undefined };
    refused(() => presetSpot({ ...spot, tree: { bet: [0.5], raise: [], maxRaises: 0 } }, chartOf), 'SOLVER_SPEC_INVALID', { reason: 'flop-option' });
    // A starting depth is every street's (#445 PR-C): the turn and the river have deeper ones and no 5-wide gap.
    assert.equal(presetSpot({ ...spot, depth: 150, board: ['Qs', '8d', '3c', '7h', '2d'].slice(0, street === 'turn' ? 4 : 5) }, chartOf).context.depth, 150);
    refused(() => presetSpot({ ...spot, depth: 30 }, chartOf), 'SOLVER_SPEC_INVALID', { reason: undefined });
    refused(() => presetSpot({ ...spot, tree: 'minimal' }, chartOf), 'SOLVER_SPEC_INVALID', { reason: undefined });
  }
  assert.equal(Object.hasOwn(presetSpot(TURN, chartOf).context, 'depth'), false, 'a turn spot says what it said before');
  refused(() => flop({ depth: 150 }), 'SOLVER_SPEC_INVALID', { reason: undefined });
  const options = presetOptions();
  assert.deepEqual(options.streetTrees, { flop: ['minimal', 'light', 'standard', 'big'], turn: ['light', 'standard', 'big'], river: ['light', 'standard', 'big'] });
  assert.deepEqual(options.flopTrees.minimal, { bet: [0.5], raise: [], maxRaises: 0 });
  assert.deepEqual(options.flopDepths, [5, 10, 20, 40, 60, 100]);
  assert.deepEqual(options.custom, { maxSizes: 3, minSize: 0.1, maxSize: 3, maxRaises: 3 });
});

// The actions of the tree as buildTree would make it: every decision again for every card dealt before it.
function countedActions({ pot, stack, tree }) {
  let actions = 0;
  const open = [expandTemplates(buildTemplates({ street: 'flop', pot, stack, config: normalizeTreeConfig(tree), deck: DECK })).root];
  while (open.length) {
    const node = open.pop();
    if (node.type === 'decision') actions += node.actions.length;
    if (node.children) open.push(...node.children);
  }
  return actions;
}
test('the actions of a flop tree are those of every decision of the tree that is walked', () => {
  for (const { type, committed, pot } of POTS) for (const [name, depth] of [['minimal', 10], ['light', 20], ['standard', 10]]) {
    const spot = { pot, stack: depth - committed, tree: FLOP_TREE_PRESETS[name] };
    assert.equal(flopActions(spot), countedActions(spot), `${type} ${pot} ${name} ${depth}`);
  }
  const own = { pot: 5.5, stack: 12, tree: { bet: [0.4, 1.2], raise: [0.8], maxRaises: 1 } };
  assert.equal(flopActions(own), countedActions(own));
  // A tree that is no tree is not counted as one too large: what is wrong with it is said.
  assert.throws(() => flopActions({ ...own, tree: { ...own.tree, bet: [] } }), { code: 'SOLVER_SPEC_INVALID' });
  // Numbers the design was made with (docs: SRP, button against big blind).
  for (const [name, depth, actions] of [['minimal', 5, 19_216], ['minimal', 20, 227_564], ['light', 100, 996_576], ['standard', 10, 418_296], ['standard', 40, 3_465_624], ['standard', 100, 7_395_412], ['big', 40, 4_410_148]]) {
    assert.equal(flopActions({ pot: 5.5, stack: depth - 2.5, tree: FLOP_TREE_PRESETS[name] }), actions, `${name} ${depth}`);
  }
});

test('every target size is made in every pot of the presets; the standard tree from 60 big blinds on is not', () => {
  let most = 0;
  for (const { type, committed, pot } of POTS) {
    const shape = (tree, depth) => flopShape({ pot, stack: depth - committed, tree, depth });
    const taken = (name, depths) => depths.filter((depth) => depth > committed).forEach((depth) => {
      const { actions, maxActions, taken: made } = shape(FLOP_TREE_PRESETS[name], depth);
      assert.ok(made && actions <= maxActions, `${type} ${pot} ${name} ${depth}`);
    });
    taken('minimal', FLOP_DEPTHS);
    taken('light', FLOP_DEPTHS.filter((depth) => depth >= 10));
    taken('standard', [10, 20, 40]);
    most = Math.max(most, shape(FLOP_TREE_PRESETS.standard, 40).actions);
    for (const depth of [60, 100]) {
      const standard = shape(FLOP_TREE_PRESETS.standard, depth);
      assert.equal(standard.taken, false, `${type} ${pot} standard ${depth}`);
      assert.equal(standard.maxActions, Math.min(FLOP_MAX_ACTIONS, standard.actions - 1));
      // The same tree under another name, and a larger one.
      const { bet, raise, maxRaises } = TREE_PRESETS.standard;
      assert.equal(shape({ bet: [...bet].reverse(), raise: [...raise], maxRaises }, depth).taken, false);
      assert.equal(shape(TREE_PRESETS.big, depth).taken, false);
    }
  }
  assert.equal(most, FLOP_MAX_ACTIONS, 'the largest standard tree at 40 big blinds is the limit');
  assert.equal(FLOP_DEEP_FROM, 60);
});

test('trees of the user\'s own past the limit are refused, however their sizes are spread', () => {
  // (three that a rule about the sizes, instead of the tree they make, let through)
  for (const [pot, stack, depth, bet, raise, maxRaises, actions] of [
    [5.5, 37.5, 40, [0.2], [0.33, 0.5, 1.25], 1, 3_817_616], [17.5, 91.5, 100, [0.25, 0.75], [0.6], 1, 2_760_692], [5.5, 37.5, 40, [0.15, 0.75], [0.6], 1, 4_040_768]]) {
    const shape = flopShape({ pot, stack, tree: { bet, raise, maxRaises }, depth });
    assert.deepEqual({ actions: shape.actions, taken: shape.taken }, { actions, taken: false });
  }
  // A tree with more nodes than are counted: refused all the same, and the number is not told.
  const vast = flopShape({ pot: 0.5, stack: 1000, tree: { bet: [0.1, 0.2, 0.3], raise: [0.1, 0.2, 0.3], maxRaises: 3 }, depth: 100 });
  assert.deepEqual({ actions: vast.actions, taken: vast.taken }, { actions: null, taken: false });
  // One action more than the limit is one too many: the limit is taken itself.
  const at = { pot: 5, stack: 37.5, tree: TREE_PRESETS.standard, depth: 40 };
  assert.deepEqual(flopShape(at), { actions: FLOP_MAX_ACTIONS, maxActions: FLOP_MAX_ACTIONS, taken: true });
});

const spotOf = (over) => prepareKernelSpot(normalizeSpec(flop(over).spec), { maxBytes: Infinity });

test('what a flop solve holds: its solver, what its queries hold on the main thread and on each worker, and the child', () => {
  assert.equal(VIEW_LIMITS.strategies, SOLUTION_LIMITS.maxPath + 1);
  // Three actions at most in the smallest tree (check, the bet, all in), four in a wider one; two at 5BB (the bet is all
  // in). A tournament spot's solve has no lanes (#445 PR-C): its query arena is the one without them.
  for (const [spot, actions, general] of [[spotOf({ depth: 10 }), 3, false], [spotOf({ depth: 40, tree: 'standard' }), 4, false], [spotOf({ depth: 5, icm: ICM }), 2, true]]) {
    let widest = 0;
    // (a deal has one child in a template: what is widest is a decision)
    for (const T of spot.templateSet.templates) for (const count of T.childCount) widest = Math.max(widest, count);
    assert.equal(widest, actions);
    const reach = 8 * Math.max(...spot.layout.counts);
    // The answer of one decision.
    const answer = actions * reach;
    const main = 2 * (SOLUTION_LIMITS.maxPath + 1 + 1) * answer + 3 * reach;
    const choice = laneChoice(spot.templateSet.templates, null, general);
    const upper = queryArenaVectors(spot, choice, false) * reach + queryTableBytes(spot);
    const shard = queryArenaVectors(spot, choice, true) * reach + queryTableBytes(spot);
    assert.equal(flopQueryBytes(spot, 1), main + answer + upper + shard + 2 * reach, 'one worker has both parts');
    for (const threads of [2, 3, 5]) assert.equal(flopQueryBytes(spot, threads), main + answer + upper + threads * (answer + shard + 2 * reach), `${threads} workers`);
    for (const threads of [1, 2, 5]) {
      const plain = estimateKernelBytes(spot, { threads }).total + FLOP_CHILD_BYTES + flopQueryBytes(spot, threads);
      assert.equal(flopBytes(spot, threads, false), plain);
      // A chip spot's solve may have its hot loops in WebAssembly (#502): the larger of the two for each holder. A tournament spot's never.
      const budget = kernelBudget(spot, { threads, hot: FLOP_HOT });
      assert.equal(budget.hot === null, general);
      assert.equal(flopBytes(spot, threads), general ? plain : budget.total + FLOP_CHILD_BYTES + flopQueryBytes(spot, threads));
      if (!general) assert.ok(flopBytes(spot, threads) > plain && flopBytes(spot, threads) < 1.02 * plain, `${threads}: ${flopBytes(spot, threads)} ${plain}`);
    }
  }
});

test('the hot loops walk in lanes the blocks the ordinary ones do: what a shard in heaps keeps for its queries is no more (#568)', () => {
  // flopQueryBytes counts one number for a shard, in heaps or not, on this. (The two differ in whether folds are batched
  // too, which takes no vector of a query.)
  let walked = 0;
  for (const [depth, tree] of [[5, 'minimal'], [10, 'light'], [20, 'big'], [40, 'standard'], [100, 'minimal']]) {
    const { templates } = spotOf({ depth, tree }).templateSet;
    const choice = laneChoice(templates, null, false);
    assert.deepEqual(hotChoice(templates).map(Boolean), choice.map(Boolean), `${tree} at ${depth}BB`);
    walked += choice.filter(Boolean).length;
  }
  assert.ok(walked > 0);
});

test('a tournament flop is estimated as the solve it is, and admitted or refused by that estimate to the byte', () => {
  // The smallest flop (minimal tree, 5BB), in chips and as a tournament spot: the numbers a reviewer computed on its own
  // (#445 PR-C, design review cd2).
  const chips = spotOf({ depth: 5 });
  const icm = spotOf({ depth: 5, icm: ICM });
  assert.deepEqual([flopQueryBytes(chips, 1), flopQueryBytes(icm, 1)], [596_280, 556_216]);
  assert.deepEqual([flopBytes(chips, 1, false), flopBytes(icm, 1)], [468_486_076, 468_354_060]);
  assert.equal(flopBytes(chips, 1), 468_595_260, 'and in chips with the hot loops in WebAssembly (#502)');
  for (const threads of [0, 1, 2, 4]) {
    assert.deepEqual(estimateKernelBytes(icm, { threads }), estimateKernelBytes(icm, { threads, general: true }), `${threads} threads`);
    assert.notEqual(estimateKernelBytes(icm, { threads }).total, estimateKernelBytes(icm, { threads, general: false }).total, `${threads} threads`);
    assert.deepEqual(estimateKernelBytes(chips, { threads }), estimateKernelBytes(chips, { threads, general: false }), `${threads} threads`);
  }
  // At the tournament spot's own need it fits on one worker, a byte below it does not; the chip twin does not fit there.
  assert.deepEqual(admitFlop(icm, { threads: 1, limit: 468_354_060 }), { fits: true, threads: 1, bytes: 468_354_060, limit: 468_354_060, hot: false });
  assert.deepEqual(admitFlop(icm, { threads: 1, limit: 468_354_059 }), { fits: false, threads: 1, bytes: 468_354_060, limit: 468_354_059, hot: false });
  assert.equal(admitFlop(chips, { threads: 1, limit: 468_354_060 }).fits, false);
});

test('a flop solve is admitted on the most workers with which it fits, and refused when one does not', () => {
  const spot = spotOf({ depth: 10 });
  const needs = [0, 1, 2, 3, 4].map((threads) => (threads ? flopBytes(spot, threads) : 0));
  assert.ok(needs[1] < needs[2] && needs[2] < needs[3] && needs[3] < needs[4], 'more workers take more');
  assert.deepEqual(admitFlop(spot, { threads: 4, limit: needs[4] }), { fits: true, threads: 4, bytes: needs[4], limit: needs[4], hot: true }, 'a limit it meets to the byte');
  assert.deepEqual(admitFlop(spot, { threads: 4, limit: needs[4] - 1 }), { fits: true, threads: 3, bytes: needs[3], limit: needs[4] - 1, hot: true });
  assert.deepEqual(admitFlop(spot, { threads: 4, limit: needs[1] }), { fits: true, threads: 1, bytes: needs[1], limit: needs[1], hot: true });
  // Below that, as the JavaScript kernel solves it: what was admitted before there were heaps still is (#502).
  const plain = flopBytes(spot, 1, false);
  assert.ok(plain < needs[1]);
  for (const limit of [needs[1] - 1, plain]) assert.deepEqual(admitFlop(spot, { threads: 4, limit }), { fits: true, threads: 1, bytes: plain, limit, hot: false });
  assert.deepEqual(admitFlop(spot, { threads: 4, limit: plain - 1 }), { fits: false, threads: 1, bytes: plain, limit: plain - 1, hot: false });
  assert.deepEqual(admitFlop(spot, { threads: 1, limit: Infinity }).threads, 1);
  // A shard is a card the flop deals: 49. More threads than that would be counted and do nothing.
  assert.deepEqual(admitFlop(spot, { threads: 128, limit: Infinity }), { fits: true, threads: 49, bytes: flopBytes(spot, 49), limit: Infinity, hot: true });
});

test('about how long an iteration lasts: by the cells, and less on more threads', () => {
  const one = perIterationMs(1e9, 1);
  assert.ok(one > 0 && Number.isInteger(one));
  for (let threads = 2; threads <= 5; threads += 1) assert.ok(perIterationMs(1e9, threads) < perIterationMs(1e9, threads - 1));
  assert.equal(perIterationMs(1e9, 64), perIterationMs(1e9, 5), 'what was not measured is not promised');
  assert.equal(perIterationMs(2e9, 1), 2 * one);
});

test('a tournament spot\'s iteration is twice the rounded chip number of the JavaScript kernel (#445 PR-D design 6), not twice the unrounded one; in chips the hot loops are faster (#502)', () => {
  // 12.5 ns a cell on one thread: 1e9 cells are 12,500 ms, and so twice that in a tournament spot.
  assert.equal(perIterationMs(1e9, 1, 'chip', false), 12_500);
  assert.equal(perIterationMs(1e9, 1, 'icm'), 25_000);
  for (let threads = 1; threads <= 6; threads += 1) assert.equal(perIterationMs(7e8, threads, 'icm'), 2 * perIterationMs(7e8, threads, 'chip', false));
  // A rounding boundary: 1.6e5 cells are 2 ms on one thread exactly (12.5 × 1.6e5 = 2e6 ns), so twice is 4; 1.2e5 are 1.5 ms,
  // rounded up to 2 ms, and twice that is 4 (twice the unrounded 1.5 would be 3); 1.19e5 are 1.4875 ms, 1 ms, twice 2.
  assert.deepEqual([1.6e5, 1.2e5, 1.19e5].map((cells) => [perIterationMs(cells, 1, 'chip', false), perIterationMs(cells, 1, 'icm')]), [[2, 4], [2, 4], [1, 2]]);
  // 3.6 ns a cell in WebAssembly, which is what a chip spot's estimate says.
  assert.equal(perIterationMs(1e9, 1), 3_600);
  assert.equal(perIterationMs(1e9, 1, 'chip'), 3_600);
});
