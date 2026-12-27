// #498 PR-B2b (DESIGN §13.3, §13.10 O2(1) and O6): the outcomes of a preflop end state and the ICM utility of every
// seat under each (icm-outcome-v1). The utilities are checked against P2's own payoffOf on every end state P2 can
// express, for the swap of two seats of the same starting stack, and on the four cases of the flop-end bias.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGame, contributions } from '../training/pushfold/pf-game.js';
import { payoffOf } from '../training/pushfold/pf-utility.js';
import { icmUtility, SCALE } from '../training/pushfold/icm-value.js';
import { WEAK_ORDERINGS } from '../training/pushfold/allin-format.js';
import {
  ICM_OUTCOME, endUtilities, outcomeRanks, valueTable,
} from '../training/preflop-solver/icm-ends.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { buildTree } from '../training/preflop-solver/tree.js';

const seatsOf = (mask, n) => Array.from({ length: n }, (_, s) => s).filter((s) => (mask >> s) & 1);

test('the outcome model is named icm-outcome-v1', () => {
  assert.equal(ICM_OUTCOME, 'icm-outcome-v1');
});

test('the outcomes of an end: one for a fold, win/tie/loss of the lower seat, the 13 weak orders, one per flop winner', () => {
  assert.deepEqual(outcomeRanks('fold', 1), [[0]]);
  assert.deepEqual(outcomeRanks('allin', 2), [[0, 1], [0, 0], [1, 0]]);
  assert.deepEqual(outcomeRanks('allin', 3), WEAK_ORDERINGS.map((r) => [...r]));
  assert.deepEqual(outcomeRanks('flop', 2), [[0, 1], [1, 0]]);
  assert.deepEqual(outcomeRanks('flop', 3), [[0, 1, 1], [1, 0, 1], [1, 1, 0]]);
  assert.throws(() => outcomeRanks('allin', 4), { code: 'PREFLOP_INTERNAL' });
  assert.throws(() => outcomeRanks('flop', 1), { code: 'PREFLOP_INTERNAL' });
});

// P2 games whose end states have at most three seats in the pot (the preflop tree's caps)
const P2_SPECS = [
  { players: 2, sb: 50, bb: 100, ante: 0, stacks: [1500, 2500] },
  { players: 2, sb: 50, bb: 100, ante: 100, stacks: [1500, 900] },
  { players: 3, sb: 50, bb: 100, ante: 100, stacks: [1500, 1500, 1500] },
  { players: 3, sb: 50, bb: 100, ante: 0, stacks: [800, 2000, 1500] },
  { players: 4, sb: 50, bb: 100, ante: 100, stacks: [1500, 1000, 2500, 1800], maxIn: 3 },
  { players: 4, sb: 50, bb: 100, ante: 100, stacks: [1500, 1500, 1500, 1500], maxIn: 3 },
  { players: 5, sb: 50, bb: 100, ante: 30, stacks: [2000, 2000, 2000, 2000, 2000], maxIn: 3 },
];
const PRIZES = [[5000, 3000, 2000], [6000, 4000], [5000, 3000, 1500, 500]];

test('every seat\'s utility at every outcome is P2\'s ICM payoffOf, bit for bit, on every end state P2 can express', () => {
  let rows = 0;
  for (const spec of P2_SPECS) {
    const game = buildGame(spec);
    const n = spec.players;
    for (const prizes of PRIZES) {
      for (const terminal of game.terminals) {
        const inSeats = seatsOf(terminal.inMask, n);
        const kind = inSeats.length === 1 ? 'fold' : 'allin';
        const end = {
          stacks: [...spec.stacks], live: contributions(game, terminal.bits), ante: game.antePaid, bbSeat: n - 1, inSeats, kind,
        };
        const { O, V, B } = endUtilities(end, prizes);
        const outcomes = outcomeRanks(kind, inSeats.length);
        assert.equal(O, outcomes.length);
        outcomes.forEach((byPosition, o) => {
          const ranks = new Array(n).fill(9); // a folded seat's rank is never read
          inSeats.forEach((seat, i) => { ranks[seat] = byPosition[i]; });
          const want = payoffOf(game, { kind: 'icm', prizes }, terminal.bits, ranks);
          for (let s = 0; s < n; s += 1) assert.equal(V[o * n + s], want[s], `${JSON.stringify(spec)} bits ${terminal.bits} outcome ${o} seat ${s}`);
          rows += 1;
        });
        for (let s = 0; s < n; s += 1) {
          let sum = 0;
          for (let o = 0; o < O; o += 1) sum += V[o * n + s];
          assert.equal(B[s], sum / O, 'the baseline is the mean over the outcomes');
        }
      }
    }
  }
  assert.ok(rows > 500, `checked ${rows} outcome rows`);
});

