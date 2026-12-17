// #413 PR-B2c: the push/fold game with a cap on the seats that may remain in the pot (`maxIn`). Hand-worked cases first,
// then a sweep against the independent chip-ledger enumeration (written as action lists, then filtered by the rule).
import test from 'node:test';
import assert from 'node:assert/strict';
import { PushFoldError, buildGame, contributions, validateSpec } from '../training/pushfold/pf-game.js';
import {
  ledgerLeaves, ledgerSetup, leafBits, leafNodeKey,
} from './helpers/pushfold-ledger.mjs';
import { prng } from './helpers/pushfold-fixtures.mjs';

const spec = (over) => ({
  players: 4, sb: 50, bb: 100, ante: 0, stacks: [1500, 1500, 1500, 1500], ...over,
});
const codeOf = (e) => e instanceof PushFoldError && e.code;

/** What the rule says, from the ledger leaves alone: keep the leaves with at most `maxIn` seats in, then a node is a decision only if both actions survive. */
function expectedOf(s) {
  const { leaves } = ledgerLeaves(s);
  const kept = s.maxIn === undefined ? leaves : leaves.filter((leaf) => leaf.inSeats.length <= s.maxIn);
  const acts = new Map();
  for (const leaf of kept) {
    for (const a of leaf.actions) {
      const key = leafNodeKey(leaf, a.seat, s.open);
      acts.set(key, (acts.get(key) ?? 0) | (a.act === 'in' ? 2 : 1));
    }
  }
  const decision = (leaf, seat) => acts.get(leafNodeKey(leaf, seat, s.open)) === 3;
  const terminals = kept.map((leaf) => ({
    bits: leafBits(leaf),
    bets: leaf.bets,
    inMask: leaf.inSeats.reduce((m, seat) => m | (1 << seat), 0),
    decided: leaf.actions.reduce((m, a) => (decision(leaf, a.seat) ? m | (1 << a.seat) : m), 0),
  }));
  const nodes = new Set([...acts].filter(([, v]) => v === 3).map(([k]) => k));
  return { terminals, nodes };
}

test('without maxIn the game is the same; maxIn equal to the number of seats changes nothing but the field', () => {
  for (const s of [spec({}), spec({ players: 3, stacks: [1000, 1000, 1000] }), spec({ players: 5, stacks: [800, 1500, 220, 1000, 300], ante: 100 })]) {
    const a = buildGame(s);
    const b = buildGame({ ...s, maxIn: s.players });
    assert.deepEqual(b.nodes, a.nodes);
    assert.deepEqual(b.terminals, a.terminals);
    assert.equal(a.maxIn, undefined);
    assert.equal(b.maxIn, s.players);
    assert.ok(!('maxIn' in validateSpec(s)), 'the validated spec of an input without maxIn does not grow a key');
  }
});

test('four seats at 15 BB, at most two in the pot: the third seat cannot call, so after a shove and a call everybody else folds', () => {
  const game = buildGame(spec({ maxIn: 2 }));
  // seat 0: shove or fold; seat 1: fold/shove after a fold, call/fold after a shove; the pot cap bites from the third in
  assert.deepEqual(game.nodes.map((n) => n.key), [
    '0:', '1:0', '1:1', '2:00', '2:01', '2:10', '3:001', '3:010', '3:100',
  ]); // the big blind has nothing to pay when nobody shoves, so '3:000' is no decision with or without the cap
  const bits = game.terminals.map((t) => t.bits);
  assert.ok(!bits.includes(0b0111) && !bits.includes(0b1111), 'no end state has three seats in');
  assert.ok(bits.includes(0b0011) && bits.includes(0b1010), 'two seats in are fine');
  // seat 2 after seats 0 and 1 both in (prefix 11): in would be the third, so no decision there
  assert.ok(!game.nodes.some((n) => n.key === '2:11'));
  // seat 3 (the big blind) after one shove: still a decision; after two ins it has none
  assert.ok(game.nodes.some((n) => n.key === '3:100'));
  assert.ok(!game.nodes.some((n) => n.key === '3:110'));
  // a terminal where the seat with no decision folds carries no decision bit for it
  const t = game.terminals.find((x) => x.bits === 0b0011);
  assert.equal(t.decided & 0b1100, 0, 'seats 2 and 3 folded without a choice');
  assert.equal(t.inMask, 0b0011);
  assert.deepEqual(contributions(game, 0b0011), [1500, 1500, 50, 100]);
});

