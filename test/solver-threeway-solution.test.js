// What a node of a three-player solve is reported to be (threeway-solution.js), against every deal counted one by one under
// the same strategies (issue 521).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HAND_CLASSES, cardStr } from '../shared/poker-eval.js';
import { NODE } from '../training/solver/kernel-base.js';
import { rangeHands } from '../training/solver/ranges.js';
import { SOLUTION_LIMITS } from '../training/solver/solution.js';
import { THREEWAY_VIEW, createThreewaySolution } from '../training/solver/threeway-solution.js';
import { createLocalThreeway } from '../training/solver/threeway-split.js';
import { makeThreeway, prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { THREEWAY_TREES } from '../training/solver/threeway-tree.js';
import { hasSidePot } from '../training/solver/threeway-utility.js';
import { even, decisionsOf, handsOf, ints, random, within, writeStrategy } from './helpers/solver-threeway-fixtures.mjs';
import { playOut } from './helpers/solver-threeway-reference.mjs';

const ICM = { kind: 'icm', stacks: [6.1, 6.1, 6.1, 14, 3], starts: [8.6, 8.8, 8.33, 14.5, 3], payouts: [5000, 3000, 2000], seats: [0, 1, 2] };
const near = (a, b, tolerance, what) => assert.ok(Math.abs(a - b) <= tolerance, `${what}: ${a} for ${b}`);
const sum = (list) => list.reduce((a, b) => a + b, 0);
// A share that is exactly the least counts, on whichever side of it the rounding of either count leaves it.
const counts = (share, least) => share >= least * (1 - 1e-8);

/** The path of every decision (action indexes and card texts), with the players' steps on it; `cards` limits the cards dealt. */
function pathsOf(spot, cards) {
  const { templates, root, deck } = spot.templateSet;
  const out = [];
  const visit = (t, node, where, path, dealt) => {
    const T = templates[t];
    if (T.kind[node] === NODE.DECISION) {
      out.push({ t, node, where, path, dealt });
      for (let a = 0; a < T.childCount[node]; a += 1) visit(t, T.kids[T.childStart[node] + a], where, [...path, a], dealt);
    } else if (T.kind[node] === NODE.EXIT) {
      const e = T.exitIndex[node];
      Array.from(deck).filter((card) => !dealt.includes(card)).forEach((card, k) => {
        if (!cards.includes(cardStr(card))) return;
        visit(T.exitTemplate[e], 0, where.slot === -1 ? { slot: e, deal: k, exit: -1, next: -1 } : { ...where, exit: e, next: k }, [...path, cardStr(card)], [...dealt, card]);
      });
    }
  };
  visit(root, 0, { slot: -1, deal: -1, exit: -1, next: -1 }, [], []);
  return out;
}

// The least share a hand must meet to have a value: in prize money twice the usual where a showdown of all three has a side pot, which is
// one that they come to with different amounts in.
const leastOf = ({ utility, templateSet }) => (utility !== null && templateSet.templates.some((T) => Array.from(T.kind)
  .some((kind, node) => kind === NODE.SHOWDOWN && T.aliveAt[node] === 7 && new Set(T.commitAt.subarray(3 * node, 3 * node + 3)).size > 1)) ? 2e-4 : 1e-4);

/** Everything numbers(path) says, by going through every deal of three hands. */
function counter(spot, solver) {
  const { templates } = spot.templateSet;
  const { hands } = spot;
  const cache = new Map();
  const strategyAt = ({ slot, deal, exit, next, node }) => {
    const key = `${slot} ${deal} ${exit} ${next} ${node}`;
    if (!cache.has(key)) cache.set(key, solver.strategies([{ slot, deal, exit, next, node }])[0]);
    return cache.get(key);
  };
  const played = playOut(spot, strategyAt);
  const cardsOf = (p, i) => [hands[p].c1[i], hands[p].c2[i]];
  return function count({ t, node, where, path, dealt }, passed) {
    const T = templates[t];
    const p = T.player[node];
    const n = hands[p].c1.length;
    const actions = T.childCount[node];
    // What each player's own play brings here.
    const reach = hands.map((h, x) => Array.from(h.weight, (w, i) => passed.reduce((so, step) => (step.player !== x ? so : so * strategyAt(step.address)[step.action * h.c1.length + i]), w)));
    const facing = new Array(n).fill(0);
    const joint = hands.map((h) => new Array(h.c1.length).fill(0));
    const values = Array.from({ length: actions }, () => new Array(n).fill(0));
    let allowed = 0;
    let deals = 0;
    for (let i = 0; i < hands[0].c1.length; i += 1) for (let j = 0; j < hands[1].c1.length; j += 1) for (let k = 0; k < hands[2].c1.length; k += 1) {
      const hand = [i, j, k];
      const held = hand.flatMap((x, seat) => cardsOf(seat, x));
      if (new Set([...held, ...dealt]).size !== 6 + dealt.length) continue;
      deals += 1;
      allowed += hands[0].weight[i] * hands[1].weight[j] * hands[2].weight[k];
      const others = [0, 1, 2].filter((x) => x !== p).reduce((product, x) => product * reach[x][hand[x]], 1);
      facing[hand[p]] += others;
      hand.forEach((x, seat) => { joint[seat][x] += others * reach[p][hand[p]]; });
      if (others > 0) for (let a = 0; a < actions; a += 1) values[a][hand[p]] += others * played(t, T.kids[T.childStart[node] + a], where, dealt, hand)[p];
    }
    const total = sum(joint[p]);
    const average = strategyAt({ ...where, node });
    const meta = T.meta[T.decisionIndex[node]];
    const offset = spot.utility === null ? spot.pot / 3 + meta.commit[p] : 0;
    return { p, n, actions, meta, deals, reach, facing, joint, total, allowed, average, overall: Array.from({ length: actions }, (_, a) => (total > 0 ? sum(joint[p].map((w, i) => w * average[a * n + i])) / total : 0)),
      opposing: [0, 1, 2].filter((x) => x !== p).reduce((product, x) => product * sum(reach[x].filter((_, i) => !cardsOf(x, i).some((card) => dealt.includes(card)))), 1),
      ev: values.map((row) => row.map((value, i) => value / facing[i] + offset)) };
  };
}
/** The decisions a path passes: { address, player, action }. */
function stepsOf(paths, { path }) {
  const byPath = new Map(paths.map((entry) => [JSON.stringify(entry.path), entry]));
  return path.flatMap((action, k) => { if (typeof action === 'string') return []; const at = byPath.get(JSON.stringify(path.slice(0, k))); return [{ address: { ...at.where, node: at.node }, action, at }]; });
}

/** Holds every number of a decision against the count. */
async function hold(spot, solver, wanted = () => true, { cards = [] } = {}) {
  const paths = pathsOf(spot, cards);
  const solution = createThreewaySolution({ spot, solver });
  const count = counter(spot, solver);
  const seen = { decisions: 0, values: 0, unsupported: 0, hidden: 0, unreached: 0, folded: 0 };
  for (const entry of paths.filter(({ path }) => wanted(path))) {
    const T = spot.templateSet.templates[entry.t];
    const passed = stepsOf(paths, entry).map((step) => ({ ...step, player: spot.templateSet.templates[step.at.t].player[step.at.node] }));
    const expected = count(entry, passed);
    const { p, n, actions } = expected;
    const got = await solution.numbers(entry.path);
    const what = `[${entry.path}]`;
    seen.decisions += 1;
    assert.equal(got.player, p);
    near(got.allowed, expected.allowed, 1e-9 * (expected.allowed + 1e-300), `${what} allowed`);
    near(got.total, expected.total, 1e-9 * (expected.total + 1e-300), `${what} total`);
    const share = expected.allowed > 0 ? expected.total / expected.allowed : 0;
    near(got.lineShare, share, 1e-9, `${what} lineShare`);
    assert.ok(got.lineShare >= 0 && got.lineShare <= 1, `${got.lineShare}`);
    assert.equal(got.reached, counts(share, SOLUTION_LIMITS.reachShare), `${what} reached ${share}`);
    if (!got.reached) seen.unreached += 1;
    for (let a = 0; a < actions; a += 1) near(got.overall[a], expected.overall[a], 1e-9, `${what} overall ${a}`);
    // Seen from every seat it is the same deals.
    for (const { player, folded, joint } of got.others) {
      assert.equal(folded, ((T.aliveAt[entry.node] >> player) & 1) === 0);
      if (folded) seen.folded += 1;
      if (!got.reached) continue;
      joint.forEach((mass, j) => near(mass / got.total, expected.joint[player][j] / expected.total, 1e-9, `${what} seat ${player} hand ${j}`));
      near(sum([...joint]), got.total, 1e-9 * got.total, `${what} seat ${player}`);
    }
    for (let i = 0; i < n; i += 1) {
      const holds = entry.dealt.includes(spot.hands[p].c1[i]) || entry.dealt.includes(spot.hands[p].c2[i]);
      assert.equal(got.held[i], expected.facing[i] > 0, `${what} hand ${i} held`);
      if (!holds) near(got.facing[i], expected.facing[i], 1e-9 * expected.opposing, `${what} mass ${i}`);
      near(got.weight[i], expected.joint[p][i], 1e-9 * expected.total + 1e-300, `${what} weight ${i}`);
      const valued = expected.facing[i] > 0 && counts(expected.facing[i], leastOf(spot) * expected.opposing);
      assert.equal(got.valued[i], valued, `${what} hand ${i} valued`);
      if (got.held[i] && !valued) seen.hidden += 1;
      for (let a = 0; a < actions; a += 1) {
        if (got.ev[a] === null) continue;
        if (!valued) { assert.ok(Number.isNaN(got.ev[a][i])); continue; }
        near(got.ev[a][i], expected.ev[a][i], within.read(spot), `${what} hand ${i} action ${a}`);
        if (spot.utility === null && expected.meta.actions[a].kind === 'fold') assert.equal(got.ev[a][i], 0);
        seen.values += 1;
      }
    }
    // An action has a value when it is taken, or when nobody else decides after it.
    expected.meta.actions.forEach(({ kind }, a) => {
      const child = T.kids[T.childStart[entry.node] + a];
      const others = paths.some((other) => other.path.length > entry.path.length && JSON.stringify(other.path.slice(0, entry.path.length + 1)) === JSON.stringify([...entry.path, a])
        && spot.templateSet.templates[other.t].player[other.node] !== p) || (T.kind[child] === NODE.EXIT && spot.templateSet.templates[T.exitTemplate[T.exitIndex[child]]].decisions > 0);
      const supported = got.reached && ((kind === 'fold' && spot.utility === null) || counts(expected.overall[a], SOLUTION_LIMITS.supportShare) || !others);
      assert.equal(got.supported[a], supported, `${what} action ${a} supported`);
      assert.equal(got.ev[a] === null, !supported);
      if (got.reached && !supported) seen.unsupported += 1;
    });
    // The node as it is shown is these numbers, rounded.
    const view = await solution.node(entry.path);
    assert.deepEqual([view.kind, view.player, view.pot, view.toCall, view.commit, view.base, view.reached], ['decision', p, expected.meta.pot, expected.meta.toCall, [...expected.meta.commit], expected.meta.base, got.reached]);
    assert.deepEqual(view.alive, [0, 1, 2].map((x) => ((T.aliveAt[entry.node] >> x) & 1) === 1));
    assert.equal(view.evZero, spot.utility === null ? 'fold' : 'start');
    assert.deepEqual(view.actions, expected.meta.actions.map(({ kind, to }, a) => ({ kind, to, supported: got.supported[a] })), what);
    near(view.lineShare, share, 5.1e-7, `${what} lineShare as shown`);
    if (!got.reached) { assert.deepEqual([view.overall, view.classes], [null, []]); continue; }
    assert.equal(view.overall.length, actions);
    view.overall.forEach((x, a) => near(x, expected.overall[a], 5.1e-5, `${what} overall ${a} as shown`));
    assert.deepEqual(view.opponents.map(({ player, folded }) => [player, folded]), [0, 1, 2].filter((x) => x !== p).map((x) => [x, !view.alive[x]]), what);
    for (const { player, classes } of view.opponents) {
      const shares = new Map();
      expected.joint[player].forEach((mass, j) => { if (mass > 0) shares.set(spot.hands[player].cls[j], (shares.get(spot.hands[player].cls[j]) ?? 0) + mass / expected.total); });
      assert.deepEqual(classes.map(({ cls }) => HAND_CLASSES.indexOf(cls)), [...shares.keys()].sort((a, b) => a - b), `${what} seat ${player}`);
      classes.forEach(({ cls, share: x }) => near(x, shares.get(HAND_CLASSES.indexOf(cls)), 1e-6, `${what} seat ${player} ${cls}`));
    }
    near(sum(view.classes.map(({ share: x }) => x)), 1, 1e-5, `${what} classes`);
    for (const row of view.classes) {
      const cls = HAND_CLASSES.indexOf(row.cls);
      const mine = [...got.weight].map((w, i) => (spot.hands[p].cls[i] === cls ? w : 0));
      near(row.share, sum(mine) / expected.total, 1e-6, `${what} ${row.cls}`);
      near(row.combos, sum(mine.map((w, i) => (w > 0 ? expected.reach[p][i] : 0))), 5.1e-4, `${what} ${row.cls} combos`);
      row.freq.forEach((x, a) => near(x, sum(mine.map((w, i) => w * expected.average[a * n + i])) / sum(mine), 5.1e-5, `${what} ${row.cls} freq`));
      const withValue = mine.map((w, i) => (got.valued[i] ? w : 0));
      row.ev.forEach((x, a) => { if (got.ev[a] === null || sum(withValue) === 0) assert.equal(x, null); else near(x, sum(withValue.map((w, i) => (w > 0 ? w * expected.ev[a][i] : 0))) / sum(withValue), 5.1e-4 + within.read(spot), `${what} ${row.cls} ev`); });
    }
  }
  return seen;
}

const LOW = ['8s', '3d', '4c', '7h', '2s'];
const HANDS = [handsOf(['AsAd', 'KhQh', '8h7d', '6c5c', 'JcTc'], [1, 0.8, 0.45, 1, 0.33]), handsOf(['KsKd', 'AhQh', '8d7s', '6c5d'], [1, 0.7, 1, 0.21]), handsOf(['QsQd', 'JhTh', '9h9d', 'AsKh'], [0.9, 1, 0.35, 1])];
HANDS.forEach((h, p) => { h.cls = Uint8Array.from(h.c1, (_, i) => [[0, 40, 80, 100, 70], [1, 41, 81, 101], [2, 71, 5, 60]][p][i]); });
const solveOf = (spot, iterations) => { const solve = createLocalThreeway({ spot }); for (let it = 0; it < iterations; it += 1) solve.solver.iterate(); return solve; };
const randomly = (spot, seed) => { const solve = createLocalThreeway({ spot }); const rnd = random(seed); for (const page of solve.pages().sums) for (let x = 0; x < page.length; x += 1) page[x] = 0.02 + rnd(); return solve; };

for (const [name, utility] of [['chips', null], ['prizes', ICM]]) {
  test(`every decision of a river says what counting the deals says: ${name}`, async () => {
    const spot = makeThreeway({ street: 'river', board: ints(LOW), pot: 7.93, stacks: even(6.1), hands: HANDS, sizes: THREEWAY_TREES.medium, utility });
    const seen = await hold(spot, solveOf(spot, 60).solver);
    assert.ok(seen.decisions > 20 && seen.values > 100 && seen.unsupported > 0 && seen.unreached > 0 && seen.folded > 0, JSON.stringify(seen));
    // Under strategies that go everywhere every decision is reached.
    const all = await hold(spot, randomly(spot, 5).solver);
    assert.ok(all.unsupported === 0 && all.values > seen.values, JSON.stringify(all));
  });
  test(`and of a turn, before and after a card: ${name}`, async () => {
    const spot = makeThreeway({ street: 'turn', board: ints(LOW.slice(0, 4)), pot: 7.93, stacks: even(6.1), hands: HANDS, sizes: THREEWAY_TREES.small, utility });
    // As and Qh: cards that players hold, and one that nobody does.
    for (const solve of [solveOf(spot, 12), randomly(spot, 9)]) {
      const seen = await hold(spot, solve.solver, (path) => path.length < 6 || path.length > 7, { cards: ['As', 'Qh', '2d'] });
      assert.ok(seen.decisions > 40 && seen.values > 150 && seen.folded > 10, JSON.stringify(seen));
    }
  });
}

for (const short of [0, 1, 2]) {
  test(`and where player ${short} has less than the two others, who play for a side pot`, async () => {
    const stacks = [0, 1, 2].map((p) => (p === short ? 2.3 : 6.1));
    for (const utility of [null, { ...ICM, stacks: [...stacks, ...ICM.stacks.slice(3)], starts: ICM.starts.map((x, seat) => (seat === short ? Math.round((x - 3.8) * 1e4) / 1e4 : x)) }]) {
      const spot = makeThreeway({ street: 'river', board: ints(LOW), pot: 7.93, stacks, hands: HANDS, sizes: THREEWAY_TREES.medium, utility });
      for (const solve of [solveOf(spot, 60), randomly(spot, 5)]) {
        const seen = await hold(spot, solve.solver);
        assert.ok(seen.decisions > 20 && seen.values > 80 && seen.folded > 0, JSON.stringify(seen));
      }
    }
    assert.deepEqual([THREEWAY_VIEW.facingShare, THREEWAY_VIEW.sideFacingShare], [1e-4, 2e-4]);
  });
}

test('and of a flop, after two cards in either order', async () => {
  // (Two hands a player: every deal of them is played out over every turn and river.)
  const two = HANDS.map((h) => ({ c1: h.c1.slice(0, 2), c2: h.c2.slice(0, 2), weight: h.weight.slice(0, 2), cls: h.cls.slice(0, 2) }));
  const spot = makeThreeway({ street: 'flop', board: ints(LOW.slice(0, 3)), pot: 7.93, stacks: even(6.1), hands: two, sizes: THREEWAY_TREES.small });
  // (The first card of a rank: taken for the one before it in the deck, the river would be of another rank.)
  const cards = ['7s', 'As'];
  const isDealt = (path) => path.filter((step) => typeof step === 'string').length === 2;
  const solve = randomly(spot, 3);
  // Mostly checked down until then, so that what follows is reached.
  for (const { t, node, where, path } of pathsOf(spot, cards).filter((entry) => !isDealt(entry.path))) {
    const T = spot.templateSet.templates[t];
    const n = spot.hands[T.player[node]].c1.length;
    writeStrategy(spot, solve.pages(), { ...where, node }, Float64Array.from({ length: n * T.childCount[node] }, (_, x) => (x < n ? 1 : 0.05)));
  }
  const seen = await hold(spot, solve.solver, isDealt, { cards });
  assert.ok(seen.decisions > 40 && seen.values > 150 && seen.folded > 10, JSON.stringify(seen));
});

// ------------------------------------------------------------ ranges that can hardly be dealt together
const ranged = ({ street = 'river', board, ranges, pot, stack, tree = 'small' }) => makeThreeway({ street, board: ints(board), pot, stacks: even(stack), hands: ranges.map((range) => rangeHands(range, ints(board))), sizes: THREEWAY_TREES[tree] });
test('hands that meet hardly anything count, and are valued only where the value has its digits', async () => {
  const PAIRED = ['Qc', 'Qd', '9h', '3s', 'As'];
  // 270 deals in all, and the aces of the first player are 0.62 % of them: with a rule per hand they would vanish.
  const few = ranged({ board: PAIRED, pot: 8, stack: 17.5, ranges: [{ AA: 1, 22: 0.0133 }, { AA: 1, KK: 0.001 }, { AA: 1, KK: 0.001 }] });
  const solve = solveOf(few, 1);
  await hold(few, solve.solver);
  const { classes } = await createThreewaySolution({ spot: few, solver: solve.solver }).node([]);
  assert.equal(classes.find(({ cls }) => cls === 'AA').share, 0.006226);
  // Here what they meet is 6.7e-9 of the others' reaches: no value, and still counted.
  const hidden = ranged({ board: PAIRED, pot: 8, stack: 17.5, ranges: [{ AA: 1, 22: 0.2 }, { AA: 1, KK: 0.0001 }, { AA: 1, KK: 0.0001 }] });
  const seen = await hold(hidden, solveOf(hidden, 5).solver);
  assert.ok(seen.hidden > 0, JSON.stringify(seen));
  // On either side of the least share, at a large pot (0.99e-4 and 1.03e-4 of the others' reaches): the value that is shown is
  // good.
  for (const [KK, shown] of [[0.01, false], [0.0102, true]]) {
    const large = ranged({ board: PAIRED, pot: 84.5, stack: 172, ranges: [{ AA: 1, 22: 0.2 }, { AA: 0.8, KK }, { AA: 0.8, KK }] });
    const { solver } = solveOf(large, 20);
    await hold(large, solver);
    const solution = createThreewaySolution({ spot: large, solver });
    const { valued, held } = await solution.numbers([]);
    const aces = Array.from(large.hands[0].cls, (cls, i) => i).filter((i) => HAND_CLASSES[large.hands[0].cls[i]] === 'AA');
    assert.ok(aces.length === 3 && aces.every((i) => held[i] && valued[i] === shown), `${KK}`);
    // Asked for by itself, such a hand says that it has no value, and nothing else; its class is there either way.
    const { actions, hand, detail, classes: rows } = await solution.node([], { side: 0, hand: ['Ah', 'Ad'], detail: 'AA' });
    const values = (ev) => ev.map((value) => (value === null ? null : Number.isFinite(value)));
    const expected = actions.map(({ supported }) => (shown && supported ? true : null));
    assert.ok(actions.some(({ supported }) => supported));
    for (const row of [hand, ...detail]) {
      assert.deepEqual(Object.keys(row), shown ? ['cards', 'reached', 'reach', 'freq', 'ev'] : ['cards', 'reached'], `${KK}`);
      assert.equal(row.reached, shown, `${KK}`);
      if (shown) assert.deepEqual(values(row.ev), expected, `${KK}`);
    }
    assert.equal(detail.length, 3);
    const row = rows.find(({ cls }) => cls === 'AA');
    assert.ok(row.share > 0, `${KK}`);
    assert.deepEqual(values(row.ev), expected, `${KK}`);
  }
  // One hand of a class meets 0.9e-4 of the others' reaches and has no value, the other 2.4e-4: the class is worth what that is.
  const suited = [handsOf(['QsJs', 'QhJh', 'AhAd'], [1, 1, 0.5]), handsOf(['QsQh', '8d8h', 'QsTs'], [1, 0.9e-4, 1.5e-4]), handsOf(['KdKh', '7d7c'], [1, 0.4])];
  suited.forEach((h, p) => { h.cls = Uint8Array.from(h.c1, (_, i) => [[40, 40, 0], [2, 5, 41], [1, 6]][p][i]); });
  const mixed = makeThreeway({ street: 'river', board: ints(['Ks', '9d', '4c', '7h', '2s']), pot: 8, stacks: even(17.5), hands: suited, sizes: THREEWAY_TREES.small });
  const either = randomly(mixed, 4).solver;
  assert.ok((await hold(mixed, either)).hidden > 0);
  const { valued: which } = await createThreewaySolution({ spot: mixed, solver: either }).numbers([]);
  assert.deepEqual(Array.from(mixed.hands[0].cls, (cls, i) => [cls, which[i]]), [[40, false], [40, true], [0, true]]);
  // Everyone has aces, kings or both: with the first player checking the twos alone the line is played as often as can be.
  const whole = ranged({ board: ['Ks', '9d', '4c', '7h', '3s'], pot: 8, stack: 17.5, ranges: [{ AA: 1, 22: 0.01 }, { AA: 1 }, { KK: 1 }] });
  const first = createLocalThreeway({ spot: whole });
  const { address, actions } = [...decisionsOf(whole).values()][0];
  const n = whole.hands[0].c1.length;
  writeStrategy(whole, first.pages(), address, Float64Array.from({ length: n * actions.length }, (_, x) => ((x < n) === (cardStr(whole.hands[0].c1[x % n])[0] === '2') ? 1 : 0)));
  await hold(whole, first.solver);
});

// Every order of the four suits, as a function of a card's text.
const SUITS = ['s', 'h', 'd', 'c'];
const ORDERS = SUITS.flatMap((a) => SUITS.flatMap((b) => SUITS.flatMap((c) => SUITS.map((d) => [a, b, c, d])))).filter((order) => new Set(order).size === 4).map((order) => (card) => card[0] + order[SUITS.indexOf(card[1])]);
test('a share that is exactly the least counts, under every name of the suits, and one a millionth of itself below it does not', async () => {
  assert.equal(ORDERS.length, 24);
  // How the first player plays every hand, as sums of the strategy.
  const played = (spot, sums) => {
    const solve = createLocalThreeway({ spot });
    for (const page of solve.pages().sums) page.fill(1);
    const [{ address, actions }] = decisionsOf(spot).values();
    assert.equal(actions.length, sums.length);
    const n = spot.hands[0].c1.length;
    writeStrategy(spot, solve.pages(), address, Float64Array.from({ length: n * actions.length }, (_, x) => sums[Math.floor(x / n)]));
    return createThreewaySolution({ spot, solver: solve.solver });
  };
  const LOW_BOARD = ['2c', '3d', '4h', '7d', '8c'];
  const PAIRED = ['Ac', 'Ad', '9h', '3s', '8c'];
  let below = 0;
  for (const named of ORDERS) {
    const river = (board, ranges) => ranged({ board: board.map(named), pot: 7.5, stack: 2.5, ranges });
    // An all-in that the whole range takes once in 200 times has a value.
    const even = river(LOW_BOARD, [{ AA: 1 }, { QQ: 1 }, { JJ: 1 }]);
    const rare = await played(even, [199, 1]).node([]);
    assert.deepEqual([rare.overall[1], rare.actions[1].supported, typeof rare.classes[0].ev[1]], [0.005, true, 'number']);
    const rarer = await played(even, [199 * (1 + 1e-6), 1]).node([]);
    assert.deepEqual([rarer.overall[1], rarer.actions[1].supported, rarer.classes[0].ev[1]], [0.005, false, null]);
    // A check that is played once in a thousand times leads to a decision that is shown.
    const line = river(LOW_BOARD, [{ AA: 1, QQ: 0.2 }, { KK: 0.7 }, { JTs: 0.2 }]);
    const seldom = await played(line, [1, 999]).node([0]);
    assert.deepEqual([seldom.lineShare, seldom.reached, seldom.classes.map(({ cls }) => cls)], [0.001, true, ['KK']]);
    const less = await played(line, [1, 999 * (1 + 1e-6)]).node([0]);
    assert.deepEqual([less.lineShare, less.reached, less.classes], [0.001, false, []]);
    // Aces that meet queens and tens alone, 0.018 of 1.8 on both sides: a ten-thousandth. They have a value. (No other pair of
    // these players' hands can be dealt with them.)
    for (const [QQ, shown] of [[0.003, true], [0.003 * (1 - 1e-6), false]]) {
      const few = river(PAIRED, [{ AA: 1, KK: 1 }, { AJs: 0.891, QQ }, { AJs: 0.891, TT: 0.003 }]);
      const numbers = await played(few, [1, 1]).numbers([]);
      const aces = Array.from(few.hands[0].c1, (_, i) => i).filter((i) => HAND_CLASSES[few.hands[0].cls[i]] === 'AA');
      assert.equal(aces.length, 1);
      near(numbers.facing[aces[0]] / (sum([...numbers.reach[1]]) * sum([...numbers.reach[2]])), 1e-4, 2e-10, 'the share');
      assert.deepEqual([numbers.held[aces[0]], numbers.valued[aces[0]]], [true, shown]);
      if (!shown) below += 1;
    }
  }
  assert.equal(below, 24);
});

test('a hand that meets exactly the least has a value, on whichever side of it the sums come out', async () => {
  // Aces that meet queens and tens alone again, among n suited and m offsuit hands with one of their aces. In ten-thousandths:
  // 6 a of n w + 6 a on one side and 6 b of m v + 6 b on the other are a ten-thousandth together, in whole numbers.
  const sides = new Set();
  for (const [a, b, w, v] of [[1, 1, 2, 5999], [1, 1, 3, 4999], [1, 1, 27, 999], [1, 1, 247, 119], [1, 1, 7, 2999], [1, 1, 147, 199], [1, 1, 3747, 7], [1, 2, 7, 5998], [1, 1, 1, 7499], [1, 1, 45, 624]]) {
    const [n, m] = [2, 6];
    assert.equal(36 * a * b * 1e4, (n * w + 6 * a) * (m * v + 6 * b));
    const spot = ranged({ board: ['Ac', 'Ad', '9h', '3s', '8c'], pot: 7.5, stack: 2.5, ranges: [{ AA: 1 }, { AJs: w / 1e4, QQ: a / 1e4 }, { AKo: v / 1e4, TT: b / 1e4 }] });
    assert.deepEqual(spot.hands.map(({ c1 }) => c1.length), [1, n + 6, m + 6]);
    const { facing, reach, valued } = await createThreewaySolution({ spot, solver: createLocalThreeway({ spot }).solver }).numbers([]);
    assert.deepEqual(valued, [true], `${[a, b, w, v]}`);
    sides.add(Math.sign(facing[0] - THREEWAY_VIEW.facingShare * (sum([...reach[1]]) * sum([...reach[2]]))));
  }
  assert.ok(sides.has(-1) && sides.has(0), 'some come out below, and some on it');
});

// Two aces and two kings are on the board, one player has the other aces and one the other kings: of the hands of the first player
// those with an ace, weight 1, cannot be dealt, and what is left is 720 hands of a ten-thousandth each.
const BLOCKING = ['Ac', 'Ad', 'Ks', 'Kc', '2d'];
const withAce = (ranks) => Object.fromEntries([...ranks].flatMap((rank) => [[`A${rank}s`, 1], [`A${rank}o`, 1]]));
const light = (weight) => { const ranks = [...'QJT9876543']; return Object.fromEntries(ranks.flatMap((high, k) => ranks.slice(k + 1).flatMap((low) => [[`${high}${low}s`, weight], [`${high}${low}o`, weight]]))); };
/** A solve of `spot` with strategies written in: `sums` has for a decision (its key in decisionsOf) the sums of a hand by its class. */
function written(spot, sums) {
  const solve = createLocalThreeway({ spot });
  const decisions = decisionsOf(spot);
  for (const [key, of] of Object.entries(sums)) {
    const { address, player, actions } = decisions.get(key);
    const n = spot.hands[player].c1.length;
    const rows = Array.from(spot.hands[player].cls, (cls) => of(HAND_CLASSES[cls]));
    assert.ok(rows.every((row) => row.length === actions.length));
    writeStrategy(spot, solve.pages(), address, Float64Array.from({ length: n * actions.length }, (_, x) => rows[x % n][Math.floor(x / n)]));
  }
  return createThreewaySolution({ spot, solver: solve.solver });
}

test('a share that is exactly the least counts where nearly all of a range is blocked: what is left is summed by itself', async () => {
  // The sums over the whole range are a thousand times what can be dealt. Taken from them, these shares came out 6e-8 and 4e-8 of
  // themselves too small, and the line and the action were not shown.
  const river = (ranges) => ranged({ board: BLOCKING, pot: 7.5, stack: 2.5, ranges });
  const heavy = (cls) => cls[0] === 'A';
  const lines = river([{ ...withAce('QJT98765'), ...light(1e-4) }, { AA: 1 }, { KK: 1 }]);
  assert.deepEqual(lines.hands.map(({ c1 }) => c1.length), [64 + 720, 1, 1]);
  for (const [other, shown] of [[999, true], [999 * (1 + 1e-6), false]]) {
    const { lineShare, reached } = await written(lines, { '': (cls) => (heavy(cls) ? [1, 0] : [1, other]) }).numbers([0]);
    near(lineShare, 0.001, 1.1e-9, 'the line');
    assert.equal(reached, shown, `${other}: ${lineShare}`);
  }
  // The aces that answer meet a millionth of the others' reaches: the node is there with its frequencies, and nothing in it has a value.
  const { overall: both, classes } = await written(lines, { '': (cls) => (heavy(cls) ? [1, 0] : [1, 999]) }).node([0]);
  assert.deepEqual([both, classes.map(({ cls, share, ev }) => [cls, share, ev])], [[0.5, 0.5], [['AA', 1, [null, null]]]]);
  // 2.09e-8 of itself below the least, twice what is allowed for rounding: taken from the sums it came out above it, and was shown.
  const nine = river([{ ...Object.fromEntries(Object.keys(withAce('QJT98765')).map((cls) => [cls, 0.9])), ...light(1e-4) }, { AA: 1 }, { KK: 1 }]);
  const below = await written(nine, { '': (cls) => (heavy(cls) ? [1, 0] : [1.0000008344650269, 999.0008544921875]) }).numbers([0]);
  near(below.lineShare, 0.0009999999791383922, 1.2e-12, 'the line below');
  assert.equal(below.reached, false);
  const actions = river([{ ...withAce('QJT987654'), ...light(1e-4) }, { AA: 1, 22: 1e-4 }, { KK: 1 }]);
  for (const [other, shown] of [[1986997, true], [1986999, false]]) {
    const { overall, reached, supported, ev } = await written(actions, { '': (cls) => (heavy(cls) ? [1, 0] : [3000, other]), ' 0:check': (cls) => (cls === 'AA' ? [0, 1] : [1, 0]) }).numbers([0]);
    near(overall[1], 0.005, 5.1e-9, 'the all-in');
    assert.deepEqual([reached, supported, ev[1] !== null], [true, [true, shown], shown], `${other}: ${overall[1]}`);
  }
});

test('and so does what a hand can meet, where nearly all of a range is blocked', async () => {
  // The kings take away every hand of weight 1: 720 light ones are left, played once in 4,999 times 1,000. With kings half of what
  // the first player has, the aces meet a ten-thousandth.
  const spot = ranged({ board: BLOCKING, pot: 7.5, stack: 2.5, ranges: [{ KK: 1, AJs: 0.5 }, { ...Object.fromEntries([...'QJT987654'].flatMap((rank) => [[`K${rank}s`, 1], [`K${rank}o`, 1]])), ...light(1e-4) }, { AA: 1, 22: 1 }] });
  for (const [other, shown] of [[3999, true], [3999 * (1 + 2e-6), false]]) {
    const { facing, reach, held, valued } = await written(spot, { '': () => [1, 0], ' 0:check': (cls) => (cls[0] === 'K' ? [1, 0] : [1000, other]) }).numbers([0, 0]);
    const aces = [...spot.hands[2].cls].findIndex((cls) => HAND_CLASSES[cls] === 'AA');
    near(facing[aces] / (sum([...reach[0]]) * sum([...reach[1]])), 1e-4, 2.1e-10, 'the share');
    assert.deepEqual([held[aces], valued[aces]], [true, shown], `${other}`);
  }
});

test('in prize money twice the share is asked where a showdown has a side pot, and not wherever the stacks differ', async () => {
  // A share of 1.52e-4. In `small` no line comes to a showdown of all three with more in from two of them than from the third.
  const asked = { schemaVersion: 2, sidePot: 'exact', kind: 'threeway', street: 'river', board: ['Ac', 'Ad', '9h', '3s', '8c'], pot: 4, stacks: [21, 20, 21], ranges: [{ AA: 1, KK: 1 }, { AJs: 0.8889, QQ: 0.0037 }, { AJs: 0.8889, TT: 0.0037 }],
    line: null, observed: null, utility: { kind: 'icm', stacks: [21, 20, 21], starts: [22, 22, 22], payouts: [5000, 3000, 2000], seats: [0, 1, 2] } };
  for (const [tree, sided, shown] of [['small', false, true], ['medium', true, false]]) {
    const spot = prepareThreewaySpot({ ...asked, tree });
    const { solver } = createLocalThreeway({ spot });
    solver.iterate();
    const { facing, reach, held, valued } = await createThreewaySolution({ spot, solver }).numbers([]);
    const aces = [...spot.hands[0].cls].findIndex((cls) => HAND_CLASSES[cls] === 'AA');
    near(facing[aces] / (sum([...reach[1]]) * sum([...reach[2]])), 1.521111e-4, 1e-9, 'the share');
    assert.deepEqual([hasSidePot(spot), leastOf(spot), held[aces], valued[aces]], [sided, sided ? 2e-4 : 1e-4, true, shown], tree);
  }
});

test('in the largest spot there is a value is shown only where it has its digits', async () => {
  // The aces win every deal they are in: the whole pot and both calls. What they meet is 720 hands of a ten-thousandth, of which
  // `check` in `check + other` are played this way, among 72 hands of weight 1 that they block, played so `heavy` times in 1,000. At a
  // ten-millionth of the others' reaches the value was 0.0018 big blinds off. A thousandth is where a mass stops being summed again.
  const [pot, stack] = [2000, 2000];
  const spot = ranged({ board: BLOCKING, pot, stack, ranges: [{ ...withAce('QJT987654'), ...light(1e-4) }, { AA: 1, 22: 1 }, { KK: 1 }] });
  const decisions = decisionsOf(spot);
  const allIn = decisions.get(' 0:check').actions.at(-1).to;
  assert.equal(allIn, stack);
  for (const [check, other, heavy, share, shown] of [[1000, 9998999, 1000, 1e-7, false], [999, 8999, 1000, 999 / 9998999, false], [1000, 8999, 1000, 1e-4, true],
    [1, 0, 1000, 1 / 1001, true], [1, 0, 999, 1e-3, true], [1, 0, 998, 1 / 999, true], [1, 0, 499, 2e-3, true]]) {
    const lastOf = (actions, first = 0, last = 1) => actions.map((_, a) => (a === 0 ? first : a === actions.length - 1 ? last : 0));
    const sums = Object.fromEntries([...decisions].map(([key, { actions }]) => [key, (cls) => (key !== '' ? lastOf(actions) : cls[0] === 'A' ? lastOf(actions, heavy, 1000 - heavy) : lastOf(actions, check, other))]));
    const { facing, reach, held, valued, ev } = await written(spot, sums).numbers([0]);
    const aces = [...spot.hands[1].cls].findIndex((cls) => HAND_CLASSES[cls] === 'AA');
    near(facing[aces] / (sum([...reach[0]]) * sum([...reach[2]])), share, 1e-7 * share, 'the share');
    assert.deepEqual([held[aces], valued[aces]], [true, shown], `${check} ${other}`);
    if (shown) near(ev.at(-1)[aces], pot + 2 * stack, 5e-4, 'the pot and both calls');
    else assert.ok(ev.every((values) => values === null || Number.isNaN(values[aces])));
  }
});

test('an answer that a solve comes to on the least share is given', async () => {
  // Every aces call and every twos fold: 0.0025 of 0.5. The aces win from jacks and tens whatever comes.
  const spot = ranged({ board: ['Ks', '9d', '4c', '7h', '3s'], pot: 8, stack: 5.9, ranges: [{ JJ: 1 }, { AA: 0.0025, 22: 0.4975 }, { TT: 1 }] });
  const { solver } = solveOf(spot, 20);
  const { overall, actions, classes, toCall } = await createThreewaySolution({ spot, solver }).node([1]);
  assert.deepEqual([toCall, overall, actions.map(({ kind, supported }) => [kind, supported])], [5.9, [0.995, 0.005], [['fold', true], ['call', true]]]);
  const aces = classes.find(({ cls }) => cls === 'AA');
  assert.deepEqual([aces.freq, aces.ev], [[0, 1], [0, 13.901]]);
  assert.ok((await hold(spot, solver)).values > 20);
});

test('a board that takes a range away says that it is not reached', async () => {
  // On the turn the second player has aces only; the river brings the third ace of the four, then nothing can be dealt.
  const spot = ranged({ street: 'turn', board: ['Ac', 'Qd', '9h', '3s'], pot: 8, stack: 5, ranges: [{ KK: 1, 22: 1 }, { AA: 1 }, { AKs: 1, JJ: 0.5 }] });
  const { solver } = solveOf(spot, 4);
  const seen = await hold(spot, solver, () => true, { cards: ['As', 'Kh', '2c'] });
  assert.ok(seen.decisions > 10, JSON.stringify(seen));
  const gone = ranged({ street: 'turn', board: ['Ac', 'Ad', '9h', '3s'], pot: 8, stack: 5, ranges: [{ KK: 1 }, { AA: 1 }, { JJ: 0.5 }] });
  const solution = createThreewaySolution({ spot: gone, solver: solveOf(gone, 1).solver });
  const node = await solution.node([0, 0, 0, 'As']);
  assert.deepEqual([node.reached, node.lineShare, node.overall, node.classes, node.opponents.map(({ classes }) => classes)], [false, 0, null, [], [[], []]]);
});

test('a hand is asked for by its two cards', async () => {
  const spot = ranged({ street: 'turn', board: ['Ac', 'Qd', '9h', '3s'], pot: 8, stack: 5, ranges: [{ KK: 1, 22: 1 }, { AA: 1, 99: 1 }, { AKs: 1, JJ: 0.5 }] });
  const { solver } = solveOf(spot, 8);
  const solution = createThreewaySolution({ spot, solver });
  const root = await solution.node([], { side: 0, hand: ['Ks', 'Kh'], detail: '22' });
  const numbers = await solution.numbers([]);
  const kings = ints(['Ks', 'Kh']);
  const at = Array.from(spot.hands[0].c1, (c1, i) => [c1, spot.hands[0].c2[i]]).findIndex((cards) => kings.every((card) => cards.includes(card)));
  assert.deepEqual([root.hand.reached, root.hand.reach], [true, 1]);
  root.hand.ev.forEach((value, a) => near(value, numbers.ev[a][at], 5.1e-4, 'the hand has its own value'));
  assert.equal(root.detail.length, 6);
  // Every hand of the class, asked for alone or with the others, has the strategy of its own two cards.
  const [{ address }] = decisionsOf(spot).values();
  const [strategy] = solver.strategies([address]);
  const twos = Array.from(spot.hands[0].c1, (_, i) => i).filter((i) => HAND_CLASSES[spot.hands[0].cls[i]] === '22');
  const texts = (i) => [spot.hands[0].c1[i], spot.hands[0].c2[i]].map((card) => cardStr(card)).sort().join();
  const mixes = new Set();
  for (const i of [at, ...twos]) {
    const cards = [spot.hands[0].c1[i], spot.hands[0].c2[i]].map((card) => cardStr(card));
    const { hand } = await solution.node([], { side: 0, hand: cards });
    const row = i === at ? hand : root.detail.find((other) => [...other.cards].sort().join() === texts(i));
    for (const shown of [hand, row]) shown.freq.forEach((x, a) => near(x, strategy[a * spot.hands[0].c1.length + i], 5.1e-5, `${cards} ${a}`));
    mixes.add(hand.freq.join());
  }
  assert.ok(mixes.size > 1, 'the hands are not all played alike');
  // Dealt away, outside the range, and no hand at all.
  const path = [0, 0, 0, 'Ks'];
  assert.deepEqual((await solution.node(path, { side: 0, hand: ['Ks', 'Kh'] })).hand, { cards: ['Kh', 'Ks'], reached: false });
  assert.deepEqual((await solution.node(path, { side: 0, hand: ['7s', '7h'] })).hand, { cards: ['7s', '7h'], outside: true, reached: false });
  for (const [bad, options] of [[[], { side: 1, hand: ['Ks', 'Kh'] }], [[], { side: 0, hand: ['Ks', 'Ks'] }], [[], { side: 0, hand: ['Ks'] }], [[], { side: 0, hand: 'KsKh' }], [[], { detail: 'ZZ' }],
    [[9], {}], [[-1], {}], [['Ks'], {}], [[0, 0, 0, 'Ac'], {}], [[0, 0, 0, 0], {}], [[0, 0, 0, 'Ks', 0, 0, 0, 0], {}], [Array(25).fill(0), {}], ['', {}], [[0.5], {}]]) {
    await assert.rejects(solution.node(bad, options), { code: 'SOLVER_PATH_INVALID' }, JSON.stringify([bad, options]));
  }
  // The other kinds of node.
  assert.deepEqual(await solution.node([0, 0, 0, '2d', 0, 0, 0]), { board: ['Ac', 'Qd', '9h', '3s', '2d'], kind: 'showdown' });
  const card = await solution.node([0, 0, 0]);
  assert.deepEqual([card.kind, card.street, card.cards.length, card.board.length], ['chance', 'river', 48, 4]);
  await assert.rejects(solution.numbers([0, 0, 0]), { code: 'SOLVER_PATH_INVALID' });
});

test('a number is shown with the digits it says, no more and no fewer', async () => {
  const spot = makeThreeway({ street: 'river', board: ints(LOW), pot: 7.93, stacks: even(6.1), hands: HANDS, sizes: THREEWAY_TREES.medium });
  const solution = createThreewaySolution({ spot, solver: randomly(spot, 5).solver });
  const digits = { lineShare: 6, overall: 4, combos: 3, share: 6, freq: 4, ev: 3, 'their share': 6, 'reach of a hand': 4, 'freq of a hand': 4, 'ev of a hand': 3 };
  const shown = Object.fromEntries(Object.keys(digits).map((field) => [field, []]));
  // The first player again, after a check, a bet and a fold: every number is one of many digits there.
  for (const path of [[], [0], [0, 1, 0]]) {
    const { player, reach, reached, average, ev } = await solution.numbers(path);
    assert.ok(reached);
    const { c1, c2 } = spot.hands[player];
    for (let i = 0; i < c1.length; i += 1) {
      const { hand, lineShare, overall, classes, opponents } = await solution.node(path, { side: player, hand: [cardStr(c1[i]), cardStr(c2[i])] });
      near(hand.reach, reach[player][i], 5.1e-5, 'reach');
      hand.freq.forEach((x, a) => near(x, average[a * c1.length + i], 5.1e-5, 'freq'));
      hand.ev.forEach((x, a) => near(x, ev[a][i], 5.1e-4, 'ev'));
      const row = { lineShare: [lineShare], overall, combos: classes.map((one) => one.combos), share: classes.map((one) => one.share), freq: classes.flatMap((one) => one.freq), ev: classes.flatMap((one) => one.ev),
        'their share': opponents.flatMap((one) => one.classes.map((cls) => cls.share)), 'reach of a hand': [hand.reach], 'freq of a hand': hand.freq, 'ev of a hand': hand.ev };
      for (const [field, list] of Object.entries(row)) shown[field].push(...list);
    }
  }
  const cut = (x, places) => Math.round(x * 10 ** places) / 10 ** places;
  for (const [field, places] of Object.entries(digits)) {
    assert.ok(shown[field].length > 0 && shown[field].every((x) => x === cut(x, places)), `${field}: ${shown[field]}`);
    assert.ok(shown[field].some((x) => x !== cut(x, places - 1)), `${field}: ${shown[field]}`);
  }
});

test('an answer is of one state of the solve', async () => {
  const spot = ranged({ board: LOW, pot: 8, stack: 5, ranges: [{ KK: 1, 22: 1 }, { AA: 1, 99: 1 }, { AKs: 1, JJ: 0.5 }] });
  const { solver } = solveOf(spot, 3);
  for (const during of ['strategies', 'valuesBelow']) {
    const moving = Object.create(solver, { [during]: { value: async (...args) => { const answer = await solver[during](...args); solver.iterate(); return answer; } } });
    await assert.rejects(createThreewaySolution({ spot, solver: moving }).node([]), { code: 'SOLVER_INTERNAL' }, during);
    // Nor of a solve that broke.
    for (const read of ['node', 'numbers']) {
      const { solver: other } = solveOf(spot, 3);
      const breaking = Object.create(other, { [during]: { value: async (...args) => { const answer = await other[during](...args); other.breakWith(Object.assign(new Error('gone'), { code: 'SOLVER_WORKER_FAILED' })); return answer; } } });
      await assert.rejects(createThreewaySolution({ spot, solver: breaking })[read]([]), { code: 'SOLVER_WORKER_FAILED' }, `${read} ${during}`);
    }
  }
});

test('a value that no hand can have breaks the solve, though it is within what all the pairs of hands allow', async () => {
  // Two aces of the third player's four meet six pairs of kings of a fiftieth each: 0.0024 of 9.7 pairs.
  const spot = ranged({ board: ['Qc', 'Qd', '9h', '3s', 'As'], pot: 8, stack: 6.1, ranges: [{ AA: 1, 22: 0.2 }, { AA: 1, KK: 0.02 }, { AA: 1, KK: 0.02 }] });
  const { solver } = solveOf(spot, 20);
  const aces = [...spot.hands[0].c1].findIndex((card, i) => cardStr(card) === 'Ah' && cardStr(spot.hands[0].c2[i]) === 'Ad');
  const honest = await createThreewaySolution({ spot, solver }).numbers([]);
  assert.ok(aces >= 0 && honest.valued[aces] && honest.facing[aces] < 0.01);
  // All the money there is, 8 and three stacks, may be passed by a millionth of it.
  const most = (by) => Object.create(solver, { valuesBelow: { value: (...query) => { const below = solver.valuesBelow(...query); below.at(-1)[aces] = honest.facing[aces] * 26.3 * (1 + by * 1e-6); return below; } } });
  near((await createThreewaySolution({ spot, solver: most(0.9) }).numbers([])).ev.at(-1)[aces], 26.3 + 8 / 3, 1e-4, 'all the money');
  await assert.rejects(createThreewaySolution({ spot, solver: most(1.1) }).numbers([]), { code: 'SOLVER_INTERNAL' });
  const other = solveOf(spot, 20).solver;
  const lie = Object.create(other, { valuesBelow: { value: (...query) => { const below = other.valuesBelow(...query); assert.ok(sum([...query[2][0]]) * sum([...query[2][1]]) > 1); below.at(-1)[aces] = 1; return below; } } });
  await assert.rejects(createThreewaySolution({ spot, solver: lie }).node([]), { code: 'SOLVER_INTERNAL' });
  assert.throws(() => other.iterate(), { code: 'SOLVER_INTERNAL' });
});

test('on the bubble of a tournament a hand that meets little more than the least is read right', async () => {
  // Two aces that meet little more than the least share of the others' reaches, with hundreds of big blinds' worth to win: the
  // rounding goes with all the chips there are. (At a thousandth of that share they were read 1.2e-6 and 2.0e-6 big blinds off.)
  const board = ['Qc', 'Qd', '9h', '3s', 'As'];
  const bubble = (behind, others, payouts, ranges) => makeThreeway({ street: 'river', board: ints(board), pot: 7.5, stacks: even(behind), sizes: THREEWAY_TREES.small, hands: ranges.map((range) => rangeHands(range, ints(board))),
    utility: { kind: 'icm', seats: [0, 1, 2], stacks: [behind, behind, behind, ...others], starts: [behind + 2.5, behind + 2.5, behind + 2.5, ...others], payouts } });
  const few = { AA: 0.489, KK: 0.0065 };
  const less = { AA: 0.9947, KK: 0.0031 };
  for (const [spot, iterations, path, player] of [
    [bubble(2.5, [1998.9867, ...Array(5).fill(1999)], [1432, ...Array(6).fill(1428)], [{ AA: 1, 22: 0.2 }, few, few]), 20, [], 0],
    [bubble(1, Array(6).fill(1990.5296), [...Array(6).fill(1429), 1426], [less, less, { AA: 1, 22: 0.2 }]), 2, [0, 0], 2],
  ]) {
    const { solver } = solveOf(spot, iterations);
    const numbers = await createThreewaySolution({ spot, solver }).numbers(path);
    assert.equal(numbers.player, player);
    const aces = [...spot.hands[player].c1].findIndex((card, i) => cardStr(card) === 'Ah' && cardStr(spot.hands[player].c2[i]) === 'Ad');
    const share = numbers.facing[aces] / [0, 1, 2].filter((x) => x !== player).reduce((product, x) => product * sum([...numbers.reach[x]]), 1);
    assert.ok(numbers.valued[aces] && share < 1.2e-4 && numbers.ev[0][aces] > 500, `${share} ${numbers.ev[0][aces]}`);
    assert.ok((await hold(spot, solver)).values > 20);
  }
});

test('a hand that hardly meets anyone is read within the rounding where nearly all the others hold is blocked', async () => {
  // Of 24 classes of aces none can be dealt with the aces of the first player: kings against kings are left, 1.006e-4 of the
  // pairs. They always win, so what an all-in is worth is worked out from how often it is called.
  const others = { ...Object.fromEntries([...'KQJT98765432'].flatMap((rank) => [[`A${rank}s`, 0.9], [`A${rank}o`, 0.9]])), KK: 0.34 };
  const spot = ranged({ board: ['Ac', 'Ad', '9h', '3s', '8c'], pot: 180, stack: 5, ranges: [{ AA: 1, 22: 1 }, others, others] });
  const { solver } = solveOf(spot, 20);
  const { valued, facing, reach, ev, supported } = await createThreewaySolution({ spot, solver }).numbers([]);
  const aces = [...spot.hands[0].c1].findIndex((card, i) => [card, spot.hands[0].c2[i]].every((one) => cardStr(one)[0] === 'A'));
  const share = facing[aces] / (sum([...reach[1]]) * sum([...reach[2]]));
  assert.ok(valued[aces] && supported[1] && share > 1e-4 && share < 1.01e-4 && ev[1][aces] > 184, `${share} ${ev[1][aces]}`);
  assert.ok((await hold(spot, solver, (path) => path.length === 0)).values > 10);
});

test('in a large pot a hand that meets little more than the least is read right', async () => {
  // Two aces of the third player's just above the least share: a check behind wins the whole pot from kings.
  const pot = 800;
  const stack = 1600;
  const spotOf = (KK) => ranged({ board: ['Qc', 'Qd', '9h', '3s', 'As'], pot, stack, ranges: [{ AA: 0.9947, KK }, { AA: 0.9947, KK }, { AA: 1, 22: 0.2 }] });
  const spot = spotOf(0.0085);
  const solution = createThreewaySolution({ spot, solver: solveOf(spot, 20).solver });
  const { valued, facing, reach, ev } = await solution.numbers([0, 0]);
  const aces = [...spot.hands[2].c1].findIndex((card, i) => cardStr(card) === 'Ah' && cardStr(spot.hands[2].c2[i]) === 'Ad');
  const share = facing[aces] / (sum([...reach[0]]) * sum([...reach[1]]));
  assert.ok(valued[aces] && share < 1.2e-4, `${share}`);
  near(ev[0][aces], pot, within.read(spot), 'a check behind');
  assert.equal((await solution.node([0, 0], { side: 2, hand: ['Ah', 'Ad'] })).hand.ev[0], pot);
  // With fewer kings they meet less than the least, and are given no value.
  const fewer = await createThreewaySolution({ spot: spotOf(0.0065), solver: solveOf(spotOf(0.0065), 20).solver }).numbers([0, 0]);
  const less = fewer.facing[aces] / (sum([...fewer.reach[0]]) * sum([...fewer.reach[1]]));
  assert.ok(!fewer.valued[aces] && less > 5e-5 && less < 1e-4, `${less}`);
});
