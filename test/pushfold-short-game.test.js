// #413 PR-B2a: the push/fold game grown to short stacks, forced all-ins and up to nine seats.
// Hand-worked cases first, then a sweep against an independent chip-ledger enumeration.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PushFoldError, SCALE, buildGame, contributions, settle, settleScaled, validateSpec,
} from '../training/pushfold/pf-game.js';
import {
  ledgerLeaves, ledgerNetsScaled, leafBits, leafNodeKey,
} from './helpers/pushfold-ledger.mjs';
import { prng } from './helpers/pushfold-fixtures.mjs';

const spec = (over) => ({
  players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000, 1000], ...over,
});
const keys = (game) => game.nodes.map((n) => n.key);
const bitsOf = (game) => game.terminals.map((t) => t.bits);
const scaled = (game, bits, ranks) => Array.from(settleScaled(game, bits, ranks));
const codeOf = (e) => e instanceof PushFoldError && e.code;

test('the scale divides every split of two to nine ways', () => {
  assert.equal(SCALE, 2520);
  for (let w = 1; w <= 9; w += 1) assert.equal(SCALE % w, 0, `${w} winners`);
});

test('a short stack, a forced all-in and a big blind that needs no decision: [80, 1000, 1000]', () => {
  const game = buildGame(spec({ stacks: [80, 1000, 1000] }));
  assert.deepEqual(keys(game), ['0:', '1:0', '1:1', '2:01']);
  assert.deepEqual(bitsOf(game), [0, 1, 2, 3, 6]);
  // The button shoves 80, the small blind folds: the big blind (100 posted) covers the shove and has no decision.
  assert.deepEqual(contributions(game, 0b001), [80, 50, 100]);
  // layers: (0,50] three seats 150, (50,80] two seats 60, (80,100] the big blind alone: 20 back
  assert.deepEqual(scaled(game, 0b001, [0, 1, 1]), [130, -50, -80].map((v) => v * SCALE));
  assert.deepEqual(scaled(game, 0b001, [1, 1, 0]), [-80, -50, 130].map((v) => v * SCALE));
  // The small blind calls: the call is 100 in all, 50 more.
  assert.deepEqual(contributions(game, 0b011), [80, 100, 100]);
  assert.deepEqual(game.terminals.find((t) => t.bits === 0b011).cont, [80, 100, 100], 'the end state carries its contributions');
  assert.deepEqual(scaled(game, 0b011, [0, 1, 2]), [160, -60, -100].map((v) => v * SCALE));
});

test('a forced all-in that is already covered creates no decision: [20, 1000, 25]', () => {
  const game = buildGame(spec({ stacks: [20, 1000, 25] }));
  assert.deepEqual(keys(game), ['0:'], 'the small blind has no fold-or-call node after the 20 shove');
  assert.deepEqual(bitsOf(game), [0, 1]);
  assert.deepEqual(contributions(game, 0b001), [20, 50, 25]);
  // layers: 20 x 3 = 60 (all three), 5 x 2 = 10 (SB, BB), 25 back to the SB
  assert.deepEqual(scaled(game, 0b001, [0, 1, 2]), [40, -15, -25].map((v) => v * SCALE));
  assert.deepEqual(scaled(game, 0b001, [2, 0, 1]), [-20, 45, -25].map((v) => v * SCALE));
  // the button folds: the small blind plays the forced big blind for 25 and gets 25 back
  assert.deepEqual(contributions(game, 0b000), [0, 50, 25]);
  assert.deepEqual(scaled(game, 0b000, [0, 0, 1]), [0, 25, -25].map((v) => v * SCALE));
});