test('nine seats at 15 BB: at most three in the pot gives the sizes of the design', () => {
  const nine = { players: 9, sb: 50, bb: 100, ante: 0, stacks: new Array(9).fill(1500) };
  assert.equal(buildGame(nine).nodes.length, 510);
  const capped = buildGame({ ...nine, maxIn: 3 });
  assert.equal(capped.nodes.length, 128);
  assert.equal(capped.terminals.length, 129);
  const two = buildGame({ ...nine, maxIn: 2 });
  assert.equal(two.nodes.length, 44);
  assert.equal(two.terminals.length, 45);
  assert.equal(Math.max(...capped.terminals.map((t) => [...Array(9).keys()].filter((s) => (t.inMask >> s) & 1).length)), 3);
});

test('a seat with no chips to pay is in without a choice, and it counts toward the cap', () => {
  // the big blind is all-in for its blind: it is in without acting, so with maxIn 2 only one other seat can come in
  const s = { players: 3, sb: 50, bb: 100, ante: 0, stacks: [1000, 1000, 100], maxIn: 2 };
  const game = buildGame(s);
  const want = expectedOf(s);
  assert.deepEqual(new Set(game.nodes.map((n) => n.key)), want.nodes);
  assert.ok(game.terminals.every((t) => [...Array(3).keys()].filter((q) => (t.inMask >> q) & 1).length <= 2));
  const tooSmall = { ...s, stacks: [100, 100, 100], sb: 50, bb: 100 };
  assert.ok(buildGame({ ...tooSmall, maxIn: 3 }).terminals.length > 0);
});

