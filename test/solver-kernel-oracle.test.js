// The solver kernel against games whose equilibrium is known in closed form (epic 404 §7), and properties every
// solution has. Each test names the calculation that gives the answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt, scoreCards } from '../shared/poker-eval.js';
import { pairMass } from '../training/solver/cfr.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { generalUtility } from '../training/solver/kernel-utility.js';
import { CHIP, averageOf, byOrdinal, spec, utilityTable } from './helpers/solver-kernel-fixtures.mjs';

const codeOf = (run) => { try { run(); } catch (error) { return error.code; } return null; };
const DRY_RIVER = ['2c', '7d', '9h', '3s', '4c'];

/** A solved kernel spot and the average strategy of decision ordinal k: [a * n + i]. */
function solve(description, iterations, options = {}) {
  const kernelSpot = prepareKernelSpot(description, options);
  const local = createLocalSolver({ spot: kernelSpot });
  for (let it = 0; it < iterations; it += 1) local.solver.iterate();
  const storage = byOrdinal(kernelSpot, local.pages());
  const root = kernelSpot.templateSet.templates[kernelSpot.templateSet.root];
  // The first street's decisions in preorder: [node, ordinal] for the template's decision nodes.
  const decisions = [];
  for (let node = 0; node < root.size; node += 1) if (root.kind[node] === 0) decisions.push(node);
  const average = (k) => {
    const node = decisions[k];
    return averageOf(storage.regret[k], storage.sum[k], root.childCount[node], kernelSpot.hands[root.player[node]].c1.length);
  };
  const actionsOf = (k) => root.meta[root.decisionIndex[decisions[k]]].actions.map((action) => action.kind);
  const playerOf = (k) => root.player[decisions[k]];
  return { kernelSpot, local, average, actionsOf, playerOf, decisions };
}

/** Mean frequency of action `a` at decision k over the hands of player p holding one of `combos` (card strings). */
function frequency(solved, k, a, p, combos) {
  const hands = solved.kernelSpot.hands[p];
  const n = hands.c1.length;
  const wanted = new Set(combos.map(([x, y]) => Math.min(cardInt(x), cardInt(y)) * 64 + Math.max(cardInt(x), cardInt(y))));
  const strategy = solved.average(k);
  let sum = 0;
  let count = 0;
  for (let i = 0; i < n; i += 1) {
    if (!wanted.has(hands.c1[i] * 64 + hands.c2[i])) continue;
    sum += strategy[a * n + i];
    count += 1;
  }
  assert.ok(count === combos.length, 'every combo is in the range');
  return sum / count;
}
const pairsOf = (rank, board) => {
  const suits = ['s', 'h', 'd', 'c'].filter((suit) => !board.includes(`${rank}${suit}`));
  const out = [];
  for (let x = 0; x < suits.length; x += 1) for (let y = x + 1; y < suits.length; y += 1) out.push([`${rank}${suits[x]}`, `${rank}${suits[y]}`]);
  return out;
};

test('a polarized range against a bluff catcher: bluffs are s / (1 + 2s) of the bets, calls 1 / (1 + s)', () => {
  // River, pot 10, one bet of s pots that is all-in, no raise. OOP holds KK, IP AA or QQ: AA > KK > QQ on this board
  // and no combo blocks another (6 each). IP bets AA and QQ with frequency f so that KK is indifferent to calling:
  // 6f / (6 + 6f) = s / (1 + 2s), f = s / (1 + s). OOP calls with c so that QQ is indifferent to bluffing:
  // (1 - c) * 10 = c * 10s, c = 1 / (1 + s). The iteration budget is the one the cfr.js test of the same game uses.
  for (const s of [0.5, 1, 2]) {
    const solved = solve(spec({ street: 'river', board: DRY_RIVER, pot: 10, stack: 10 * s, ranges: [{ KK: 1 }, { AA: 1, QQ: 1 }],
      tree: { bet: [s], raise: [], maxRaises: 0 } }), 3000);
    assert.deepEqual(solved.actionsOf(0), ['check', 'allin']);
    assert.deepEqual(solved.actionsOf(1), ['check', 'allin']);
    assert.deepEqual(solved.actionsOf(2), ['fold', 'call']);
    const bluff = frequency(solved, 1, 1, 1, pairsOf('Q', DRY_RIVER));
    const value = frequency(solved, 1, 1, 1, pairsOf('A', DRY_RIVER));
    assert.ok(value > 0.98, `AA bets (s = ${s})`);
    assert.ok(Math.abs(bluff / (bluff + value) - s / (1 + 2 * s)) < 0.02, `bluff share ${bluff / (bluff + value)} (s = ${s})`);
    assert.ok(Math.abs(frequency(solved, 2, 1, 0, pairsOf('K', DRY_RIVER)) - 1 / (1 + s)) < 0.02, `KK calls (s = ${s})`);
    assert.ok(frequency(solved, 0, 0, 0, pairsOf('K', DRY_RIVER)) > 0.98, `KK checks (s = ${s})`);
    assert.ok(solved.local.solver.exploitability() < 0.02 * 10);
  }
});

