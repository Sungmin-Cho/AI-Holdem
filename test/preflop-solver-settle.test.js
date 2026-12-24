// #498 PR-A (B14): the pot layers of a preflop end state. The layers are transcribed from P2's settleScaled; here they
// are checked against the real P2 settle on every end state P2 can express, and by hand on end states it cannot.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildGame, contributions, settle } from '../training/pushfold/pf-game.js';
import { potLayers } from '../training/preflop-solver/settle.js';

const seatsOf = (mask, n) => Array.from({ length: n }, (_, s) => s).filter((s) => (mask >> s) & 1);

// The reference of this test: who wins each layer at showdown ranks (lower is better, ties split), minus the debits.
function netsAtRanks({ layers, debits }, ranks) {
  const nets = debits.map((d) => -d);
  for (const layer of layers) {
    if (layer.eligible.length === 0) {
      for (const seat of layer.contributors) nets[seat] += layer.width;
      continue;
    }
    const best = Math.min(...layer.eligible.map((s) => ranks[s]));
    const winners = layer.eligible.filter((s) => ranks[s] === best);
    for (const seat of winners) nets[seat] += layer.size / winners.length;
  }
  return nets;
}

/** Every weak order of n seats (ties allowed, strict orders of all n included), each once, as dense ranks. */
function* rankVectors(n) {
  const seen = new Set();
  const ranks = new Array(n).fill(0);
  for (let code = 0; code < n ** n; code += 1) {
    let rest = code;
    for (let s = 0; s < n; s += 1) { ranks[s] = rest % n; rest = Math.floor(rest / n); }
    const levels = [...new Set(ranks)].sort((a, b) => a - b);
    const dense = ranks.map((r) => levels.indexOf(r));
    const key = dense.join(',');
    if (seen.has(key)) continue;
    seen.add(key);
    yield dense;
  }
}

test('the showdown orders enumerated are every weak order (3, 13, 75 and 541 for 2 to 5 seats)', () => {
  assert.deepEqual([2, 3, 4, 5].map((n) => [...rankVectors(n)].length), [3, 13, 75, 541]);
});

const near = (actual, expected, label) => {
  assert.equal(actual.length, expected.length, label);
  for (let i = 0; i < expected.length; i += 1) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= 1e-9, `${label}[${i}]: ${actual[i]} vs ${expected[i]}`);
  }
};

const P2_SPECS = [
  { players: 2, sb: 50, bb: 100, ante: 0, stacks: [1500, 1500] },
  { players: 2, sb: 50, bb: 100, ante: 100, stacks: [1500, 900] },
  { players: 3, sb: 50, bb: 100, ante: 100, stacks: [1500, 1500, 1500] },
  { players: 3, sb: 50, bb: 100, ante: 0, stacks: [800, 2000, 1500] },
  { players: 4, sb: 50, bb: 100, ante: 100, stacks: [1500, 1000, 2500, 1800] },
  { players: 5, sb: 50, bb: 100, ante: 100, stacks: [1000, 1500, 2000, 800, 3000] },
  { players: 5, sb: 50, bb: 100, ante: 30, stacks: [2000, 2000, 2000, 2000, 2000] },
  // odd antes: the first layer gets an odd number of dead chips
  { players: 3, sb: 50, bb: 100, ante: 99, stacks: [1500, 1500, 1500] },
  { players: 4, sb: 50, bb: 100, ante: 51, stacks: [1500, 2500, 1501, 1800] },
  { players: 4, sb: 50, bb: 100, ante: 100, stacks: [2000, 1500, 2500, 1800], open: { seat: 0, chips: 250, openPct: 20 } },
];

test('the pot layers settle every end state P2 can express exactly as P2 settle does, at every showdown', () => {
  let states = 0;
  for (const spec of P2_SPECS) {
    const game = buildGame(spec);
    const n = spec.players;
    for (const terminal of game.terminals) {
      const live = contributions(game, terminal.bits);
      const pot = potLayers(live, game.antePaid, n - 1, terminal.inMask);
      for (const ranks of rankVectors(n)) {
        near(netsAtRanks(pot, ranks), Array.from(settle(game, terminal.bits, ranks)), `${JSON.stringify(spec)} bits ${terminal.bits} ranks ${ranks}`);
      }
      states += 1;
    }
  }
  assert.ok(states > 60, `checked ${states} end states`);
});

test('the big blind ante is dead money in the first layer and not a live contribution', () => {
  // Three 1,500 chip stacks, a 100 chip ante, everybody all in: the big blind is live for 1,400 only.
  const pot = potLayers([1500, 1500, 1400], 100, 2, 0b111);
  assert.deepEqual(pot.debits, [1500, 1500, 1500]);
  assert.deepEqual(pot.layers.map((l) => [l.level, l.size, l.eligible]), [[1400, 4300, [0, 1, 2]], [1500, 200, [0, 1]]]);
  assert.deepEqual(netsAtRanks(pot, [2, 1, 0]), [-1500, -1300, 2800]);
});

test('a raise that folds to a re-raise leaves its chips in the layers it reached', () => {
  // 3 seats at 100 BB, no ante: 0r230 1r920 2a 0c 1f.
  const pot = potLayers([10000, 920, 10000], 0, 2, 0b101);
  assert.deepEqual(pot.debits, [10000, 920, 10000]);
  assert.deepEqual(pot.layers.map((l) => [l.level, l.size, l.eligible]), [[920, 2760, [0, 2]], [10000, 18160, [0, 2]]]);
  assert.deepEqual(netsAtRanks(pot, [0, 1, 1]), [10920, -920, -10000]);
});

test('a short big blind that calls an all in makes a side pot only the deeper seat can win', () => {
  // Stacks [10000 x 4, 1500], no ante: 0r230 1r690 2r1587 3a 4c 0f 1f 2f.
  const pot = potLayers([230, 690, 1587, 10000, 1500], 0, 4, 0b11000);
  assert.deepEqual(pot.layers.map((l) => [l.level, l.size, l.eligible]), [
    [230, 1150, [3, 4]], [690, 1840, [3, 4]], [1500, 2430, [3, 4]], [1587, 174, [3]], [10000, 8413, [3]],
  ]);
  assert.deepEqual(netsAtRanks(pot, [5, 5, 5, 1, 0]), [-230, -690, -1587, -1413, 3920]);
});

test('the layers and debits are whole chips, and their sizes add up to everything put in', () => {
  for (const spec of P2_SPECS) {
    const game = buildGame(spec);
    for (const terminal of game.terminals) {
      const live = contributions(game, terminal.bits);
      const pot = potLayers(live, game.antePaid, spec.players - 1, terminal.inMask);
      const total = pot.layers.reduce((sum, l) => sum + l.size, 0);
      assert.equal(total, live.reduce((a, b) => a + b, 0) + game.antePaid);
      for (const l of pot.layers) assert.ok(Number.isInteger(l.size) && Number.isInteger(l.width));
      assert.deepEqual(pot.debits, live.map((c, s) => c + (s === spec.players - 1 ? game.antePaid : 0)));
      for (const l of pot.layers) for (const s of l.eligible) assert.ok(seatsOf(terminal.inMask, spec.players).includes(s));
    }
  }
});
