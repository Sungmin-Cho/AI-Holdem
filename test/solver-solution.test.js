// Reading a solved spot (training/solver/solution.js): what a node reports, how one action is compared with the
// best one, and which training questions are drawn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES, cardInt, cardStr, combosOfClass, seedFrom, xorshift32 } from '../shared/poker-eval.js';
import { handIndex } from '../training/solver/ranges.js';
import { DISPLAY_BANDS, SOLUTION_LIMITS } from '../training/solver/solution.js';
import { createKernelView } from '../training/solver/kernel-view.js';
import { naiveFacing, naiveHandValue, naiveLocate, questionDistribution, solveSpot } from './helpers/solver-oracle.mjs';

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
  close(root.lineShare, 1, 1e-6, 'every deal reaches the root');
  close(root.overall.reduce((a, b) => a + b, 0), 1, 2e-4);
  assert.deepEqual(root.classes.map((row) => row.cls).sort(), Object.keys(RIVER.ranges[0]).sort());
  for (const row of root.classes) {
    close(row.freq.reduce((a, b) => a + b, 0), 1, 3e-4, row.cls);
    // Combos of the class that are off the board, times the class weight.
    const live = combosOfClass(row.cls).filter((combo) => !combo.some((card) => solved.board.includes(card))).length;
    close(row.combos, live * RIVER.ranges[0][row.cls], 1e-3, `${row.cls} combos`);
  }
  close(root.classes.reduce((sum, row) => sum + row.share, 0), 1, 1e-4, 'class shares');
  assert.deepEqual(root.opponent.map((row) => row.cls).sort(), Object.keys(RIVER.ranges[1]).sort());
  close(root.opponent.reduce((sum, row) => sum + row.share, 0), 1, 1e-4, 'opponent shares');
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
        const mine = [solved.hands[p].c1[h], solved.hands[p].c2[h]];
        const facing = naiveFacing(solved, p, mine, naive.reach[1 - p]);
        const held = mine.some((card) => naive.dealt.includes(card));
        if (!combo.reached) { assert.ok(held || !(facing > 1e-12) || !view.reached, combo.cards.join('')); continue; }
        assert.ok(!held, 'a hand holding the river card is not reported');
        naive.node.children.forEach((child, a) => {
          if (!view.actions[a].supported) { assert.equal(combo.ev[a], null); return; }
          // Both players on their average strategies below the action (the hand's own later mix included).
          const expected = naiveHandValue(solved, p, mine, h, child, naive.reach[1 - p], naive.dealt) / facing + spot.pot / 2 + naive.node.commit[p];
          close(combo.ev[a], expected, 2e-3, `${combo.cards.join('')} action ${a}`);
          checked += 1;
        });
      }
    }
    assert.ok(checked > 10, `compared ${checked} values`);
  });
}

