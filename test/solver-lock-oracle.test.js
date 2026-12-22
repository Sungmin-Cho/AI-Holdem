// The exact best response to a player whose every decision is locked (issue 487), against games whose answer is known
// in closed form, and what a lock keeps: the locked strategy itself, and a gap that measures only what the players may
// still choose. Each test names the calculation that gives the answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardInt } from '../shared/poker-eval.js';
import { createSolver, pairMass } from '../training/solver/cfr.js';
import { LOCK_LIMITS, checkBlocking } from '../training/solver/locks.js';
import { prepareSpot } from '../training/solver/spot.js';
import { mulberry32 } from './helpers/fixtures.js';
import { CHIP, averageOf, enumerateValues, spec, utilityOfNode } from './helpers/solver-kernel-fixtures.mjs';

const POT = 10;
const ACE = cardInt('As') >> 2;
const codeOf = (run) => { try { run(); } catch (error) { return error.code; } return null; };
const near = (seen, wanted, label) => assert.ok(Math.abs(seen - wanted) < 1e-9, `${label}: ${seen}, not ${wanted}`);

/**
 * River, one bet of `s` pots that is all-in, no raise. OOP holds KK, IP AA or QQ: AA > KK > QQ on this board and no
 * combo blocks another (6 each), so each of IP's two ranks is half of every value. The decisions, by who acts and what
 * is in front: OOP first (check, all-in), IP after a check (check, all-in), each of them facing the all-in (fold, call).
 */
function polarized(s) {
  const prepared = prepareSpot(spec({ street: 'river', board: ['2c', '7d', '9h', '3s', '4c'], pot: POT, stack: s * POT,
    ranges: [{ KK: 1 }, { AA: 1, QQ: 1 }], tree: { bet: [s], raise: [], maxRaises: 0 } }));
  const at = (player, facing) => prepared.tree.decisions.find((node) => node.player === player && node.toCall > 0 === facing);
  return { ...prepared, first: at(0, false), oopFacing: at(0, true), ipChecked: at(1, false), ipFacing: at(1, true) };
}
/** A two-action strategy: the second action with probability `second(hand is a pair of aces)`. */
function rows({ hands }, node, second) {
  const { c1 } = hands[node.player];
  const n = c1.length;
  const out = new Float64Array(2 * n);
  for (let i = 0; i < n; i += 1) { const q = second(c1[i] >> 2 === ACE); out[i] = 1 - q; out[n + i] = q; }
  return out;
}
const lockOf = (game, entries) => new Map(entries.map(([node, second]) => [node, rows(game, node, second)]));
const solverOf = (game, locks) => createSolver({ tree: game.tree, board: game.board, hands: game.hands, ...(locks ? { locks } : {}) });

test('against a bluff catcher that calls with c, aces bet unless c is 0 and queens bluff below c = 1 / (1 + s)', () => {
  // IP, after the check: aces check for P/2 and bet for (1 - c) P/2 + c (P/2 + B); queens check for -P/2 and bet for
  // (1 - c) P/2 - c (P/2 + B). An equal value takes the first action, the check.
  for (const s of [0.5, 1, 2]) {
    for (const c of [0, 0.3, 1 / (1 + s) - 0.05, 1 / (1 + s) + 0.05, 1]) {
      const game = polarized(s);
      const B = s * POT;
      const locks = lockOf(game, [[game.first, () => 0], [game.oopFacing, () => c]]);
      const solver = solverOf(game, locks);
      const value = solver.bestResponse(1);
      const aces = [POT / 2, (1 - c) * (POT / 2) + c * (POT / 2 + B)];
      const queens = [-POT / 2, (1 - c) * (POT / 2) - c * (POT / 2 + B)];
      near(value, (Math.max(...aces) + Math.max(...queens)) / 2, `value (s ${s}, c ${c})`);
      const played = solver.averageStrategy(game.ipChecked);
      const wanted = rows(game, game.ipChecked, (ace) => (ace ? Number(c > 0) : Number(c < 1 / (1 + s))));
      assert.deepEqual([...played], [...wanted], `strategy (s ${s}, c ${c})`);
      near(solver.exploitability(), 0, 'nothing is left to gain for the player who may choose');
    }
  }
});