// AKQ, half street: one physical combo of each rank, the same three on both sides, so that the six deals are the six
// ordered pairs of different ranks. On Ks Kh Js Jd Ac: AdKd makes kings full of aces (the A), KcJc kings full of
// jacks (the K), AhJh jacks full of aces (the Q).
const AKQ_BOARD = ['Ks', 'Kh', 'Js', 'Jd', 'Ac'];
const AKQ = { A: ['Ad', 'Kd'], K: ['Kc', 'Jc'], Q: ['Ah', 'Jh'] };
const akq = (s) => spec({ street: 'river', board: AKQ_BOARD, pot: 10, stack: 30, ranges: [{ AKs: 1, KJs: 1, AJs: 1 }, { AKs: 1, KJs: 1, AJs: 1 }],
  tree: { bet: [s], raise: [], maxRaises: 0 } });
const IP_FIRST = { rootState: { player: 1, checked: true } };

test('AKQ half street: the premises of the game hold before anything is solved', () => {
  const kernelSpot = prepareKernelSpot(akq(0.75), IP_FIRST);
  const combos = (p) => Array.from(kernelSpot.hands[p].c1, (c1, i) => [c1, kernelSpot.hands[p].c2[i]].sort((a, b) => a - b).join(','));
  const expected = Object.values(AKQ).map((pair) => pair.map(cardInt).sort((a, b) => a - b).join(',')).sort();
  assert.deepEqual(combos(0).slice().sort(), expected);
  assert.deepEqual(combos(1).slice().sort(), expected);
  const board = AKQ_BOARD.map(cardInt);
  const strength = (pair) => scoreCards([...pair.map(cardInt), ...board]);
  assert.ok(strength(AKQ.A) > strength(AKQ.K) && strength(AKQ.K) > strength(AKQ.Q), 'A > K > Q');
  assert.equal(pairMass(kernelSpot.hands), 6);
  const solved = solve(akq(0.75), 0, IP_FIRST);
  assert.equal(solved.playerOf(0), 1, 'the in-position player acts first');
  assert.deepEqual(solved.actionsOf(0), ['check', 'bet'], 'one bet size, no all-in');
  assert.deepEqual(solved.actionsOf(1), ['fold', 'call']);
});