test('how often a line is played is measured on the board it is played on', () => {
  const solved = solveSpot(TURN, 30);
  // After check, check and a river card: the out-of-position player opens the river. Every deal the board allows
  // that checked the turn through reaches this node, so the share is the probability of check-check on this river.
  for (const river of ['Jc', '9h', 'As']) {
    const path = [0, 0, river];
    const view = solved.solution.node(path);
    const naive = naiveLocate(solved, path, cardInt);
    const card = cardInt(river);
    let reached = 0;
    let allowed = 0;
    for (let i = 0; i < solved.hands[0].c1.length; i += 1) {
      for (let j = 0; j < solved.hands[1].c1.length; j += 1) {
        const held = [solved.hands[0].c1[i], solved.hands[0].c2[i], solved.hands[1].c1[j], solved.hands[1].c2[j]];
        if (new Set(held).size !== 4 || held.includes(card)) continue;
        allowed += solved.hands[0].weight[i] * solved.hands[1].weight[j];
        reached += naive.reach[0][i] * naive.reach[1][j];
      }
    }
    close(view.lineShare, reached / allowed, 1e-5, river);
    assert.ok(view.lineShare <= 1 + 1e-9);
  }
  // The turn node after a check: no card was dealt, so the share is the plain probability of the check.
  const afterCheck = solved.solution.node([0]);
  close(afterCheck.lineShare, solved.solution.node([]).overall[0], 2e-4);
});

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
  const shoved = solved.solution.grade([], { side: 0, hand: ['Kh', 'Ks'], action: 1, converged: true });
  assert.equal(shoved.comparable, false);
  assert.equal(shoved.reason, 'action-not-supported');
  assert.equal(shoved.gap, undefined);
  // Checking is the only action with a value: there is nothing to compare it with, so no band is given.
  const checked = solved.solution.grade([], { side: 0, hand: ['Kh', 'Ks'], action: 0, converged: true });
  assert.equal(checked.comparable, true);
  assert.equal(checked.alternatives, 1);
  assert.equal(checked.gap, 0);
  assert.equal(checked.band, null);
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
  const graded = solved.solution.grade(at, { side: 1, hand: combo.cards, action: 0, converged: true });
  assert.equal(graded.comparable, true);
  assert.equal(graded.outside, false);
  assert.equal(graded.action, 0);
  assert.equal(graded.alternatives, 3);
  const best = Math.max(...combo.ev.filter((value) => value !== null));
  close(graded.best, best, 1e-9);
  assert.equal(graded.node.hand.ev[graded.bestAction], graded.best);
  close(graded.gap, best - combo.ev[0], 1.5e-3);
  close(graded.gapShare, graded.gap / 8, 1e-4);
  assert.equal(graded.band, graded.gapShare <= DISPLAY_BANDS.close ? 'close' : graded.gapShare <= DISPLAY_BANDS.clear ? 'clear' : 'wide');
  assert.notEqual(graded.band, 'close');
  assert.equal(graded.frequency, combo.freq[0]);
  assert.ok(graded.gap > 0.5, `checking back aces costs chips: ${graded.gap}`);
  const top = solved.solution.grade(at, { side: 1, hand: combo.cards, action: graded.bestAction, converged: true });
  assert.equal(top.gap, 0);
  assert.equal(top.band, 'close');
  assert.deepEqual(graded.node.board, RIVER.board);
  // A solve that is not close to equilibrium gives the numbers and no band.
  const unfinished = solved.solution.grade(at, { side: 1, hand: combo.cards, action: 0 });
  assert.equal(unfinished.band, null);
  assert.equal(unfinished.gap, graded.gap);
  const raw = solveSpot(RIVER, 1);
  assert.equal(raw.solution.grade(at, { side: 1, hand: combo.cards, action: 0, converged: false }).band, null);
});

test('a hand outside the range is compared as a hypothetical against the solve\'s fixed opponent', () => {
  const solved = solveSpot(RIVER, 300);
  const at = [0];
  const hand = ['7h', '2c'];
  assert.equal(handIndex(solved.hands[1], hand), -1);
  const view = solved.solution.node(at, { side: 1, hand });
  assert.deepEqual({ ...view.hand, ev: undefined }, { cards: hand, outside: true, reached: true, reach: 0, freq: null, ev: undefined });
  // Its values: the opponent on the average strategy, this hand on its best line below each action.
  const naive = naiveLocate(solved, at, cardInt);
  const mine = hand.map(cardInt);
  const facing = naiveFacing(solved, 1, mine, naive.reach[0]);
  naive.node.children.forEach((child, a) => {
    close(view.hand.ev[a], naiveHandValue(solved, 1, mine, null, child, naive.reach[0], naive.dealt) / facing + RIVER.pot / 2 + naive.node.commit[1], 2e-3, `action ${a}`);
  });
  close(view.hand.ev[0], 0, 1e-9, 'seven high checks back and loses');
  const graded = solved.solution.grade(at, { side: 1, hand, action: 0, converged: true });
  assert.equal(graded.comparable, true);
  assert.equal(graded.outside, true);
  assert.equal(graded.band, null, 'a hypothetical gets no band');
  assert.equal(graded.frequency, null);
  close(graded.gap, Math.max(...view.hand.ev) - view.hand.ev[0], 1.5e-3);
  // The ranges of the solve are untouched by the question.
  assert.equal(handIndex(solved.hands[1], hand), -1);
  assert.equal(solved.solution.node(at).classes.some((row) => row.cls === '72o'), false);
});