test('an exact tie takes the first action: queens check against c = 1/2 for a pot-sized bet', () => {
  // s = 1, c = 1/2 are exact in binary: betting is worth P/4 - (P/2 + P)/2 = -P/2, the check's value to the last bit.
  const game = polarized(1);
  const solver = solverOf(game, lockOf(game, [[game.first, () => 0], [game.oopFacing, () => 0.5]]));
  near(solver.bestResponse(1), (POT / 4 + (POT / 2 + POT) / 2 - POT / 2) / 2, 'value');
  assert.deepEqual([...solver.averageStrategy(game.ipChecked)], [...rows(game, game.ipChecked, (ace) => Number(ace))]);
});

test('against aces that always bet and queens that bluff with b, kings call above b = s / (1 + s)', () => {
  // OOP: folding to the bet is worth -b P/2 over both ranks, calling -(1 - b) B/2; leading all-in gets called by aces
  // and folds out queens, -B/2, never better than the check and call.
  for (const s of [0.5, 1, 2]) {
    for (const b of [0, 0.1, s / (1 + s) - 0.05, s / (1 + s) + 0.05, 1]) {
      const game = polarized(s);
      const B = s * POT;
      const solver = solverOf(game, lockOf(game, [[game.ipChecked, (ace) => (ace ? 1 : b)], [game.ipFacing, (ace) => Number(ace)]]));
      near(solver.bestResponse(0), Math.max(-b * POT / 2, -(1 - b) * B / 2), `value (s ${s}, b ${b})`);
      const calls = Number(b > s / (1 + s));
      assert.deepEqual([...solver.averageStrategy(game.oopFacing)], [...rows(game, game.oopFacing, () => calls)], `strategy (s ${s}, b ${b})`);
    }
  }
});

test('a locked mistake is not counted as a gain its player could still take', () => {
  // Queens that check back are always beaten: a pot-sized bet makes kings fold and wins P instead of losing it, on half
  // of the deals. With the whole of IP locked nothing is left to choose; the same two strategies without the locks leave
  // IP that P / 2, and the gap is the mean of the two players' gains.
  const game = polarized(1);
  const entries = [[game.ipChecked, () => 0], [game.ipFacing, (ace) => Number(ace)]];
  const locked = solverOf(game, lockOf(game, entries));
  locked.bestResponse(0);
  near(locked.exploitability(), 0, 'the constrained gap');
  // The same two strategies, laid as averages under a tree without locks (a lock taken off leaves an empty storage,
  // which plays every action alike: a gap of 3.75 BB).
  const free = polarized(1);
  const solver = solverOf(free);
  for (const name of ['first', 'oopFacing', 'ipChecked', 'ipFacing']) free[name].sum.set(locked.averageStrategy(game[name]));
  near(solver.exploitability(), POT / 4, 'without the locks IP gains by bluffing its queens');
});

test('a lock is given back bit for bit, its storage is never written, and it does not outlive its solve', () => {
  const game = polarized(1);
  const third = 1 / 3;
  const locks = lockOf(game, [[game.ipChecked, (ace) => (ace ? 1 : third)]]);
  const before = [...locks.get(game.ipChecked)];
  const solver = solverOf(game, locks);
  for (let it = 0; it < 200; it += 1) solver.iterate();
  assert.deepEqual([...solver.averageStrategy(game.ipChecked)], before);
  // What is given back is a copy: writing into it changes neither the lock nor what the solver plays there.
  solver.averageStrategy(game.ipChecked).fill(0);
  assert.deepEqual([...locks.get(game.ipChecked)], before);
  assert.deepEqual([...solver.averageStrategy(game.ipChecked)], before);
  assert.ok(game.ipChecked.regret.every((x) => Object.is(x, 0)) && game.ipChecked.sum.every((x) => Object.is(x, 0)));
  assert.ok(game.oopFacing.sum.some((x) => x > 0), 'the rest of the game was solved');
  // A new solve on the same tree, without locks, is the solve of a fresh tree.
  const fresh = polarized(1);
  const [again, reference] = [solverOf(game), solverOf(fresh)];
  for (let it = 0; it < 50; it += 1) { again.iterate(); reference.iterate(); }
  game.tree.decisions.forEach((node, k) => assert.deepEqual([...node.sum], [...fresh.tree.decisions[k].sum], `decision ${k}`));
});