test('the utilities of an outcome add up to zero, and so do the baselines', () => {
  const ends = [
    { stacks: [1500, 4000, 2500], live: [1500, 1500, 1500], ante: 0, bbSeat: 2, inSeats: [0, 1, 2], kind: 'allin' },
    { stacks: [1500, 4000, 2500, 3000], live: [1500, 2500, 230, 2500], ante: 100, bbSeat: 3, inSeats: [0, 1, 3], kind: 'allin' },
    { stacks: [6000, 4000, 2500], live: [690, 690, 690], ante: 100, bbSeat: 2, inSeats: [0, 1, 2], kind: 'flop' },
  ];
  for (const end of ends) {
    const { O, V, B } = endUtilities(end, [5000, 3000, 2000]);
    const n = end.stacks.length;
    const chips = end.stacks.reduce((a, b) => a + b, 0);
    for (let o = 0; o < O; o += 1) {
      let sum = 0;
      for (let s = 0; s < n; s += 1) sum += V[o * n + s];
      assert.ok(Math.abs(sum) <= 1e-12 * chips, `outcome ${o} adds up to ${sum}`);
    }
    assert.ok(Math.abs(B.reduce((a, b) => a + b, 0)) <= 1e-12 * chips);
  }
});

// ---- O2 (1): two seats of the same starting stack swap everything that is theirs, and their utilities swap

/** The end with seats x and y swapped: their contributions, the ante burden, their places in the pot, their ranks. */
function swapped(end, x, y) {
  const map = (s) => (s === x ? y : s === y ? x : s);
  const live = end.live.map((_, s) => end.live[map(s)]);
  // the in-seats in seat order, as the tree lists them; the outcome ranks follow their seats
  const inSeats = end.inSeats.map(map).sort((a, b) => a - b);
  return {
    end: { ...end, live, bbSeat: map(end.bbSeat), inSeats },
    rankOf: (ranks) => inSeats.map((seat) => ranks[end.inSeats.indexOf(map(seat))]),
  };
}

const SWAP_CASES = [
  // three seats, every weak order (the strict ones are asymmetric), a side pot: seats 0 and 1 have 2000, seat 2 3000
  { label: 'a side pot of three', end: { stacks: [2000, 2000, 3000, 2500], live: [2000, 1200, 2000, 100], ante: 100, bbSeat: 3, inSeats: [0, 1, 2], kind: 'allin' }, x: 0, y: 1 },
  // the two short seats bust together and share the places they cover
  { label: 'two busts of the same stack', end: { stacks: [1500, 1500, 6000], live: [1500, 1500, 1500], ante: 0, bbSeat: 2, inSeats: [0, 1, 2], kind: 'allin' }, x: 0, y: 1 },
  // the big blind pays the ante: the swap moves the burden
  { label: 'the ante burden', end: { stacks: [3000, 2500, 3000, 4000], live: [1500, 0, 1400, 1500], ante: 100, bbSeat: 2, inSeats: [0, 2, 3], kind: 'allin' }, x: 0, y: 2 },
  // one seat of the pair folded: the swap moves the folded seat into the pot
  { label: 'a folded seat', end: { stacks: [2500, 2500, 4000, 2000], live: [230, 2500, 2500, 100], ante: 0, bbSeat: 3, inSeats: [1, 2], kind: 'allin' }, x: 0, y: 1 },
  { label: 'a three-seat flop', end: { stacks: [5000, 3000, 5000], live: [690, 690, 690], ante: 100, bbSeat: 2, inSeats: [0, 1, 2], kind: 'flop' }, x: 0, y: 2 },
];