test('impossible hands and bad paths are told apart', () => {
  const solved = solveSpot(TURN, 30);
  // After the river 9h, the hand 9h8h cannot be held any more, although the opponent's reach is untouched.
  const blocked = solved.solution.grade([0, 0, '9h'], { side: 0, hand: ['9h', '8h'], action: 0, converged: true });
  assert.equal(blocked.comparable, false);
  assert.equal(blocked.reason, 'hand-not-possible');
  assert.deepEqual(blocked.node.hand, { cards: ['9h', '8h'], reached: false });
  const detail = solved.solution.node([0, 0, '9h'], { detail: '98s' }).detail;
  assert.deepEqual(detail.find((entry) => entry.cards.includes('9h')), { cards: ['9h', '8h'], reached: false });
  assert.ok(detail.some((entry) => entry.reached));
  // A hand outside the range that holds a board card or the river card is impossible too.
  for (const hand of [['Kd', '2c'], ['9h', '2c']]) {
    assert.equal(solved.solution.grade([0, 0, '9h'], { side: 0, hand, action: 0 }).reason, 'hand-not-possible');
    assert.deepEqual(solved.solution.node([0, 0, '9h'], { side: 0, hand }).hand, { cards: hand, outside: true, reached: false });
  }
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
  invalid(() => solved.solution.node([], { side: 0, hand: ['Ah', 'Ah'] }));
  invalid(() => solved.solution.node([], { side: 0, hand: ['Ah'] }));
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
  solved.solution.grade([0], { side: 1, hand: ['7h', '2c'], action: 0 });
  solved.solver.exploitability();
  assert.deepEqual(first, copy);
});

test('a hand that hardly ever takes a line still has a mix and values at the nodes of that line', () => {
  const river = solveSpot(RIVER, 300);
  // In position bets small after a check and is raised. Hands that almost never bet small have next to no reach here.
  const path = [0, 1, 2];
  const view = river.solution.node(path);
  assert.ok(view.reached);
  let rare = 0;
  for (const row of view.classes) {
    for (const combo of river.solution.node(path, { detail: row.cls }).detail.filter((entry) => entry.reached)) {
      assert.equal(combo.ev[0], 0);
      assert.ok(combo.ev.every((value) => typeof value === 'number'));
      assert.ok(Math.abs(combo.freq.reduce((a, b) => a + b, 0) - 1) < 3e-4);
      if (combo.reach < 0.01) rare += 1;
    }
  }
  assert.ok(rare > 0, 'some hands hardly ever get here');
});