test('a best response needs one player locked everywhere and the other nowhere', () => {
  const game = polarized(1);
  assert.equal(codeOf(() => solverOf(game).bestResponse(1)), 'SOLVER_SPEC_INVALID', 'nobody is locked');
  assert.equal(codeOf(() => solverOf(game, lockOf(game, [[game.first, () => 0]])).bestResponse(1)), 'SOLVER_SPEC_INVALID', 'one decision of two');
  const oop = [[game.first, () => 0], [game.oopFacing, () => 0.5]];
  assert.equal(codeOf(() => solverOf(game, lockOf(game, oop)).bestResponse(0)), 'SOLVER_SPEC_INVALID', 'the locked player itself');
  assert.equal(codeOf(() => solverOf(game, lockOf(game, [...oop, [game.ipChecked, () => 0]])).bestResponse(1)), 'SOLVER_SPEC_INVALID', 'a decision of the hero too');
  // A row that loses mass would lose it from every value below: 1 - 1e-9 is refused, the rounding of a sum is not.
  const short = lockOf(game, oop);
  short.get(game.oopFacing)[0] -= 1e-9;
  assert.equal(codeOf(() => solverOf(game, short)), 'SOLVER_SPEC_INVALID');
  // Locks of nothing, and of a decision the tree does not have.
  assert.equal(codeOf(() => solverOf(game, new Map())), 'SOLVER_SPEC_INVALID', 'no lock');
  const other = polarized(1);
  assert.equal(codeOf(() => solverOf(game, lockOf(other, [[other.first, () => 0]]))), 'SOLVER_SPEC_INVALID', 'a decision of another tree');
});

test('a best response leaves nothing of what the solver had learned before it', () => {
  const locksOf = (game) => lockOf(game, [[game.first, () => 0], [game.oopFacing, () => 0.3]]);
  const [game, fresh] = [polarized(1), polarized(1)];
  const [solver, reference] = [solverOf(game, locksOf(game)), solverOf(fresh, locksOf(fresh))];
  for (let it = 0; it < 5; it += 1) solver.iterate();
  assert.ok(game.ipChecked.sum.some((x) => x > 0) && game.ipChecked.regret.some((x) => x !== 0), 'it had learned something');
  assert.equal(solver.bestResponse(1), reference.bestResponse(1));
  for (const [k, node] of game.tree.decisions.entries()) {
    assert.deepEqual([...solver.averageStrategy(node)], [...reference.averageStrategy(fresh.tree.decisions[k])], `decision ${k}`);
    assert.ok(node.regret.every((x) => Object.is(x, 0)), `decision ${k}: regrets`);
  }
});