test('AKQ half street: IP bluffs Q with s / (1 + s), OOP calls K with (1 - s) / (1 + s), A always bets and calls', () => {
  // OOP's K is indifferent when the bluffs are s / (1 + s) of the Q; IP's Q is indifferent when the K calls
  // (1 - s) / (1 + s) of the time: for s = 0.75, 0.4286 and 0.1429.
  for (const s of [0.5, 0.75]) {
    const solved = solve(akq(s), 3000, IP_FIRST);
    const bet = (rank) => frequency(solved, 0, 1, 1, [AKQ[rank]]);
    const call = (rank) => frequency(solved, 1, 1, 0, [AKQ[rank]]);
    assert.ok(bet('A') > 0.98 && call('A') > 0.98, `A bets and calls (s = ${s})`);
    assert.ok(Math.abs(bet('Q') - s / (1 + s)) < 0.02, `Q bluffs ${bet('Q')} (s = ${s})`);
    assert.ok(Math.abs(call('K') - (1 - s) / (1 + s)) < 0.02, `K calls ${call('K')} (s = ${s})`);
    assert.ok(bet('K') < 0.02, `K checks (s = ${s})`);
    assert.ok(call('Q') < 0.02, `Q folds (s = ${s})`);
  }
  // A pot-sized bet: K never calls, and any bluff frequency up to half is an equilibrium.
  const pot = solve(akq(1), 3000, IP_FIRST);
  assert.ok(frequency(pot, 1, 1, 0, [AKQ.K]) < 0.02, 'K folds to a pot bet');
  const q = frequency(pot, 0, 1, 1, [AKQ.Q]);
  assert.ok(q > -0.02 && q < 0.52, `Q bluffs ${q}`);
  assert.ok(pot.local.solver.exploitability() < 0.02 * 10);
});

test('properties: zero-sum chip EV, strategies that sum to one, the pair mass of what can be dealt, best response not below value', () => {
  const description = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 10, stack: 20,
    ranges: [{ AA: 1, KQs: 1, T9s: 0.5, '76s': 1, 99: 1 }, { QQ: 1, AKs: 1, '76s': 1, 55: 1, JTs: 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 1 } });
  const solved = solve(description, 25);
  const { solver } = solved.local;
  assert.ok(Math.abs(solver.gameValue(0) + solver.gameValue(1)) < 1e-9, 'zero-sum');
  // Every decision's average strategy sums to one per hand.
  const storage = byOrdinal(solved.kernelSpot, solved.local.pages());
  const set = solved.kernelSpot.templateSet;
  (function visit(t, ord) {
    const T = set.templates[t];
    const L = solved.kernelSpot.layout.templates[t];
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] !== 0) continue;
      const k = ord + T.decisionIndex[node];
      const n = solved.kernelSpot.hands[T.player[node]].c1.length;
      const average = averageOf(storage.regret[k], storage.sum[k], T.childCount[node], n);
      for (let i = 0; i < n; i += 1) {
        let total = 0;
        for (let a = 0; a < T.childCount[node]; a += 1) total += average[a * n + i];
        assert.ok(Math.abs(total - 1) < 1e-12, `decision ${k} hand ${i}`);
      }
    }
    for (let e = 0; e < T.exits; e += 1) {
      const child = T.exitTemplate[e];
      for (let c = 0; c < L.cardCount; c += 1) visit(child, ord + L.exitDBase[e] + c * solved.kernelSpot.layout.templates[child].dsize);
    }
  })(set.root, 0);
  // The pairs are the hand pairs that can be dealt together, weight by weight; none at all is refused.
  const { hands } = solved.kernelSpot;
  let mass = 0;
  for (let i = 0; i < hands[0].c1.length; i += 1) {
    for (let j = 0; j < hands[1].c1.length; j += 1) {
      if (new Set([hands[0].c1[i], hands[0].c2[i], hands[1].c1[j], hands[1].c2[j]]).size === 4) mass += hands[0].weight[i] * hands[1].weight[j];
    }
  }
  assert.ok(Math.abs(solver.pairs - mass) < 1e-9);
  assert.equal(codeOf(() => prepareKernelSpot(spec({ street: 'river', board: ['As', 'Ah', 'Ad', '2c', '7d'], pot: 10, stack: 10, ranges: [{ AKs: 1 }, { AQs: 1 }] }))),
    'SOLVER_RANGE_EMPTY');
  // Best response is never below the value of the average strategies, for each player.
  const general = createLocalSolver({ spot: solved.kernelSpot, utility: generalUtility(solved.kernelSpot, utilityTable(solved.kernelSpot, CHIP)) });
  for (let it = 0; it < 25; it += 1) general.solver.iterate();
  const { gains } = general.solver.exploitability();
  assert.ok(gains.every((gain) => gain >= 0));
  assert.ok(Math.abs((gains[0] + gains[1]) / 2 - solver.exploitability()) < 1e-9);
});