test('training questions follow the distribution of hands played out by the solution (river)', () => {
  const solved = solveSpot(RIVER, 120);
  for (const side of [0, 1]) {
    const { distribution } = questionDistribution(solved, side, cardStr);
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

test('every visit of a decision is equally likely, however many decisions its hand held', () => {
  // On the turn the out-of-position player decides once or several times in a hand (check, then facing a bet, then
  // the river). Count questions by how deep they sit and compare with the exact visit frequencies.
  const solved = solveSpot(TURN, 30);
  const { distribution } = questionDistribution(solved, 0, cardStr);
  const depthOf = (key) => JSON.parse(key)[1].length;
  const exact = new Map();
  for (const [key, value] of distribution) exact.set(depthOf(key), (exact.get(depthOf(key)) ?? 0) + value);
  assert.ok(exact.size >= 3, 'decisions come up at several depths');
  const uniform = uniformFrom('visits');
  const samples = 40000;
  const counts = new Map();
  for (let k = 0; k < samples; k += 1) {
    const depth = solved.solution.sampleQuestion({ side: 0, uniform }).path.length;
    counts.set(depth, (counts.get(depth) ?? 0) + 1);
  }
  for (const [depth, share] of exact) close((counts.get(depth) ?? 0) / samples, share, 0.012, `depth ${depth}`);
  // The root is asked less often than once per hand: a hand with later decisions spreads over them.
  assert.ok(exact.get(0) < 0.75);
});

test('questions are reproducible from the random numbers, and either side can be asked', () => {
  const solved = solveSpot(RIVER, 60);
  const draw = (seed) => { const uniform = uniformFrom(seed); return Array.from({ length: 20 }, () => solved.solution.sampleQuestion({ uniform })); };
  assert.deepEqual(draw('a'), draw('a'));
  const sides = new Set(draw('b').map((question) => question.side));
  assert.deepEqual([...sides].sort(), [0, 1]);
  // The smallest random number picks the first pair, the first action everywhere and the first decision met.
  const first = solved.solution.sampleQuestion({ side: 1, uniform: () => 0 });
  assert.equal(first.side, 1);
  assert.equal(first.history.length, first.path.length);
  assert.ok(first.path.every((step) => step === 0));
  // The largest one never throws: it yields a question or, when every hand it plays out is turned down, nothing.
  const last = solved.solution.sampleQuestion({ side: 0, uniform: () => 1 - 2 ** -32 });
  assert.ok(last === null || last.side === 0);
});

test('with no seat asked for, each seat gets half the questions, whichever decides more often', () => {
  // In the polar game the in-position player decides once in every hand (after the check) and the out-of-position
  // player twice in most (the root, and facing the bet): by visits it would get well over half.
  const solved = solveSpot(POLAR, 600);
  const visits = [0, 1].map((side) => { let n = 0; for (const key of questionDistribution(solved, side, cardStr).distribution.keys()) n += JSON.parse(key)[1].length >= 0 ? 1 : 0; return n; });
  assert.ok(visits[0] > 0 && visits[1] > 0);
  const uniform = uniformFrom('either-side');
  const count = [0, 0];
  for (let k = 0; k < 8000; k += 1) count[solved.solution.sampleQuestion({ uniform }).side] += 1;
  close(count[0] / 8000, 0.5, 0.03, 'the seat is drawn evenly first');
});

test('when no hand that is played out is kept, the sampler gives up instead of looping', () => {
  const solved = solveSpot(RIVER, 20);
  let calls = 0;
  // Every acceptance draw is refused: the largest random number is never below (decisions met) / (most possible),
  // except when a hand meets the most decisions possible.
  const question = solved.solution.sampleQuestion({ side: 1, uniform: () => { calls += 1; return 1 - 2 ** -32; } });
  assert.ok(question === null || question.side === 1);
  assert.ok(calls <= SOLUTION_LIMITS.maxSampleTries * 40, `bounded work: ${calls} random numbers`);
});

test('#363: a grade keeps its unrounded share for the trainer record, and its band is that share\'s', () => {
  const solved = solveSpot(RIVER, 300);
  const at = [0];
  const combo = solved.solution.node(at, { detail: 'AA' }).detail.find((entry) => entry.reached);
  const best = Math.max(...combo.ev.filter((value) => value !== null));
  for (let action = 0; action < 3; action += 1) {
    const graded = solved.solution.grade(at, { side: 1, hand: combo.cards, action, converged: true });
    // The node's values are rounded to three decimals; the share is not.
    close(graded.exact.gapShare, Math.max(0, best - combo.ev[action]) / 8, 2e-4);
    close(graded.gapShare, graded.exact.gapShare, 5e-5 + 1e-12);
    assert.equal(graded.band, graded.exact.gapShare <= DISPLAY_BANDS.close ? 'close' : graded.exact.gapShare <= DISPLAY_BANDS.clear ? 'clear' : 'wide');
  }
  // Not comparable: no share at all.
  assert.equal(Object.hasOwn(solved.solution.grade([1], { side: 1, hand: ['Ah', 'As'], action: 1 }), 'exact'), false);
  // Just past the "close" bound: shown as 0.01, kept (and banded) as what it is.
  const edge = solveSpot(RIVER, 350).solution.grade([0], { side: 1, hand: ['Ac', 'As'], action: 1, converged: true });
  assert.equal(edge.gapShare, 0.01);
  assert.ok(edge.exact.gapShare > DISPLAY_BANDS.close && edge.exact.gapShare < 0.0101, `${edge.exact.gapShare}`);
  assert.equal(edge.band, 'clear');
});

// Writes the strategy of a node as sums: sumsOf(class name of the hand) is the row of one hand.
function writeSums(solved, node, sumsOf) {
  const hands = solved.hands[node.player];
  const rows = Array.from(hands.cls, (cls) => sumsOf(HAND_CLASSES[cls]));
  node.sum.set(Float64Array.from({ length: rows.length * node.actions.length }, (_, x) => rows[x % rows.length][Math.floor(x / rows.length)]));
}
// Every order of the four suits, as a function of a card's text.
const SUITS = ['s', 'h', 'd', 'c'];
const ORDERS = SUITS.flatMap((a) => SUITS.flatMap((b) => SUITS.flatMap((c) => SUITS.map((d) => [a, b, c, d])))).filter((order) => new Set(order).size === 4).map((order) => (card) => card[0] + order[SUITS.indexOf(card[1])]);
const oneBet = (board, ranges) => solveSpot({ street: 'river', board, pot: 7.5, stack: 2.5, ranges, tree: { bet: [1], raise: [], maxRaises: 0 } }, 0);

test('a share that is exactly the least counts, under every name of the suits, and one a millionth of itself below it does not', () => {
  assert.equal(ORDERS.length, 24);
  const LOW = ['2c', '3d', '4h', '7d', '8c'];
  for (const named of ORDERS) {
    const board = LOW.map(named);
    // A bet the whole range makes once in 200 times has a value; summed in doubles the share comes out just under 0.005.
    const even = oneBet(board, [{ AKo: 0.25 }, { AKs: 1 }]);
    for (const [sums, supported] of [[[199, 1], true], [[199 * (1 + 1e-6), 1], false]]) {
      writeSums(even, even.tree.root, () => sums);
      const view = even.solution.node([]);
      assert.deepEqual([view.overall[1], view.actions[1].supported, typeof view.classes[0].ev[1]], [0.005, supported, supported ? 'number' : 'object'], `${sums}`);
    }
    // A check made once in a thousand times leads to a decision that is shown.
    const line = oneBet(board, [{ KJs: 0.75 }, { AKo: 0.4 }]);
    for (const [sums, reached] of [[[1, 999], true], [[1, 999 * (1 + 1e-6)], false]]) {
      writeSums(line, line.tree.root, () => sums);
      const view = line.solution.node([0]);
      assert.deepEqual([view.lineShare, view.reached, view.classes.length > 0], [0.001, reached, reached], `${sums}`);
    }
  }
});

test('a share that is exactly the least counts where nearly all of a range is blocked: what is left is summed by itself', () => {
  // The aces of the other player take away every hand of the first that holds one. What they can meet is what is left of the
  // sums over the whole range, and came out far enough off to move the share of the line across its least: in the first spot
  // in what reaches the line (9 light 32o hands), in the second in what the board deals (the kings there).
  const BLOCKING = ['Ac', 'Ad', 'Ks', 'Kc', '2d'];
  const withAce = (ranks, weight) => Object.fromEntries([...ranks].flatMap((rank) => [[`A${rank}s`, weight], [`A${rank}o`, weight]]));
  for (const range of [{ ...withAce('QJT98765', 1), '32o': 0.0001 }, { ...withAce('KQJT98765432', 0.9), AA: 0.9, KK: 0.0001 }]) {
    const spot = oneBet(BLOCKING, [range, { AA: 1 }]);
    for (const [other, reached] of [[999, true], [999 * (1 + 1e-6), false]]) {
      writeSums(spot, spot.tree.root, (cls) => (cls[0] === 'A' ? [1, 0] : [1, other]));
      const view = spot.solution.node([0]);
      assert.deepEqual([view.lineShare, view.reached], [0.001, reached], `${Object.keys(range).at(-1)} ${other}`);
    }
    // Only what is decided reads the sums made again: the weights shown, and those a lock is filled by, stay as they were.
    const { p, weight, equity } = spot.solution.fillInput([0]);
    const facing = () => spot.solver.compatibleExact(p, equity.reach[1 - p], new Float64Array(weight.length));
    const plain = facing();
    assert.deepEqual(weight, plain.map((met, i) => (met > 0 ? equity.reach[p][i] * met : 0)));
    // The view of a flop solve (kernel-view.js) is asked the same way: what is asked to be summed again, it sums again.
    const flop = createKernelView({ lazy: null, kernel: null, spot: { board: spot.board, hands: spot.hands, description: '{}' } }).view;
    const everyHand = (solver) => solver.compatibleExact(p, equity.reach[1 - p], new Float64Array(weight.length), 1);
    assert.deepEqual(everyHand(flop), everyHand(spot.solver));
  }
});

test('an action taken exactly as often as the least is compared where nearly all of a range is blocked', () => {
  // The first player checks every ace and 1 of 20 of its 32o. The second player's aces meet only those 32o, and are all that
  // bets; its kings, which never bet, are most of its range. The bet is 0.005 of the range when the aces bet 1,432,081 times
  // in 2,000,000 (whole sums: the store holds them exactly).
  const aces = Object.fromEntries([...'QJT98765'].flatMap((rank) => [[`A${rank}s`, 0.9999], [`A${rank}o`, 0.9999]]));
  const spot = oneBet(['Ac', 'Ad', 'Ks', 'Kc', '2d'], [{ ...aces, '32o': 0.0001 }, { AA: 1, KK: 0.0001 }]);
  writeSums(spot, spot.tree.root, (cls) => (cls[0] === 'A' ? [1, 0] : [1, 19]));
  for (const [bet, supported] of [[[567919, 1432081], true], [[567921, 1432079], false]]) {
    writeSums(spot, spot.tree.root.children[0], (cls) => (cls === 'AA' ? bet : [1, 0]));
    const view = spot.solution.node([0]);
    assert.deepEqual([view.overall[1], view.actions[1].supported], [0.005, supported], `${bet}`);
  }
});

test('an action share is held against sums made again on both sides of it', () => {
  // The second player holds aces only, so its bet's share is how often those aces bet: 1 in 200 exactly, whatever they meet.
  // What they meet is a king hand of very little weight, which left over from the whole range comes out far enough off that
  // a sum made again on one side of the share and not on the other moves it across the least.
  const aces = Object.fromEntries([...'KQJT98765432'].flatMap((rank) => [[`A${rank}s`, 0.9], [`A${rank}o`, 0.9]]));
  const spot = oneBet(['Ac', 'Ad', 'Ks', 'Kc', '2d'], [{ ...aces, AA: 0.9, KK: 0.0001 }, { AA: 1 }]);
  writeSums(spot, spot.tree.root, (cls) => (cls[0] === 'A' ? [1, 0] : [1, 995]));
  writeSums(spot, spot.tree.root.children[0], () => [199, 1]);
  const view = spot.solution.node([0]);
  assert.deepEqual([view.overall[1], view.actions[1].supported, typeof view.classes[0].ev[1]], [0.005, true, 'number']);
});