test('heads-up against a forced all-in: no node at all, the hand settles by rank', () => {
  const game = buildGame(spec({ players: 2, stacks: [1000, 20] }));
  assert.deepEqual(keys(game), []);
  assert.deepEqual(bitsOf(game), [0]);
  assert.deepEqual(contributions(game, 0), [50, 20]);
  assert.deepEqual(scaled(game, 0, [0, 1]), [20, -20].map((v) => v * SCALE));
  assert.deepEqual(scaled(game, 0, [1, 0]), [-20, 20].map((v) => v * SCALE));
  assert.deepEqual(scaled(game, 0, [0, 0]), [0, 0]);
});

test('a forced small blind in the middle: the key of the big blind reads the shove only', () => {
  const game = buildGame(spec({ stacks: [1000, 50, 1000] }));
  assert.deepEqual(keys(game), ['0:', '2:10']);
  assert.deepEqual(bitsOf(game), [0, 1, 5]);
  assert.deepEqual(contributions(game, 0b001), [1000, 50, 100]);
  assert.deepEqual(contributions(game, 0b101), [1000, 50, 1000]);
  // BTN folds: the big blind (100 posted) covers the forced 50 and has nothing to decide
  assert.deepEqual(contributions(game, 0b000), [0, 50, 100]);
});

test('a big blind forced in by its ante: stacks [1500, 800, 90], blinds 50/100, ante 100', () => {
  const game = buildGame(spec({ ante: 100, stacks: [1500, 800, 90] }));
  assert.deepEqual(game.posted, [0, 50, 90]);
  assert.deepEqual(game.live, [1500, 800, 90]);
  assert.equal(game.antePaid, 0);
  assert.deepEqual(keys(game), ['0:', '1:0', '1:1'], 'the big blind never decides');
});

test('odd chips are shared exactly: sixths do not suffice for four, seven, eight or nine', () => {
  // [3,3,19], blinds 1/2, ante 16: the big blind posts 2, antes 16 and has 3 live; 25 chips, a three-way tie.
  const game = buildGame({
    players: 3, sb: 1, bb: 2, ante: 16, stacks: [3, 3, 19],
  });
  assert.deepEqual(game.live, [3, 3, 3]);
  assert.deepEqual(scaled(game, 0b111, [0, 0, 0]), [16 / 3, 16 / 3, -32 / 3].map((v) => Math.round(v * SCALE)));
  const total = scaled(game, 0b111, [0, 0, 0]).reduce((a, b) => a + b, 0);
  assert.equal(total, 0, 'chips are conserved to the last scaled unit');
  // end stacks are 25/3 chips each = 21000 scaled units
  const ends = scaled(game, 0b111, [0, 0, 0]).map((net, s) => [3, 3, 19][s] * SCALE + net);
  assert.deepEqual(ends, [21000, 21000, 21000]);
  // four seats, a four-way tie of 13 chips: 13/4 chips each
  const four = buildGame({
    players: 4, sb: 1, bb: 2, ante: 1, stacks: [3, 3, 3, 4],
  });
  const tie = scaled(four, 0b1111, [0, 0, 0, 0]);
  assert.equal(tie.reduce((a, b) => a + b, 0), 0);
  assert.deepEqual(tie.map((net, s) => [3, 3, 3, 4][s] * SCALE + net), [8190, 8190, 8190, 8190]);
  for (const n of [5, 7, 8, 9]) {
    const g = buildGame({
      players: n, sb: 1, bb: 2, ante: 1, stacks: Array.from({ length: n }, (_, i) => 3 + (i % 2)),
    });
    const all = g.terminals.find((t) => t.inMask === (2 ** n) - 1).bits;
    const nets = scaled(g, all, new Array(n).fill(0));
    assert.equal(nets.reduce((a, b) => a + b, 0), 0, `${n}-way tie conserves chips`);
    assert.ok(nets.every(Number.isInteger), `${n}-way tie is whole scaled units`);
  }
});

