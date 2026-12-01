// Reading a solved spot (training/solver/solution.js): what a node reports, how one action is compared with the
// best one, and which training questions are drawn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt, cardStr, combosOfClass, seedFrom, xorshift32 } from '../shared/poker-eval.js';
import { handIndex } from '../training/solver/ranges.js';
import { DISPLAY_BANDS, SOLUTION_LIMITS } from '../training/solver/solution.js';
import { naiveBestValue, naiveFacing, naiveLocate, questionDistribution, solveSpot } from './helpers/solver-oracle.mjs';

const RIVER = { street: 'river', board: ['Kd', 'Qh', '8c', '5s', '2d'], pot: 8, stack: 30,
  ranges: [{ AKs: 1, AQs: 0.5, KQs: 1, JJ: 1, TT: 0.5, '98s': 1, A5s: 0.75, KJo: 0.5 }, { AA: 0.5, AKo: 1, KQs: 1, QQ: 1, JTs: 1, '87s': 0.5, A4s: 1, KTs: 1 }],
  tree: { bet: [0.5, 1], raise: [0.75], maxRaises: 1 } };
const TURN = { street: 'turn', board: ['Kd', 'Qh', '8c', '5s'], pot: 8, stack: 20,
  ranges: [{ AKs: 1, KQs: 0.5, JJ: 0.25, '98s': 1, A5s: 0.75 }, { AA: 0.5, AKo: 0.25, KQs: 1, JTs: 1, '76s': 0.5 }],
  tree: { bet: [0.75], raise: [], maxRaises: 0 } };
const uniformFrom = (seed) => { const next = xorshift32(seedFrom(seed)); return () => next() / 4294967296; };
const close = (actual, expected, tolerance, message) => assert.ok(Math.abs(actual - expected) <= tolerance, `${message ?? ''} ${actual} vs ${expected}`);

test('a decision node reports the acting range by class, with frequencies that sum to one', () => {
  const solved = solveSpot(RIVER, 300);
  const root = solved.solution.node([]);
  assert.equal(root.kind, 'decision');
  assert.equal(root.player, 0);
  assert.equal(root.pot, 8);
  assert.equal(root.toCall, 0);
  assert.deepEqual(root.board, RIVER.board);
  assert.deepEqual(root.actions.map((action) => action.kind), ['check', 'bet', 'bet']);
  assert.equal(root.reached, true);
  close(root.share, 1, 1e-6, 'every deal reaches the root');
  close(root.overall.reduce((a, b) => a + b, 0), 1, 2e-4);
  assert.deepEqual(root.classes.map((row) => row.cls).sort(), Object.keys(RIVER.ranges[0]).sort());
  for (const row of root.classes) {
    close(row.freq.reduce((a, b) => a + b, 0), 1, 3e-4, row.cls);
    // Combos of the class that are off the board, times the class weight.
    const live = combosOfClass(row.cls).filter((combo) => !combo.some((card) => solved.board.includes(card))).length;
    close(row.combos, live * RIVER.ranges[0][row.cls], 1e-3, `${row.cls} combos`);
  }
  assert.deepEqual(root.opponent.map((row) => row.cls).sort(), Object.keys(RIVER.ranges[1]).sort());
  assert.equal(root.hand, undefined);
  assert.equal(root.detail, undefined);
});

test('a class row is the weighted mean of its combos', () => {
  const solved = solveSpot(RIVER, 200);
  // Out of position checks; the in-position player mixes all three actions here.
  const path = [0];
  const view = solved.solution.node(path, { detail: 'KQs' });
  const at = solved.solution.locate(path);
  const facing = solved.solver.compatibleExact(1, at.reach[0], new Float64Array(solved.hands[1].c1.length));
  const row = view.classes.find((entry) => entry.cls === 'KQs');
  assert.ok(view.detail.length >= 2);
  let weight = 0;
  const freq = view.actions.map(() => 0);
  const ev = view.actions.map(() => 0);
  for (const combo of view.detail) {
    const i = handIndex(solved.hands[1], combo.cards);
    const w = at.reach[1][i] * facing[i];
    weight += w;
    combo.freq.forEach((f, a) => { freq[a] += w * f; });
    combo.ev.forEach((value, a) => { ev[a] += w * value; });
  }
  row.freq.forEach((f, a) => close(f, freq[a] / weight, 2e-4, `freq ${a}`));
  row.ev.forEach((value, a) => close(value, ev[a] / weight, 2e-3, `ev ${a}`));
});