test('O2 (1): swapping two seats of the same starting stack swaps their utilities at every outcome, the others stay', () => {
  for (const prizes of [[5000, 3000, 2000], [5000, 3000, 1500, 500]]) {
    for (const { label, end, x, y } of SWAP_CASES) {
      assert.equal(end.stacks[x], end.stacks[y], `${label}: the two seats start with the same stack`);
      const n = end.stacks.length;
      const one = endUtilities(end, prizes);
      const { end: other, rankOf } = swapped(end, x, y);
      const outcomes = outcomeRanks(end.kind, end.inSeats.length);
      // the swapped end's outcomes are the same outcomes in its own seat order
      const two = endUtilities(other, prizes);
      const otherOutcomes = outcomeRanks(other.kind, other.inSeats.length).map((r) => r.join(','));
      outcomes.forEach((ranks, o) => {
        const o2 = otherOutcomes.indexOf(rankOf(ranks).join(','));
        assert.ok(o2 >= 0, `${label}: outcome ${ranks} has a match`);
        for (let s = 0; s < n; s += 1) {
          const t = s === x ? y : s === y ? x : s;
          assert.ok(Math.abs(one.V[o * n + s] - two.V[o2 * n + t]) <= 1e-9, `${label} ${prizes}: outcome ${ranks} seat ${s} ${one.V[o * n + s]} vs seat ${t} ${two.V[o2 * n + t]}`);
        }
      });
    }
  }
});

test('O2 (1): the case of three distinct ranks is not symmetric under a relabelling of positions alone', () => {
  // (the guard of the case above: reading a neighbour's rank must change some utility of a strict order)
  const { end } = SWAP_CASES[0];
  const { V } = endUtilities(end, [5000, 3000, 2000]);
  const n = end.stacks.length;
  const strict = outcomeRanks('allin', 3).findIndex((r) => r.join(',') === '0,1,2');
  const rotated = outcomeRanks('allin', 3).findIndex((r) => r.join(',') === '1,2,0');
  assert.notEqual(V[strict * n + 0], V[rotated * n + 0]);
});

// ---- O6: the direction of the flop-end bias on the four cases of DESIGN §13.3

const BIAS_CASES = [
  { start: [3000, 3000, 3000], pot: [600, 600, 0], potOnly: -9.09, allIn: -300.0 },
  { start: [1500, 3000, 4500], pot: [600, 600, 0], potOnly: -10.30, allIn: -67.50 },
  { start: [4500, 3000, 1500], pot: [600, 600, 0], potOnly: -7.70, allIn: -315.0 },
  { start: [2000, 2000, 2000, 2000], pot: [400, 400, 0, 0], potOnly: -27.56, allIn: -933.33 },
];

test('O6: a flop end moves the pot only; the two seats in it lose less ICM value than when their effective stacks move', () => {
  const prizes = [5000, 3000, 2000];
  for (const c of BIAS_CASES) {
    const n = c.start.length;
    const end = {
      stacks: c.start, live: c.pot, ante: 0, bbSeat: n - 1, inSeats: [0, 1], kind: 'flop',
    };
    const { O, V } = endUtilities(end, prizes);
    assert.equal(O, 2);
    // the realized share of one half each
    const potOnly = 0.5 * (V[0] + V[1]) + 0.5 * (V[n] + V[n + 1]);
    const eff = Math.min(c.start[0], c.start[1]);
    let allIn = 0;
    for (const w of [0, 1]) {
      const after = c.start.map((s, i) => (i === w ? s + eff : i === 1 - w ? s - eff : s) * SCALE);
      const u = icmUtility(c.start, after, prizes);
      allIn += 0.5 * (u[0] + u[1]);
    }
    assert.equal(potOnly.toFixed(2), c.potOnly.toFixed(2), `${JSON.stringify(c.start)}: the pot-only sum`);
    assert.equal(allIn.toFixed(2), c.allIn.toFixed(2), `${JSON.stringify(c.start)}: the effective-stack sum`);
    assert.ok(potOnly > allIn, `${JSON.stringify(c.start)}: the flop end overvalues the seats in the pot`);
  }
});