// AKQ, half street (the game of solver-kernel-oracle.test.js): one combo of each rank, the same three on both sides, six
// equal deals. cfr.js plays it on the part of the tree after OOP's check, whose decisions are numbered afresh.
const AKQ_BOARD = ['Ks', 'Kh', 'Js', 'Jd', 'Ac'];
const RANK_OF = { A: ['Ad', 'Kd'], K: ['Kc', 'Jc'], Q: ['Ah', 'Jh'] };
function akq(s) {
  const whole = prepareSpot(spec({ street: 'river', board: AKQ_BOARD, pot: POT, stack: 3 * POT,
    ranges: [{ AKs: 1, KJs: 1, AJs: 1 }, { AKs: 1, KJs: 1, AJs: 1 }], tree: { bet: [s], raise: [], maxRaises: 0 } }));
  const decisions = [];
  const root = whole.tree.root.children[0];
  (function visit(node) { if (node.type === 'decision') { node.id = decisions.length; decisions.push(node); node.children.forEach(visit); } }(root));
  assert.deepEqual(decisions.map((node) => node.player), [1, 0], 'IP checks or bets, OOP folds or calls');
  const indexOf = (p, rank) => {
    const wanted = RANK_OF[rank].map(cardInt);
    return Array.from(whole.hands[p].c1).findIndex((card, i) => wanted.includes(card) && wanted.includes(whole.hands[p].c2[i]));
  };
  const strategy = (p, second) => {
    const out = new Float64Array(6);
    for (const [rank, q] of Object.entries(second)) { out[indexOf(p, rank)] = 1 - q; out[3 + indexOf(p, rank)] = q; }
    return out;
  };
  return { game: { ...whole, tree: { ...whole.tree, root, decisions } }, ip: decisions[0], oop: decisions[1], strategy };
}

test('AKQ half street: kings call a bluffer above s / (1 + s), queens bluff a caller below (1 - s) / (1 + s)', () => {
  for (const s of [0.5, 0.75]) {
    const B = s * POT;
    for (const b of [0, s / (1 + s) - 0.05, s / (1 + s) + 0.05, 1]) {
      const { game, ip, oop, strategy } = akq(s);
      const solver = solverOf(game, new Map([[ip, strategy(1, { A: 1, K: 0, Q: b })]]));
      // Six deals. OOP's A beats a checked K and Q and takes the bluffs; its K folds for -P/2 or calls; its Q loses.
      const kings = Math.max(-(1 + b) * POT / 2, (b - 1) * (POT / 2 + B));
      near(solver.bestResponse(0), (POT + b * B + (1 - b) * POT / 2 + kings - POT) / 6, `OOP's value (s ${s}, b ${b})`);
      assert.deepEqual([...solver.averageStrategy(oop)], [...strategy(0, { A: Number(b > 0), K: Number(b > s / (1 + s)), Q: 0 })], `OOP's strategy (s ${s}, b ${b})`);
    }
    for (const c of [0, (1 - s) / (1 + s) - 0.05, (1 - s) / (1 + s) + 0.05, 1]) {
      const { game, ip, oop, strategy } = akq(s);
      const solver = solverOf(game, new Map([[oop, strategy(0, { A: 1, K: c, Q: 0 })]]));
      // IP's A wins P/2 and the bet of the kings that call; its K does best to check; its Q checks for -P/2 or bluffs.
      near(solver.bestResponse(1), (POT + c * B + Math.max(-POT, -B - c * (POT + B))) / 6, `IP's value (s ${s}, c ${c})`);
      assert.deepEqual([...solver.averageStrategy(ip)], [...strategy(1, { A: Number(c > 0), K: 0, Q: Number(c < (1 - s) / (1 + s)) })], `IP's strategy (s ${s}, c ${c})`);
    }
  }
});

test('with only the river bet locked, the rest of the game is solved around it', () => {
  // IP bets aces and bluffs queens with b, held fixed; kings face it with everything else free. Above b = s / (1 + s)
  // calling is the better answer, below it folding.
  for (const [b, call] of [[0.3, 0], [0.7, 1]]) {
    const game = polarized(1);
    const locks = lockOf(game, [[game.ipChecked, (ace) => (ace ? 1 : b)]]);
    const solver = solverOf(game, locks);
    for (let it = 0; it < 3000; it += 1) solver.iterate();
    const facing = solver.averageStrategy(game.oopFacing);
    const n = game.hands[0].c1.length;
    // Kings lead all-in never: aces call it and queens fold.
    for (let i = 0; i < n; i += 1) assert.ok(Math.abs(facing[n + i] - call) < 0.02, `kings call with ${facing[n + i]} (b ${b})`);
    assert.ok(solver.exploitability() < 0.02 * POT, 'the constrained gap closes');
    assert.deepEqual([...solver.averageStrategy(game.ipChecked)], [...locks.get(game.ipChecked)]);
  }
});