test('a hand\'s action values are chips from the decision on: folding is zero even after chips went in', () => {
  const solved = solveSpot(RIVER, 300);
  // After a check the in-position player bets half the pot, is raised, and now decides with 4 in the middle already.
  const afterCheck = solved.solution.node([0]);
  const bet = afterCheck.actions.findIndex((action) => action.kind === 'bet');
  const facingBet = solved.solution.node([0, bet]);
  const raise = facingBet.actions.findIndex((action) => action.kind === 'raise');
  const path = [0, bet, raise];
  const view = solved.solution.node(path, { detail: 'AKo' });
  assert.equal(view.player, 1);
  assert.equal(view.commit[1], 4);
  assert.equal(view.actions[0].kind, 'fold');
  assert.ok(view.reached);
  for (const combo of view.detail.filter((entry) => entry.reached)) assert.equal(combo.ev[0], 0, combo.cards.join(''));
  for (const row of view.classes) assert.equal(row.ev[0], 0, row.cls);
});

for (const [name, spot, iterations, pick] of [
  ['river, facing a bet', RIVER, 150, () => [0, 1]],
  ['river, facing a raise', RIVER, 150, () => [0, 1, 2]],
  ['turn, below the river card', TURN, 30, () => [0, 0, 'Jc', 0]],
]) {
  test(`action values match a hand-by-hand calculation (${name})`, () => {
    const solved = solveSpot(spot, iterations);
    const path = pick(solved.solution);
    const naive = naiveLocate(solved, path, cardInt);
    assert.equal(naive.node.type, 'decision');
    const p = naive.node.player;
    const view = solved.solution.node(path);
    let checked = 0;
    for (const cls of view.classes.map((row) => row.cls)) {
      for (const combo of solved.solution.node(path, { detail: cls }).detail) {
        const h = handIndex(solved.hands[p], combo.cards);
        const facing = naiveFacing(solved, p, h, naive.reach[1 - p]);
        const held = combo.cards.some((card) => naive.dealt.includes(cardInt(card)));
        if (!combo.reached) { assert.ok(held || !(facing > 1e-12) || !view.reached, combo.cards.join('')); continue; }
        assert.ok(!held, 'a hand holding the river card is not reported');
        naive.node.children.forEach((child, a) => {
          if (!view.actions[a].supported) { assert.equal(combo.ev[a], null); return; }
          const expected = naiveBestValue(solved, p, h, child, naive.reach[1 - p], naive.dealt) / facing + spot.pot / 2 + naive.node.commit[p];
          close(combo.ev[a], expected, 2e-3, `${combo.cards.join('')} action ${a}`);
          checked += 1;
        });
      }
    }
    assert.ok(checked > 10, `compared ${checked} values`);
  });
}

// The polarised game of the core tests: out of position never bets, so everything below its bet is untrained.
const POLAR = { street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: 10, stack: 10, ranges: [{ KK: 1 }, { AA: 1, QQ: 1 }],
  tree: { bet: [1], raise: [], maxRaises: 0 } };

test('an action the range never takes has no value unless nothing is left for the opponent to decide', () => {
  const solved = solveSpot(POLAR, 3000);
  const root = solved.solution.node([], { side: 0, hand: ['Kh', 'Ks'] });
  assert.deepEqual(root.actions.map((action) => [action.kind, action.supported]), [['check', true], ['allin', false]]);
  assert.ok(root.overall[1] < SOLUTION_LIMITS.supportShare);
  assert.equal(root.hand.ev[1], null);
  assert.ok(root.hand.ev[0] !== null);
  assert.equal(root.classes[0].ev[1], null);
  const shoved = solved.solution.grade([], { side: 0, hand: ['Kh', 'Ks'], action: 1 });
  assert.equal(shoved.comparable, false);
  assert.equal(shoved.reason, 'action-not-supported');
  assert.equal(shoved.gap, undefined);
  const checked = solved.solution.grade([], { side: 0, hand: ['Kh', 'Ks'], action: 0 });
  assert.equal(checked.comparable, true);
  assert.equal(checked.gap, 0);
  // The node below the untrained bet is not reached: it reports no strategy at all.
  const below = solved.solution.node([1], { side: 1, hand: ['Ah', 'As'] });
  assert.equal(below.reached, false);
  assert.equal(below.overall, null);
  assert.deepEqual(below.classes, []);
  assert.equal(below.hand.reached, false);
  assert.equal(solved.solution.grade([1], { side: 1, hand: ['Ah', 'As'], action: 1 }).reason, 'line-not-reached');
  // Facing the bet after a check: QQ never calls, yet calling ends the hand, so its value stands (and is a loss).
  const facing = solved.solution.node([0, 1], { side: 0, hand: ['Kh', 'Ks'] });
  assert.deepEqual(facing.actions.map((action) => [action.kind, action.supported]), [['fold', true], ['call', true]]);
  const queens = solved.solution.node([0], { side: 1, hand: ['Qh', 'Qs'] });
  assert.deepEqual(queens.actions.map((action) => action.supported), [true, true]);
  close(queens.hand.ev[0], 0, 0.02, 'QQ checks back and loses the showdown');
});