test('maxIn is validated: a whole number from 2 to the number of seats, and some end state must remain', () => {
  const bad = [1, 0, -1, 2.5, 5, '3', null, NaN, Infinity];
  for (const maxIn of bad) {
    assert.throws(() => validateSpec(spec({ maxIn })), (e) => codeOf(e) === 'PF_SPEC_INVALID', `maxIn ${String(maxIn)}`);
  }
  assert.doesNotThrow(() => validateSpec(spec({ maxIn: 2 })));
  assert.doesNotThrow(() => validateSpec(spec({ maxIn: 4 })));
  // two forced all-in blinds and a forced all-in button stack: three seats are in whatever anyone chooses
  const forced = { players: 3, sb: 50, bb: 100, ante: 0, stacks: [100, 50, 100], maxIn: 2 };
  const want = expectedOf(forced);
  if (want.terminals.length === 0) assert.throws(() => buildGame(forced), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  else assert.deepEqual(new Set(buildGame(forced).nodes.map((n) => n.key)), want.nodes);
});

test('a cap that leaves no end state is refused, one that leaves a single end state has nothing to solve', () => {
  const stacks = [1500, 150, 50, 100];
  assert.throws(() => buildGame(spec({ stacks, maxIn: 2, open: { seat: 0, chips: 250, openPct: 20 } })), (e) => codeOf(e) === 'PF_SPEC_INVALID');
  const flat = buildGame(spec({ stacks, maxIn: 2 }));
  assert.equal(flat.nodes.length, 0);
  assert.equal(flat.terminals.length, 1);
});

test('an open with a cap: the cap counts the seats left at the end, so a folding opener is not counted', () => {
  // seat 0 opens to 250, seat 1 shoves, seat 2 calls, the big blind folds: the opener must answer but a call would be a third seat
  const s = spec({ maxIn: 2, open: { seat: 0, chips: 250, openPct: 20 } });
  const game = buildGame(s);
  const t = game.terminals.find((x) => x.bits === 0b0110);
  assert.ok(t !== undefined, 'seat 1 shoves, seat 2 calls, nobody else: the opener stays out of the pot');
  assert.equal(t.inMask, 0b0110);
  assert.equal(t.decided & 1, 0, 'the opener has no decision: a call would make three');
  // shorten seat 1 below the open: the opener is in without an answer, so the same end state has three seats and is gone
  const short = buildGame(spec({
    stacks: [1500, 200, 1500, 1500], maxIn: 2, open: { seat: 0, chips: 250, openPct: 20 },
  }));
  assert.ok(!short.terminals.some((x) => x.bits === 0b0110));
});

test('an open with a cap: the opener counts as in', () => {
  const s = spec({
    players: 5, stacks: [1500, 1500, 1500, 1500, 1500], open: { seat: 1, chips: 250, openPct: 20 }, maxIn: 2,
  });
  const game = buildGame(s);
  const want = expectedOf(s);
  assert.deepEqual(new Set(game.nodes.map((n) => n.key)), want.nodes);
  assert.deepEqual(new Set(game.terminals.map((t) => t.bits)), new Set(want.terminals.map((t) => t.bits)));
  // the opener is one of the two in the pot after a shove is called: nobody else may call
  for (const t of game.terminals) assert.ok([...Array(5).keys()].filter((q) => (t.inMask >> q) & 1).length <= 2);
});

// ---- the sweep against the independent ledger ----

const STACK_POOL = [30, 60, 75, 99, 100, 150, 220, 251, 300, 400, 800, 1000, 1500, 5000];
function randomSpec(rand) {
  const players = 2 + Math.floor(rand() * 8);
  const stacks = Array.from({ length: players }, () => STACK_POOL[Math.floor(rand() * STACK_POOL.length)]);
  const ante = [0, 0, 10, 100][Math.floor(rand() * 4)];
  const out = {
    players, sb: 50, bb: 100, ante, stacks, maxIn: 2 + Math.floor(rand() * (players - 1)),
  };
  if (players >= 3 && rand() < 0.35) {
    const seat = Math.floor(rand() * (players - 1));
    out.open = { seat, chips: 200 + Math.floor(rand() * 101), openPct: 25 };
  }
  return out;
}

/** The input is accepted by the game rules of B2b (an open needs somebody behind it with a decision). */
function answerable(s) {
  if (s.open === undefined) return true;
  const g = ledgerSetup(s);
  if (!(s.open.chips < s.stacks[s.open.seat])) return false;
  for (let behind = s.open.seat + 1; behind < g.n; behind += 1) if (g.live[behind] > g.posted[behind]) return true;
  return false;
}

test('every node, end state and decision mask matches the ledger rule on random specs (2 to 9 seats, with and without an open)', () => {
  const rand = prng(9021);
  let checked = 0;
  let refused = 0;
  let nodesSeen = 0;
  let hiddenDecisions = 0;
  for (let round = 0; checked < 500 && round < 5000; round += 1) {
    const s = randomSpec(rand);
    if (!answerable(s)) continue;
    const want = expectedOf(s);
    if (want.terminals.length === 0) {
      assert.throws(() => buildGame(s), (e) => codeOf(e) === 'PF_SPEC_INVALID', JSON.stringify(s));
      refused += 1;
      continue;
    }
    checked += 1;
    const game = buildGame(s);
    assert.deepEqual(new Set(game.nodes.map((n) => n.key)), want.nodes, `nodes ${JSON.stringify(s)}`);
    assert.equal(game.terminals.length, want.terminals.length, `terminal count ${JSON.stringify(s)}`);
    const mine = new Map(game.terminals.map((t) => [t.bits, t]));
    for (const t of want.terminals) {
      const got = mine.get(t.bits);
      assert.ok(got, `terminal ${t.bits} of ${JSON.stringify(s)}`);
      assert.deepEqual(got.cont, t.bets, `cont ${t.bits} ${JSON.stringify(s)}`);
      assert.equal(got.inMask, t.inMask, `inMask ${t.bits} ${JSON.stringify(s)}`);
      assert.equal(got.decided, t.decided, `decided ${t.bits} ${JSON.stringify(s)}`);
      assert.deepEqual(contributions(game, t.bits), t.bets);
    }
    const uncapped = buildGame({ ...s, maxIn: s.players });
    hiddenDecisions += uncapped.terminals.reduce((a, t) => a + [...Array(s.players).keys()].filter((q) => (t.decided >> q) & 1).length, 0)
      - game.terminals.reduce((a, t) => a + [...Array(s.players).keys()].filter((q) => (t.decided >> q) & 1).length, 0);
    nodesSeen += game.nodes.length;
    // every node of the capped game is a node of the uncapped one, with the same key and prefix
    const full = new Map(uncapped.nodes.map((n) => [n.key, n]));
    for (const n of game.nodes) {
      assert.ok(full.has(n.key), `${n.key} of ${JSON.stringify(s)} exists without the cap`);
      assert.equal(full.get(n.key).prefix, n.prefix);
      assert.equal(full.get(n.key).history, n.history);
    }
  }
  assert.ok(checked >= 500, `${checked} specs checked`);
  assert.ok(nodesSeen > 3000, `${nodesSeen} nodes were checked`);
  assert.ok(hiddenDecisions > 200, `${hiddenDecisions} decisions were taken away by the cap`);
  assert.ok(refused >= 0);
});
