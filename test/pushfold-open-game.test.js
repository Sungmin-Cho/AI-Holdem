// #413 PR-B2b: the push/fold game with an open (2.0 to 3.0 BB), then fold or all-in behind, then the opener's answer.
// Hand-worked cases first, then a sweep against an independent chip-ledger enumeration written as action lists.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  PushFoldError, SCALE, buildGame, contributions, settleScaled, validateSpec,
} from '../training/pushfold/pf-game.js';
import {
  beforeSeats, ledgerLeaves, ledgerNetsScaled, ledgerSetup, leafBits, leafNodeKey,
} from './helpers/pushfold-ledger.mjs';
import { createSolver } from '../training/pushfold/pf-solver.js';
import { prng, toySource } from './helpers/pushfold-fixtures.mjs';

const spec = (over) => ({
  players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000, 1000], ...over,
});
const keys = (game) => game.nodes.map((n) => n.key);
const bitsOf = (game) => game.terminals.map((t) => t.bits);
const scaled = (game, bits, ranks) => Array.from(settleScaled(game, bits, ranks));
const chips = (game, bits, ranks) => scaled(game, bits, ranks).map((v) => v / SCALE);
const codeOf = (e) => e instanceof PushFoldError && e.code;

test('heads-up: the small blind opens to 250, the big blind folds or shoves, the opener folds or calls', () => {
  const game = buildGame(spec({ players: 2, stacks: [1000, 1000], open: { seat: 0, chips: 250, openPct: 20 } }));
  assert.deepEqual(keys(game), ['0:o1', '1:o']);
  assert.deepEqual(game.nodes.map((n) => n.history), ['o1', 'o']);
  assert.deepEqual(bitsOf(game), [0b00, 0b10, 0b11]);
  // the big blind folds: the opener wins the 100 posted, the rest of its 250 comes back
  assert.deepEqual(contributions(game, 0b00), [250, 100]);
  assert.deepEqual(chips(game, 0b00, [0, 1]), [100, -100]);
  // the big blind shoves 1000 and the opener folds: the 250 stays in the pot
  assert.deepEqual(contributions(game, 0b10), [250, 1000]);
  assert.deepEqual(chips(game, 0b10, [0, 1]), [-250, 250]);
  assert.deepEqual(chips(game, 0b10, [1, 0]), [-250, 250], 'a fold does not depend on the cards');
  // the opener calls: a showdown for the whole 1000 each
  assert.deepEqual(contributions(game, 0b11), [1000, 1000]);
  assert.deepEqual(chips(game, 0b11, [0, 1]), [1000, -1000]);
  assert.deepEqual(chips(game, 0b11, [0, 0]), [0, 0]);
  assert.deepEqual(game.terminals.find((t) => t.bits === 0b10).inMask, 0b10);
});

test('a short small blind behind an open of 300: [1000, 150, 1000]', () => {
  const game = buildGame(spec({ stacks: [1000, 150, 1000], open: { seat: 0, chips: 300, openPct: 10 } }));
  // the opener answers only the pattern small blind folds, big blind shoves: after the short shove nobody asks more than the open
  assert.deepEqual(keys(game), ['0:o01', '1:o', '2:o0', '2:o1']);
  // everybody folds: the opener takes the blinds
  assert.deepEqual(chips(game, 0b000, [0, 1, 2]), [150, -50, -100]);
  // the small blind shoves 150 and the big blind folds: the opener already covers 150, so it has no decision
  assert.deepEqual(contributions(game, 0b010), [300, 150, 100]);
  assert.deepEqual(chips(game, 0b010, [0, 1, 2]), [250, -150, -100]); // 300 + 100 + 150 back, minus 300
  assert.deepEqual(chips(game, 0b010, [1, 0, 2]), [-150, 250, -100], 'the small blind wins 400 of the pot, the opener gets its other 150 back');
  // the small blind shoves and the big blind calls 300 (the open, not the 150): the opener has no decision either
  assert.deepEqual(contributions(game, 0b110), [300, 150, 300]);
  assert.ok(game.terminals.some((t) => t.bits === 0b110), 'a shove below the open is still called to the open');
  // the small blind folds and the big blind shoves 1000: the opener folds and loses the open
  assert.deepEqual(contributions(game, 0b100), [300, 50, 1000]);
  assert.deepEqual(chips(game, 0b100, [0, 1, 2]), [-300, -50, 350]);
});