test('the value table of a tree has an entry per end state with the outcomes of its kind', () => {
  const { spec, tables } = resolveSpec({ schema: 1, seats: 3, stacks: [3000, 2000, 1500], ante: 100 });
  const tree = buildTree(spec, tables);
  const table = valueTable(tree, [5000, 3000, 2000]);
  assert.equal(table.length, tree.terminals.length);
  const kinds = new Set();
  tree.terminals.forEach((t, i) => {
    assert.equal(table[i].O, outcomeRanks(t.kind, t.inSeats.length).length, t.history);
    assert.equal(table[i].V.length, table[i].O * 3);
    kinds.add(`${t.kind}${t.inSeats.length}`);
  });
  for (const kind of ['fold1', 'allin2', 'allin3', 'flop2', 'flop3']) assert.ok(kinds.has(kind), `the tree has a ${kind} end`);
});

// (implementation review r2) A tree's end stacks repeat across outcomes and ends (a third of a nine-seat tree's): the table
// values each once. What it holds is the same, bit for bit, as valuing every outcome of every end on its own.
test('the value table values each end stack once: the same utilities, bit for bit, as every end valued on its own', () => {
  const cases = [
    [[3000, 2000, 1500], 100, [5000, 3000, 2000]],
    [[1500, 4000, 2500, 6000, 1500, 3000], 50, [5000, 3000, 2000]],
    [new Array(6).fill(1500), 100, [5000, 3000, 2000]],
  ];
  for (const [stacks, ante, prizes] of cases) {
    const { spec, tables } = resolveSpec({ schema: 1, seats: stacks.length, stacks, ante });
    const tree = buildTree(spec, tables);
    // (implementation review r3) P2's icmUtility, its calls counted by the end stacks it is asked for: the table asks once for each
    const asked = new Map();
    const counted = (start, end, money) => { const key = end.join(','); asked.set(key, (asked.get(key) ?? 0) + 1); return icmUtility(start, end, money); };
    const table = valueTable(tree, prizes, counted);
    const seen = new Map();
    let outcomes = 0;
    tree.terminals.forEach((t, i) => {
      const end = { stacks: tree.stacks, live: t.live, ante: tree.ante, bbSeat: tree.seats - 1, inSeats: t.inSeats, kind: t.kind };
      const own = endUtilities(end, prizes);
      // (the same end valued with the reuse, as the table does: the reuse does not change it either)
      const reused = endUtilities(end, prizes, seen);
      for (const [name, got] of [['the table', table[i]], ['the reuse', reused]]) {
        assert.equal(got.O, own.O, `${name}: ${t.history}`);
        for (const key of ['V', 'B']) {
          assert.equal(got[key].length, own[key].length);
          for (let k = 0; k < own[key].length; k += 1) assert.ok(Object.is(got[key][k], own[key][k]), `${name}: ${t.history} ${key}[${k}]`);
        }
      }
      outcomes += own.O;
    });
    // (not vacuous: the reuse kept the end stacks it valued, and some repeat)
    assert.ok(seen.size > 0 && seen.size < outcomes, `${stacks}: ${seen.size} end stacks for ${outcomes} outcomes`);
    // the table asked P2 once for each end stack, the same ones
    assert.deepEqual([...asked.keys()].sort(), [...seen.keys()].sort(), `${stacks}: the end stacks the table asked for`);
    for (const [key, times] of asked) assert.equal(times, 1, `${stacks}: ${key} asked ${times} times`);
  }
});