test('settle is the scaled settlement divided once; B1 inputs keep their exact values', () => {
  const game = buildGame(spec({ players: 3, ante: 100, stacks: [1500, 800, 1200] }));
  const ranks = [2, 0, 1];
  const exact = scaled(game, 0b111, ranks);
  assert.deepEqual(Array.from(settle(game, 0b111, ranks)), exact.map((v) => v / SCALE));
  assert.deepEqual(Array.from(settle(game, 0b111, ranks)), [-1100, 1700, -600]);
  assert.deepEqual(bitsOf(buildGame(spec({ players: 2, stacks: [1000, 1000] }))), [0, 1, 3]);
  assert.deepEqual(bitsOf(buildGame(spec())), [0, 1, 2, 3, 5, 6, 7]);
});

test('spec validation: two to nine seats, short stacks allowed, open and bad shapes refused', () => {
  assert.doesNotThrow(() => validateSpec(spec({ players: 2, stacks: [75, 1000] })));
  assert.doesNotThrow(() => validateSpec(spec({ players: 2, stacks: [1000, 100] })));
  assert.doesNotThrow(() => validateSpec(spec({ players: 9, stacks: new Array(9).fill(1000) })));
  assert.doesNotThrow(() => validateSpec(spec({ players: 3, stacks: [1, 1, 1] })));
  for (const bad of [
    { players: 10, stacks: new Array(10).fill(1000) },
    { players: 1, stacks: [1000] },
    { stacks: [0, 1000, 1000] },
    { stacks: [-5, 1000, 1000] },
    { stacks: [1000, 1000] },
    { sb: 100 },
    { utility: { kind: 'topn', prizes: [50, 30, 20] } },
    { utility: { kind: 'icm', prizes: [50.5, 49.5] } },
    { utility: { kind: 'icm', prizes: [60, 40, 0.5, 0] } },
    { utility: { kind: 'icm', prizes: [NaN, 100] } },
    { utility: { kind: 'icm', prizes: [-10, 110] } },
    { utility: { kind: 'icm', prizes: [0, 0, 0] } },
  ]) {
    assert.throws(() => validateSpec(spec(bad)), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(bad));
  }
  assert.throws(
    () => validateSpec(spec({ open: { seat: 0, chips: 250, openPct: 20 } })),
    (e) => codeOf(e) === 'PF_UNSUPPORTED',
    'a re-shove spec is not silently solved as push/fold',
  );
});

test('a game that breaks the invariants is not settled silently', () => {
  const game = buildGame(spec({ players: 2, stacks: [1000, 1000] }));
  const broken = { ...game, live: [40, 1000] }; // live below the 50 already posted
  assert.throws(() => settle(broken, 0b01, [0, 0]), (e) => codeOf(e) === 'PF_INTERNAL');
  assert.throws(() => settleScaled(game, 0b10, [0, 0]), (e) => codeOf(e) === 'PF_INTERNAL', 'a bit at a seat that has no decision');
});

// ---- the sweep against the independent ledger ----

const STACK_POOL = [1, 20, 25, 45, 50, 60, 75, 99, 100, 120, 150, 300, 800, 1000, 5000];
function randomSpec(rand) {
  const players = 2 + Math.floor(rand() * 8);
  const stacks = Array.from({ length: players }, () => STACK_POOL[Math.floor(rand() * STACK_POOL.length)]);
  const ante = [0, 0, 10, 100][Math.floor(rand() * 4)];
  return {
    players, sb: 50, bb: 100, ante, stacks,
  };
}