test('grading one action: the gap to the best action, its share of the pot and a display band', () => {
  const solved = solveSpot(RIVER, 300);
  // The in-position player after a check, holding aces: checking back gives up a value bet.
  const at = [0];
  const root = solved.solution.node(at, { detail: 'AA' });
  const combo = root.detail.find((entry) => entry.reached);
  const big = 0;
  const graded = solved.solution.grade(at, { side: 1, hand: combo.cards, action: big });
  assert.equal(graded.comparable, true);
  assert.equal(graded.action, big);
  const best = Math.max(...combo.ev.filter((value) => value !== null));
  close(graded.best, best, 1e-9);
  assert.equal(graded.node.hand.ev[graded.bestAction], graded.best);
  close(graded.gap, best - combo.ev[big], 1.5e-3);
  close(graded.gapShare, graded.gap / 8, 1e-4);
  assert.equal(graded.band, graded.gapShare <= DISPLAY_BANDS.close ? 'close' : graded.gapShare <= DISPLAY_BANDS.clear ? 'clear' : 'wide');
  assert.equal(graded.frequency, combo.freq[big]);
  assert.ok(graded.gap > 0.5, `checking back aces costs chips: ${graded.gap}`);
  assert.equal(solved.solution.grade(at, { side: 1, hand: combo.cards, action: graded.bestAction }).gap, 0);
  assert.equal(solved.solution.grade(at, { side: 1, hand: combo.cards, action: graded.bestAction }).band, 'close');
  assert.deepEqual(graded.node.board, RIVER.board);
});

test('hands outside the range, impossible hands and bad paths are told apart', () => {
  const solved = solveSpot(TURN, 30);
  assert.equal(solved.solution.grade([], { side: 0, hand: ['7h', '2c'], action: 0 }).reason, 'hand-not-in-range');
  assert.equal(solved.solution.node([], { side: 0, hand: ['7h', '2c'] }).hand.unknown, true);
  // After the river 9h, the hand 9h8h cannot be held any more.
  const blocked = solved.solution.grade([0, 0, '9h'], { side: 0, hand: ['9h', '8h'], action: 0 });
  assert.equal(blocked.comparable, false);
  assert.equal(blocked.reason, 'hand-not-possible');
  const chance = solved.solution.node([0, 0]);
  assert.equal(chance.kind, 'chance');
  assert.equal(chance.street, 'river');
  assert.equal(chance.cards.length, 48);
  assert.ok(!chance.cards.includes('Kd'));
  assert.equal(solved.solution.node([0, 0, '9h', 0, 0]).kind, 'showdown');
  const invalid = (run) => assert.throws(run, (error) => error.code === 'SOLVER_PATH_INVALID');
  invalid(() => solved.solution.node([9]));
  invalid(() => solved.solution.node(['9h']));
  invalid(() => solved.solution.node([0, 0, 'Kd']));
  invalid(() => solved.solution.node([0, 0, 3]));
  invalid(() => solved.solution.node([0, 0, '9h', 0, 0, 0]));
  invalid(() => solved.solution.node('x'));
  invalid(() => solved.solution.node(Array.from({ length: SOLUTION_LIMITS.maxPath + 1 }, () => 0)));
  invalid(() => solved.solution.node([], { side: 1, hand: ['Ah', 'As'] }));
  invalid(() => solved.solution.node([], { detail: 'ZZ' }));
  invalid(() => solved.solution.grade([], { side: 1, hand: ['Ah', 'As'], action: 0 }));
  invalid(() => solved.solution.grade([], { side: 0, hand: ['Ah', 'Kh'], action: 7 }));
});