test('three seats: node keys name the open with an o, the opener answers last', () => {
  const button = buildGame(spec({ open: { seat: 0, chips: 250, openPct: 30 } }));
  assert.deepEqual(keys(button), ['0:o01', '0:o10', '0:o11', '1:o', '2:o0', '2:o1']);
  assert.equal(button.terminals.length, 7);
  const smallBlind = buildGame(spec({ open: { seat: 1, chips: 250, openPct: 30 } }));
  assert.deepEqual(keys(smallBlind), ['1:0o1', '2:0o']);
  assert.equal(smallBlind.terminals.length, 3);
  // a seat before the opener folds without a decision and never gets a node or a bit
  assert.ok(smallBlind.terminals.every((t) => (t.bits & 1) === 0));
});

test('without an open the game is exactly the B2a game', () => {
  const plain = buildGame(spec());
  assert.deepEqual(keys(plain), ['0:', '1:0', '1:1', '2:01', '2:10', '2:11'], 'with both others folded the big blind wins without a decision');
  assert.equal(plain.open, undefined);
  const withOpen = buildGame(spec({ open: { seat: 0, chips: 250, openPct: 30 } }));
  assert.deepEqual(withOpen.open, { seat: 0, chips: 250, openPct: 30 });
});

test('the open is validated: seat, size, share and someone to answer it', () => {
  const ok = (open, over) => validateSpec(spec({ open, ...over }));
  assert.doesNotThrow(() => ok({ seat: 0, chips: 200, openPct: 100 }));
  assert.doesNotThrow(() => ok({ seat: 1, chips: 300, openPct: 0.5 }));
  assert.doesNotThrow(() => validateSpec(spec({ players: 2, stacks: [1000, 1000], open: { seat: 0, chips: 250, openPct: 20 } })));
  for (const bad of [
    { seat: 2, chips: 250, openPct: 20 }, // the big blind cannot open
    { seat: -1, chips: 250, openPct: 20 },
    { seat: 0.5, chips: 250, openPct: 20 },
    { seat: 0, chips: 199, openPct: 20 }, // below 2 bb
    { seat: 0, chips: 301, openPct: 20 }, // above 3 bb
    { seat: 0, chips: 250.5, openPct: 20 },
    { seat: 0, chips: 250, openPct: 0 },
    { seat: 0, chips: 250, openPct: -5 },
    { seat: 0, chips: 250, openPct: 100.5 },
    { seat: 0, chips: 250, openPct: Number.NaN },
    { seat: 0, chips: 250, openPct: Infinity },
    { seat: 0, chips: 250 },
    { seat: 0, chips: 250, openPct: 20, flat: true },
    null,
    [],
    'open',
  ]) {
    assert.throws(() => ok(bad), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(bad));
  }
  // the opener must have chips behind the open: an all-in is a push, not an open
  assert.throws(() => buildGame(spec({ stacks: [250, 1000, 1000], open: { seat: 0, chips: 250, openPct: 20 } })), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => buildGame(spec({ stacks: [200, 1000, 1000], open: { seat: 0, chips: 250, openPct: 20 } })), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.doesNotThrow(() => buildGame(spec({ stacks: [251, 1000, 1000], open: { seat: 0, chips: 250, openPct: 20 } })));
  // nobody behind can answer: the big blind is all-in for its blind and the button opens in a heads-up game
  assert.throws(() => buildGame(spec({ players: 2, stacks: [1000, 100], open: { seat: 0, chips: 250, openPct: 20 } })), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  assert.throws(() => buildGame(spec({ players: 2, stacks: [1000, 60], open: { seat: 0, chips: 250, openPct: 20 } })), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  // one seat behind that can answer is enough
  assert.throws(() => buildGame(spec({ stacks: [1000, 50, 100], open: { seat: 0, chips: 250, openPct: 20 } })), (e) => codeOf(e) === 'PF_SPEC_INVALID', 'both blinds are all-in for what they posted');
  assert.doesNotThrow(() => buildGame(spec({ stacks: [1000, 50, 150], open: { seat: 0, chips: 250, openPct: 20 } })), 'the big blind can still shove');
  // the frozen copy of the open is the caller's value, not a reference
  const input = { seat: 0, chips: 250, openPct: 20 };
  const frozen = validateSpec(spec({ open: input }));
  input.chips = 300;
  assert.equal(frozen.open.chips, 250);
  assert.throws(() => { frozen.open.chips = 1; }, TypeError);
});

// ---- the sweep against the independent ledger ----

const STACK_POOL = [30, 60, 75, 99, 100, 150, 220, 251, 300, 301, 400, 800, 1000, 5000];
function randomOpenSpec(rand) {
  const players = 2 + Math.floor(rand() * 4);
  const stacks = Array.from({ length: players }, () => STACK_POOL[Math.floor(rand() * STACK_POOL.length)]);
  const ante = [0, 0, 10, 100][Math.floor(rand() * 4)];
  const seat = Math.floor(rand() * (players - 1));
  const size = 200 + Math.floor(rand() * 101);
  return {
    players, sb: 50, bb: 100, ante, stacks, open: { seat, chips: size, openPct: 25 },
  };
}

/** The rule of the design for "someone can answer": a seat behind the opener has more than it posted. */
function answerable(s) {
  const g = ledgerSetup(s);
  const { seat } = s.open;
  if (!(s.open.chips < s.stacks[seat])) return false;
  for (let behind = seat + 1; behind < g.n; behind += 1) if (g.live[behind] > g.posted[behind]) return true;
  return false;
}

test('every decision node, end state, contribution and net matches the ledger on random open specs', () => {
  const rand = prng(4132);
  let leavesSeen = 0;
  let refused = 0;
  let checked = 0;
  for (let round = 0; checked < 650 && round < 3000; round += 1) {
    const s = randomOpenSpec(rand);
    if (!answerable(s)) {
      assert.throws(() => buildGame(s), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(s));
      refused += 1;
      continue;
    }
    checked += 1;
    const game = buildGame(s);
    const { leaves, setup } = ledgerLeaves(s);
    const mine = new Map(game.terminals.map((t) => [t.bits, t]));
    assert.equal(mine.size, leaves.length, `leaf count ${JSON.stringify(s)}`);
    const wantKeys = new Set();
    for (const leaf of leaves) {
      for (const a of leaf.actions) wantKeys.add(leafNodeKey(leaf, a.seat, s.open));
      const bits = leafBits(leaf);
      assert.ok(mine.has(bits), `terminal ${bits} of ${JSON.stringify(s)}`);
      assert.deepEqual(contributions(game, bits), leaf.bets, `contributions ${bits} ${JSON.stringify(s)}`);
      assert.deepEqual(mine.get(bits).cont, leaf.bets, `terminal cont ${bits} ${JSON.stringify(s)}`);
      assert.equal(mine.get(bits).inMask, leaf.inSeats.reduce((m, seat) => m | (1 << seat), 0), `inMask ${bits} ${JSON.stringify(s)}`);
      assert.equal(mine.get(bits).decided, leaf.actions.reduce((m, a) => m | (1 << a.seat), 0), `decided ${bits} ${JSON.stringify(s)}`);
      for (let k = 0; k < 3; k += 1) {
        const ranks = Array.from({ length: s.players }, () => Math.floor(rand() * 3));
        const want = ledgerNetsScaled(setup, leaf, ranks);
        assert.deepEqual(scaled(game, bits, ranks), want, `net ${bits} ${ranks} ${JSON.stringify(s)}`);
        assert.equal(want.reduce((a, b) => a + b, 0), 0, 'the ledger conserves chips');
      }
      leavesSeen += 1;
    }
    assert.deepEqual(new Set(keys(game)), wantKeys, `nodes ${JSON.stringify(s)}`);
    // each node's prefix is exactly the seats that act before it, as the grammar says
    for (const node of game.nodes) {
      const before = beforeSeats(s.players, s.open, node.seat);
      assert.ok(before.every((j) => j !== node.seat));
      assert.equal(node.history.length, s.open && node.seat === s.open.seat ? s.players : node.seat, node.key);
      assert.equal(node.history.indexOf('o'), s.open.seat, `the opener sits at ${s.open.seat} in ${node.key}`);
    }
  }
  assert.ok(checked >= 650 && refused > 20, `${checked} specs checked, ${refused} refused`);
  assert.ok(leavesSeen > 1500, `${leavesSeen} leaves were checked`);
});

test('node and end-state counts with deep stacks: the open leaves one decision per seat behind and an answer', () => {
  const counts = [];
  for (let n = 2; n <= 5; n += 1) {
    for (let seat = 0; seat <= n - 2; seat += 1) {
      const game = buildGame({
        players: n, sb: 50, bb: 100, ante: 0, stacks: new Array(n).fill(1000), open: { seat, chips: 250, openPct: 20 },
      });
      const behind = n - 1 - seat; // seats that choose after the open
      // seats behind: each node is (seat, bits of the seats behind it); the opener answers every pattern with a shove
      const wantTerminals = (2 ** (behind + 1)) - 1; // nobody shoves, or any other pattern with the opener's two answers
      assert.equal(game.terminals.length, wantTerminals, `${n} seats, opener ${seat}: end states`);
      counts.push([n, seat, game.nodes.length, game.terminals.length]);
    }
  }
  assert.deepEqual(counts.find((c) => c[0] === 2), [2, 0, 2, 3]);
  assert.deepEqual(counts.find((c) => c[0] === 3 && c[1] === 0), [3, 0, 6, 7]);
  assert.deepEqual(counts.find((c) => c[0] === 3 && c[1] === 1), [3, 1, 2, 3]);
});

test('a covered open: the opener is in without an answer when the shove is no more than the open', () => {
  // [1000, 150, 1000]: the big blind folds behind a 150 shove, so only the opener and the small blind remain
  const game = buildGame(spec({ stacks: [1000, 150, 1000], open: { seat: 0, chips: 300, openPct: 10 } }));
  const t = game.terminals.find((x) => x.bits === 0b010);
  assert.equal(t.inMask, 0b011);
  assert.equal(t.decided, 0b110, 'the opener answers nothing: only the two blinds decided');
});

test('a big blind shove below the open leaves the opener in without an answer', () => {
  const game = buildGame(spec({ stacks: [1000, 1000, 120], open: { seat: 0, chips: 300, openPct: 10 } }));
  // the big blind (stack 120, 100 posted after the ante of 0) shoves 120: 20 more than posted, below the open
  assert.deepEqual(contributions(game, 0b100).slice(2), [120]);
  assert.ok(game.terminals.some((t) => t.bits === 0b100));
});

test('without an open every byte of the game and of a solve is what B2a produced', () => {
  const sha = (x) => createHash('sha256').update(x).digest('hex');
  const specs = [
    [{ players: 2, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000] }, '8c341779fca7c9a27357d51e216e76a25dfbd5d4c16851e3d24d9ac4899740c5'],
    [{ players: 3, sb: 50, bb: 100, ante: 10, stacks: [1000, 150, 800] }, '637f6c747b77e1f460d03fcba1978ea8bd64c96c591a20740e512c4097276715'],
    [{ players: 5, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000, 80, 600, 1000] }, 'd91357d21080c9a199a8870c814315babdf0f65c86c576f4b0c45870f26ea146'],
  ];
  for (const [s, want] of specs) assert.equal(sha(JSON.stringify(buildGame(s))), want, JSON.stringify(s));
  const solve = (s, classes) => {
    const solver = createSolver({ ...s, maxIterations: 120, gainTarget: 1e-9 }, toySource(s.players, classes));
    solver.step(120);
    return sha(JSON.stringify(solver.result()));
  };
  assert.equal(solve(specs[0][0], 3), 'af60fd72336b5ea87301c927286a35ef9c15be6e4ad821e3f106a90734fa0a76');
  assert.equal(solve({ ...specs[1][0], utility: { kind: 'icm', prizes: [50, 30, 20] } }, 2), '23b13e72626082efac0cdb0fbfe6aa3f3911ac61c495b5248bf67747a83644ee');
});

test('an ante that shortens the big blind: heads-up [1000, 250], ante 100, open to 300', () => {
  const s = spec({ players: 2, stacks: [1000, 250], ante: 100, open: { seat: 0, chips: 300, openPct: 100 } });
  const game = buildGame(s);
  assert.deepEqual(game.live, [1000, 150], 'the big blind pays its blind and then 100 of the 150 left');
  assert.deepEqual(keys(game), ['1:o'], 'the opener has nothing to answer: the shove is below its open');
  assert.deepEqual(contributions(game, 0b10), [300, 150]);
  assert.deepEqual(chips(game, 0b10, [1, 0]), [-150, 150]);
  assert.deepEqual(chips(game, 0b10, [0, 1]), [250, -250], 'the opener wins 400 and its other 150 comes back; the big blind loses the ante too');
  assert.deepEqual(chips(game, 0b00, [0, 1]), [200, -200], 'a fold loses the blind and the ante');
  const { leaves, setup } = ledgerLeaves(s);
  assert.equal(leaves.length, 2);
  for (const leaf of leaves) assert.deepEqual(scaled(game, leafBits(leaf), [0, 1]), ledgerNetsScaled(setup, leaf, [0, 1]));
});