test('every decision node, end state, contribution and net matches the ledger on random specs for 2 to 9 seats', () => {
  const rand = prng(413);
  let leavesSeen = 0;
  for (let round = 0; round < 400; round += 1) {
    const s = randomSpec(rand);
    const game = buildGame(s);
    const { leaves, setup } = ledgerLeaves(s);
    const mine = new Map(game.terminals.map((t) => [t.bits, t]));
    assert.equal(mine.size, leaves.length, `leaf count ${JSON.stringify(s)}`);
    const wantKeys = new Set();
    for (const leaf of leaves) {
      for (const a of leaf.actions) wantKeys.add(leafNodeKey(leaf, a.seat));
      const bits = leafBits(leaf);
      assert.ok(mine.has(bits), `terminal ${bits} of ${JSON.stringify(s)}`);
      assert.deepEqual(contributions(game, bits), leaf.bets, `contributions ${bits} ${JSON.stringify(s)}`);
      assert.deepEqual(mine.get(bits).cont, leaf.bets, `terminal cont ${bits} ${JSON.stringify(s)}`);
      assert.equal(mine.get(bits).inMask, leaf.inSeats.reduce((m, seat) => m | (1 << seat), 0), `inMask ${bits} ${JSON.stringify(s)}`);
      for (let k = 0; k < 3; k += 1) {
        const ranks = Array.from({ length: s.players }, () => Math.floor(rand() * 3));
        const want = ledgerNetsScaled(setup, leaf, ranks);
        assert.deepEqual(scaled(game, bits, ranks), want, `net ${bits} ${ranks} ${JSON.stringify(s)}`);
        assert.equal(want.reduce((a, b) => a + b, 0), 0, 'the ledger conserves chips');
      }
      leavesSeen += 1;
    }
    assert.deepEqual(new Set(keys(game)), wantKeys, `nodes ${JSON.stringify(s)}`);
    assert.ok(game.nodes.length <= (2 ** s.players) - 2 && game.terminals.length <= (2 ** s.players) - 1);
  }
  assert.ok(leavesSeen > 5000, `${leavesSeen} leaves were checked`);
});

test('what a forced big blind cannot cover goes back: [1000, 1000, 25] with the button out', () => {
  const game = buildGame(spec({ stacks: [1000, 1000, 25] }));
  // the small blind posted 50 and has nothing to decide against a 25 chip big blind; its other 25 is not the BB's to win
  assert.deepEqual(contributions(game, 0b000), [0, 50, 25]);
  assert.deepEqual(scaled(game, 0b000, [0, 1, 0]), [0, -25, 25].map((v) => v * SCALE));
  assert.deepEqual(scaled(game, 0b000, [0, 0, 1]), [0, 25, -25].map((v) => v * SCALE));
  assert.deepEqual(scaled(game, 0b000, [0, 0, 0]), [0, 0, 0]);
});

test('two seats with the same stack are interchangeable: swapping their choices and ranks swaps their payoffs', () => {
  const game = buildGame({
    players: 4, sb: 50, bb: 100, ante: 10, stacks: [500, 500, 300, 700],
  });
  const swap = (bits) => (bits & 0b1100) | ((bits & 1) << 1) | ((bits >> 1) & 1);
  const swapped = (v) => [v[1], v[0], v[2], v[3]];
  assert.deepEqual(game.terminals.map((t) => swap(t.bits)).sort((x, y) => x - y), game.terminals.map((t) => t.bits).sort((x, y) => x - y));
  const rand = prng(11);
  for (const t of game.terminals) {
    for (let k = 0; k < 6; k += 1) {
      const ranks = Array.from({ length: 4 }, () => Math.floor(rand() * 3));
      assert.deepEqual(swapped(scaled(game, t.bits, ranks)), scaled(game, swap(t.bits), swapped(ranks)), `bits ${t.bits} ranks ${ranks}`);
    }
  }
});

test('node and terminal counts reach their maxima when every stack is deep: 2^n - 2 and 2^n - 1', () => {
  for (let n = 2; n <= 9; n += 1) {
    const game = buildGame({
      players: n, sb: 50, bb: 100, ante: 0, stacks: new Array(n).fill(1000),
    });
    assert.equal(game.nodes.length, (2 ** n) - 2, `${n} seats: nodes`);
    assert.equal(game.terminals.length, (2 ** n) - 1, `${n} seats: end states`);
  }
  const short = buildGame({
    players: 4, sb: 50, bb: 100, ante: 0, stacks: [80, 1000, 1000, 1000],
  });
  assert.ok(short.nodes.length < 14, 'a short stack removes big blind decisions');
});