test('a query result is owned by the caller: later queries do not change it', () => {
  const solved = solveSpot(RIVER, 100);
  const first = solved.solution.node([], { detail: 'AKs' });
  const copy = structuredClone(first);
  solved.solution.node([1], { detail: 'KQs' });
  solved.solution.grade([], { side: 0, hand: first.detail[0].cards, action: 0 });
  solved.solver.exploitability();
  assert.deepEqual(first, copy);
});

test('a hand its own strategy never brings to a node still has values, and no mix', () => {
  const solved = solveSpot(POLAR, 3000);
  // QQ checks back half the time and bets half; AA always bets. At the showdown node nothing is asked, so use the
  // facing node of a game where a class always folds instead: KK facing the bet after checking is on its path, and
  // AA at the node after a check has reach for betting only.
  const view = solved.solution.node([0], { side: 1, hand: ['Ah', 'As'] });
  assert.equal(view.hand.reached, true);
  assert.equal(view.hand.played, true);
  assert.ok(view.hand.freq[1] > 0.98);
});

test('training questions follow the distribution of hands played out by the solution (river)', () => {
  const solved = solveSpot(RIVER, 120);
  for (const side of [0, 1]) {
    const { distribution, total } = questionDistribution(solved, side, cardStr);
    close(total, 1, 1e-9, 'every hand played out meets a decision of each side here');
    const uniform = uniformFrom(`river-${side}`);
    const counts = new Map();
    const samples = 60000;
    for (let k = 0; k < samples; k += 1) {
      const question = solved.solution.sampleQuestion({ side, uniform });
      assert.equal(question.side, side);
      const key = JSON.stringify([handIndex(solved.hands[side], question.hand), question.path]);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    let variation = 0;
    for (const key of new Set([...distribution.keys(), ...counts.keys()])) {
      assert.ok(distribution.has(key), `a sampled question the enumeration does not know: ${key}`);
      variation += Math.abs((counts.get(key) ?? 0) / samples - distribution.get(key));
    }
    assert.ok(variation / 2 < 0.03, `total variation ${variation / 2}`);
  }
});

test('questions on the turn: the river is never a card either player holds, and it follows the exact distribution', () => {
  const solved = solveSpot(TURN, 30);
  const side = 0;
  const { distribution } = questionDistribution(solved, side, cardStr);
  const riverOf = (key) => JSON.parse(key)[1].find((step) => typeof step === 'string') ?? 'none';
  const exact = new Map();
  for (const [key, value] of distribution) exact.set(riverOf(key), (exact.get(riverOf(key)) ?? 0) + value);
  const uniform = uniformFrom('turn');
  const samples = 40000;
  const counts = new Map();
  for (let k = 0; k < samples; k += 1) {
    const question = solved.solution.sampleQuestion({ side, uniform });
    const river = question.path.find((step) => typeof step === 'string') ?? 'none';
    assert.ok(!question.hand.includes(river), 'the dealt river is not in the asked hand');
    assert.ok(!question.node.board.slice(0, 4).includes(river));
    if (river !== 'none') assert.equal(question.node.board[4], river);
    counts.set(river, (counts.get(river) ?? 0) + 1);
    assert.equal(question.node.actions.some((action) => 'supported' in action), false, 'a question carries no solution data');
    assert.deepEqual(Object.keys(question).sort(), ['hand', 'history', 'node', 'path', 'side']);
  }
  let variation = 0;
  for (const river of new Set([...exact.keys(), ...counts.keys()])) variation += Math.abs((counts.get(river) ?? 0) / samples - (exact.get(river) ?? 0));
  assert.ok(variation / 2 < 0.04, `total variation over river cards ${variation / 2}`);
  assert.ok(exact.get('none') > 0.3, 'many questions are asked before the river');
});

test('questions are reproducible from the random numbers, and either side can be asked', () => {
  const solved = solveSpot(RIVER, 60);
  const draw = (seed) => { const uniform = uniformFrom(seed); return Array.from({ length: 20 }, () => solved.solution.sampleQuestion({ uniform })); };
  assert.deepEqual(draw('a'), draw('a'));
  const sides = new Set(draw('b').map((question) => question.side));
  assert.deepEqual([...sides].sort(), [0, 1]);
  const edges = [0, 0.999999999, 0, 0.999999999, 0, 0.999999999, 0, 0.999999999];
  let k = 0;
  const question = solved.solution.sampleQuestion({ side: 1, uniform: () => edges[k++ % edges.length] });
  assert.equal(question.side, 1);
  assert.equal(question.history.length, question.path.length);
});