/** Random locks on the decisions `wanted` names: quarters, so that every row sums to exactly one. */
function randomLocks({ tree, hands }, wanted, uniform) {
  const locks = new Map();
  for (const node of tree.decisions) {
    if (!wanted(node)) continue;
    const n = hands[node.player].c1.length;
    const actions = node.actions.length;
    const out = new Float64Array(actions * n);
    for (let i = 0; i < n; i += 1) for (let unit = 0; unit < 4; unit += 1) out[Math.floor(uniform() * actions) * n + i] += 0.25;
    locks.set(node, out);
  }
  return locks;
}
const enumerated = (game, locks) => enumerateValues({ ...game, utilityOf: utilityOfNode(CHIP), locked: (node) => locks.has(node),
  strategyOf: (node) => locks.get(node) ?? averageOf(node.regret, node.sum, node.actions.length, game.hands[node.player].c1.length) });

const RIVER_SPOT = spec({ street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 10, stack: 35,
  ranges: [{ AKs: 1, 99: 0.5, T8s: 1, 77: 1, QJs: 0.25 }, { KQs: 1, 44: 1, T8s: 0.5, A9s: 1, '86s': 1 }], tree: { bet: [0.5, 1], raise: [0.6], maxRaises: 2 } });
const TURN_SPOT = spec({ street: 'turn', board: ['Ks', '9d', '4c', '7h'], pot: 10, stack: 15,
  ranges: [{ AKs: 1, 99: 0.5 }, { KQs: 1, T8s: 0.5 }], tree: { bet: [1], raise: [], maxRaises: 0 } });

test('a best response and a constrained gap are what hand-by-hand enumeration gives', () => {
  for (const [name, description] of [['river', RIVER_SPOT], ['turn', TURN_SPOT]]) {
    for (const hero of [0, 1]) {
      const game = prepareSpot(description);
      const locks = randomLocks(game, (node) => node.player !== hero, mulberry32(11 + hero));
      const solver = solverOf(game, locks);
      const value = solver.bestResponse(hero);
      const slow = enumerated(game, locks);
      near(value, slow.best[hero], `${name}, hero ${hero}: the best response`);
      near(value, slow.value[hero], `${name}, hero ${hero}: the recorded strategy earns it`);
      near(solver.exploitability(), 0, `${name}, hero ${hero}: the constrained gap`);
      for (const node of game.tree.decisions) if (node.player === hero) assert.ok(solver.averageStrategy(node).every((x) => x === 0 || x === 1), 'one action for every hand');
      // The next locks on the same tree are answered as on a new one.
      const other = randomLocks(game, (node) => node.player !== hero, mulberry32(29));
      const fresh = prepareSpot(description);
      assert.equal(solverOf(game, other).bestResponse(hero), solverOf(fresh, randomLocks(fresh, (node) => node.player !== hero, mulberry32(29))).bestResponse(hero));
    }
    // Some decisions of both players locked, the others after a few iterations.
    const game = prepareSpot(description);
    const uniform = mulberry32(5);
    const locks = randomLocks(game, () => uniform() < 0.4, mulberry32(17));
    assert.ok([0, 1].every((p) => game.tree.decisions.some((node) => node.player === p && locks.has(node)) && game.tree.decisions.some((node) => node.player === p && !locks.has(node))));
    const solver = solverOf(game, locks);
    for (let it = 0; it < 7; it += 1) solver.iterate();
    const slow = enumerated(game, locks);
    near(solver.exploitability(), (slow.best[0] + slow.best[1]) / 2, `${name}: the gap of a partly locked game`);
    near(solver.gameValue(0), slow.value[0], `${name}: the value of a partly locked game`);
  }
});

test('locks are refused where the ranges block each other almost everywhere, and exact up to that limit', () => {
  // Three aces on the board: OOP's only AKs holds the last one, as every AKo of IP's does, and meets nothing but the
  // three KK without its king. With KK at weight w the blocking is (3 + 6w) / 3w = 1/w + 2; the limit is 100.
  const blocked = (w, stack) => prepareSpot(spec({ street: 'river', board: ['As', 'Ah', 'Ad', '2c', '3d'], pot: 2000, stack,
    ranges: [{ AKs: 1 }, { AKo: 1, KK: w }], tree: { bet: [1], raise: [], maxRaises: 0 } }));
  const locksOf = (game, hero, seed = 3) => randomLocks(game, (node) => node.player !== hero, mulberry32(seed));
  for (const hero of [0, 1]) {
    for (const w of [0.0001, 0.0102]) {
      const game = blocked(w, 2000);
      assert.equal(codeOf(() => solverOf(game, locksOf(game, hero))), 'SOLVER_SPEC_INVALID', `KK at ${w}`);
      assert.equal(codeOf(() => solverOf(game).iterate()), null, 'a solve without locks is not touched');
    }
    const game = blocked(0.0103, 2000);
    const locks = locksOf(game, hero);
    const value = solverOf(game, locks).bestResponse(hero);
    const slow = enumerated(game, locks).best[hero];
    assert.ok(Math.abs(value - slow) < 5e-11 * (2000 / 2 + 2000), `${value}, not ${slow}`);
  }
  // At the limit itself, which is taken: the quotient is 100 to the last bit, though 100 times the pair mass is one unit
  // short of the product.
  const edge = prepareSpot(spec({ street: 'river', board: ['As', 'Ah', 'Ad', '2c', '3d'], pot: 2000, stack: 2000,
    ranges: [{ AKs: 0.99 }, { AKo: 0.5586, KK: 0.0057 }], tree: { bet: [1], raise: [], maxRaises: 0 } }));
  const [first, second] = edge.hands.map(({ weight }) => weight.reduce((sum, w) => sum + w, 0));
  assert.ok(first * second / pairMass(edge.hands) === 100 && first * second > 100 * pairMass(edge.hands), 'the premise');
  for (const hero of [0, 1]) {
    const locks = locksOf(edge, hero);
    const value = solverOf(edge, locks).bestResponse(hero);
    const slow = enumerated(edge, locks).best[hero];
    assert.ok(Math.abs(value - slow) < 5e-11 * (2000 / 2 + 2000), `at the limit: ${value}, not ${slow}`);
  }
  // Two aces and two kings are left for ranges that hold little else.
  const crowded = prepareSpot(spec({ street: 'river', board: ['As', 'Ah', 'Ad', 'Ks', 'Kh'], pot: 5.5, stack: 97.5,
    ranges: [{ AKs: 1, AQs: 0.0001 }, { AKs: 1, AJs: 1, KK: 0.0001 }], tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2 } }));
  assert.equal(codeOf(() => solverOf(crowded, locksOf(crowded, 0))), 'SOLVER_SPEC_INVALID');
  // Weights no lab spot has: the pair mass is below what a product of two 1e-4 weights gives.
  const game = polarized(1);
  const faint = { ...game, hands: game.hands.map((side) => ({ ...side, weight: side.weight.map((w) => w * 1e-6) })) };
  assert.ok(pairMass(faint.hands) < 1e-9);
  assert.equal(codeOf(() => solverOf(faint, lockOf(game, [[game.ipChecked, () => 0]]))), 'SOLVER_SPEC_INVALID');
  // That floor itself is taken (two weights whose product is a tenth of it block each other little).
  const thin = [{ weight: [1e-5] }, { weight: [1e-5] }];
  assert.equal(codeOf(() => checkBlocking(thin, LOCK_LIMITS.pairs)), null);
});
