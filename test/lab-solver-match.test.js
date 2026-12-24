// Engine matches of a policy bot against the best answer to its lock (tools/lab-solver-match.js): what the CI checks is
// that a match is fixed by its seed to the byte, that each hand is settled as the tree settles it, and the rules of the
// table (a multiple of the seeds, real and rounding matches that share no dealt hand). The intervals themselves are
// measured locally with many hands and go to the issue's table.
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotDecision } from '../engine/decision.js';
import { applyAction, blindsForLevel, legalFor } from '../engine/hand.js';
import { cardStr, scoreCards, toCardInts } from '../shared/poker-eval.js';
import { decide } from '../tools/policy-player.js';
import { createConversion, replayOf, replaySpot } from '../tools/lab-solver-policy.js';
import {
  FITTED_TREE, MATCH_KINDS, bestAnswer, dealKey, dealKeys, drawStream, fitAction, fittedSpec, matchRow, pick, runMatch,
} from '../tools/lab-solver-match.js';
import { createSolver } from '../training/solver/cfr.js';
import { CHIPS_PER_BB, EXPLOIT_POLICY_IDS } from '../training/solver/exploit.js';
import { locksOf } from '../tools/lab-solver-policy.js';
import { presetSpot } from '../training/solver/presets.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { RIVER, TURN, chartOf } from './helpers/solver-kernel-fixtures.mjs';

const codeOf = (run) => { try { run(); } catch (error) { return error.code ?? error.message; } return null; };
const bytes = (values) => createHash('sha256').update(Buffer.from(values.buffer, values.byteOffset, values.byteLength)).digest('hex');

function spot({ street, tree = 'light', ranges, flopLine = 'xx', turnLine = 'xx', potType = 'srp', opener = 'BTN', defender = 'BB' }) {
  const made = presetSpot({ seated: 6, potType, opener, defender, street, flopLine, turnLine, board: street === 'river' ? RIVER : TURN, tree }, chartOf);
  return { spec: normalizeSpec({ ...made.spec, ranges }), replay: replayOf(made.context), raw: { ...made.spec, ranges } };
}

/** A spot, the bot's lock and the hero's best answer to it. */
async function answered({ spec, replay, raw }, policyId, side) {
  const conversion = createConversion({ spec, replay, policyId, side, workers: 3 });
  try {
    while (!(await conversion.run()).finished);
    const converted = conversion.result();
    const prepared = prepareSpot(spec);
    return { spec, replay, raw, policyId, side, prepared, converted, ...bestAnswer(prepared, converted, side) };
  } finally {
    await conversion.close();
  }
}

const RIVER_RANGES = [{ AA: 1, KK: 1, QQ: 1, AKs: 1, A4s: 1 }, { KQs: 1, QJs: 1, '99': 1, A9s: 1, T9s: 1 }];
const memo = new Map();
const once = (name, make) => { if (!memo.has(name)) memo.set(name, make()); return memo.get(name); };
// The fitted tree's bot is out of position, where its seeds matter, and the hero calls some of its rounded bets.
const FIT_RANGES = [{ AA: 1, KQs: 1, QJs: 1, A4s: 1, '99': 1 }, { KK: 1, KQs: 1, '99': 1, A9s: 1, T9s: 1 }];
const riverFitted = () => once('river-fit', () => { const s = spot({ street: 'river', tree: 'standard', ranges: FIT_RANGES }); return answered({ ...s, spec: fittedSpec(s.spec) }, 'maniac-v3', 0); });
const riverLight = () => once('river-light', () => answered(spot({ street: 'river', ranges: RIVER_RANGES }), 'maniac-v3', 1));
const turnLight = () => once('turn-light', () => answered(spot({ street: 'turn', ranges: [{ AA: 1, KQs: 1 }, { KK: 1, '98s': 1 }] }), 'lag-v3', 1));
// A 3-bet pot's turn after a flop bet of three quarters: all-ins called on the turn, which the engine runs out.
// A 3-bet pot's river after bets on both streets, where the tree's all-in settings make it another tree.
const riverShort = () => once('river-3bp', () => answered(spot({ street: 'river', potType: '3bp', opener: 'CO', defender: 'BTN', flopLine: 'bet33-call', turnLine: 'bet75-call',
  ranges: [{ AA: 1, KK: 1, '77': 1, AKs: 1 }, { AKs: 1, K9s: 1, '99': 1, QQ: 1, A4s: 1 }] }), 'maniac-v3', 0));
const turnDeep = () => once('turn-3bp', () => answered(spot({ street: 'turn', potType: '3bp', opener: 'CO', defender: 'BTN', flopLine: 'bet75-call',
  ranges: [{ AA: 1, KK: 1, AKs: 1, QJs: 1 }, { KQs: 1, '99': 1, AKs: 1, '76s': 1 }] }), 'maniac-v3', 1));

/** What the tree pays the hero at a leaf for a dealt pair and board (bb, around half the root pot). */
function treePays(leaf, pair, board, prepared, hero) {
  if (leaf.type === 'fold') return leaf.folder === hero ? -leaf.amount : leaf.amount;
  assert.equal(leaf.type, 'showdown');
  const cards = toCardInts(board);
  const [mine, theirs] = [hero, 1 - hero].map((s) => scoreCards([prepared.hands[s].c1[pair[s]], prepared.hands[s].c2[pair[s]], ...cards]));
  return mine > theirs ? leaf.amount : mine < theirs ? -leaf.amount : 0;
}

test('the hero\'s answer is the exact best response to the lock, one action a hand', async () => {
  const a = await riverLight();
  const hero = 1 - a.side;
  const { tree, board, hands } = a.prepared;
  const solver = createSolver({ tree, board, hands, locks: locksOf(tree, a.converted.offsets, a.converted.cells[0], hands[a.side].c1.length) });
  assert.equal(a.value, solver.bestResponse(hero));
  const n = hands[hero].c1.length;
  assert.equal(a.strategy.size, tree.decisions.filter((node) => node.player === hero).length);
  for (const node of tree.decisions.filter((x) => x.player === hero)) {
    const row = a.strategy.get(node.id);
    for (let i = 0; i < n; i += 1) {
      const picks = Array.from({ length: node.actions.length }, (_, k) => row[k * n + i]);
      assert.deepEqual(picks.filter((p) => p !== 0), [1], `${node.id} ${i}`);
    }
  }
  // A block's answer is the best response to that block's lock (the seeds' error of the value, §3.6), and the blocks of
  // the bot out of position are not one lock.
  const f = await riverFitted();
  const lockOf = (cells) => locksOf(f.prepared.tree, f.converted.offsets, cells, f.prepared.hands[f.side].c1.length);
  const blocks = f.converted.cells.slice(1).map((cells) => {
    const { value } = bestAnswer(f.prepared, f.converted, f.side, cells);
    assert.equal(value, createSolver({ tree: f.prepared.tree, board: f.prepared.board, hands: f.prepared.hands, locks: lockOf(cells) }).bestResponse(1 - f.side));
    return value;
  });
  assert.equal(blocks.length, 8);
  assert.ok(new Set(blocks).size > 1, String(blocks));
  assert.ok(!blocks.includes(f.value), String(blocks));
});

test('a hand at the tree\'s amounts is settled as the tree settles it, along the hero\'s strategy and the bot\'s lock', async () => {
  let ranOut = 0;
  for (const make of [riverLight, turnLight, turnDeep, riverFitted]) {
    const a = await make();
    const hero = 1 - a.side;
    const K = a.spec.street === 'river' ? 32 : 2;
    const hands = a.spec.street === 'river' ? 4 * K : 64;
    const match = runMatch({ ...a, kind: 'check', seed: 'settle', hands, trace: true });
    assert.deepEqual(match.counts, { moved: 0, unmapped: 0, desync: 0, clamped: 0 });
    const leaves = new Set();
    const rivers = new Set();
    const n = a.prepared.hands.map((range) => range.c1.length);
    const lock = new Map(a.prepared.tree.decisions.filter((node) => node.player === a.side).map((node) => [node.id, a.converted.cells[0].subarray(a.converted.offsets[node.id])]));
    match.leaves.forEach(({ node, pair, board, handNo, path, ranOut: out }, d) => {
      assert.equal(handNo, 1 + (d % K));
      assert.equal(board.length, 5);
      rivers.add(board[4]);
      const paid = treePays(node, pair, board, a.prepared, hero);
      // The tree's amounts are bb to four places and more; the engine's are chips: half a chip apart at most.
      assert.ok(Math.abs(match.values[d] - paid) <= 0.5 / 10_000 + 1e-12, `${d}: ${match.values[d]} ${paid}`);
      // Down the tree the hero took the one action its strategy gives its hand, the bot one its lock gives its hand.
      for (const [id, action] of path) {
        const node = a.prepared.tree.decisions[id];
        if (node.player === hero) assert.equal(a.strategy.get(id)[action * n[hero] + pair[hero]], 1);
        else assert.ok(lock.get(id)[action * n[a.side] + pair[a.side]] > 0, `${d} ${id}`);
      }
      assert.ok(path.length > 0);
      leaves.add(node.type);
      if (out) ranOut += 1;
    });
    assert.deepEqual([...leaves].sort(), ['fold', 'showdown'], a.spec.street);
    // The river card of a turn's hand is the deck's: one of many.
    if (a.spec.street === 'turn') assert.ok(rivers.size > 20, String(rivers.size));
  }
  assert.ok(ranOut > 0);
});

test('a hand\'s draws come from its key alone: units in [0, 1) spread evenly, a pick lands on the weights laid end to end', () => {
  const draws = drawStream('k', 'deal');
  const again = drawStream('k', 'deal');
  const units = Array.from({ length: 200_000 }, () => draws.unit());
  assert.deepEqual(Array.from({ length: 5 }, () => again.unit()), units.slice(0, 5));
  assert.notEqual(drawStream('k', 'hero').unit(), units[0]);
  assert.notEqual(drawStream('k2', 'deal').unit(), units[0]);
  assert.ok(units.every((u) => u >= 0 && u < 1));
  const share = (low, high) => units.filter((u) => u >= low && u < high).length / units.length;
  for (const [low, high] of [[0, 0.25], [0.25, 0.5], [0.5, 0.75], [0.75, 1], [0, 1 / 1024], [1 - 1 / 1024, 1]]) {
    const want = high - low;
    assert.ok(Math.abs(share(low, high) - want) <= 5 * Math.sqrt(want * (1 - want) / units.length) + 1e-12, `${low} ${high} ${share(low, high)}`);
  }
  // Fine bits are used: of 200,000 units, no two are the same.
  assert.equal(new Set(units).size, units.length);
  assert.deepEqual([0, 0.2499, 0.25, 0.7499, 0.75, 1 - 2 ** -53].map((u) => pick([1, 2, 1], u)), [0, 0, 1, 1, 2, 2]);
  assert.equal(pick([0.1, 0.2, 0.3], 1 - 2 ** -53), 2);
  assert.equal(pick([5], 0.5), 0);
});

test('the hero\'s action is fitted to the engine: a raise to the nearest legal amount, a call when none is, a check and a call the other way', () => {
  const legal = { canCheck: false, canRaise: true, minRaiseTo: 40_000, maxRaiseTo: 975_000 };
  assert.deepEqual(fitAction(legal, 'raise', 60_000), { action: 'raise', amount: 60_000, fitted: null });
  assert.deepEqual(fitAction(legal, 'raise', 40_000), { action: 'raise', amount: 40_000, fitted: null });
  assert.deepEqual(fitAction(legal, 'raise', 39_999), { action: 'raise', amount: 40_000, fitted: 'clamped' });
  assert.deepEqual(fitAction(legal, 'raise', 975_001), { action: 'raise', amount: 975_000, fitted: 'clamped' });
  // Short of a full raise only the all-in is left.
  assert.deepEqual(fitAction({ ...legal, minRaiseTo: 50_000, maxRaiseTo: 45_000 }, 'raise', 44_000), { action: 'raise', amount: 45_000, fitted: 'clamped' });
  assert.deepEqual(fitAction({ ...legal, minRaiseTo: 50_000, maxRaiseTo: 45_000 }, 'raise', 45_000), { action: 'raise', amount: 45_000, fitted: null });
  assert.deepEqual(fitAction({ ...legal, canRaise: false }, 'raise', 60_000), { action: 'call', amount: undefined, fitted: 'clamped' });
  assert.deepEqual(fitAction(legal, 'check', undefined), { action: 'call', amount: undefined, fitted: 'desync' });
  assert.deepEqual(fitAction({ ...legal, canCheck: true }, 'call', undefined), { action: 'check', amount: undefined, fitted: 'desync' });
  for (const [action, canCheck] of [['fold', false], ['call', false], ['check', true]]) {
    assert.deepEqual(fitAction({ ...legal, canCheck }, action, undefined), { action, amount: undefined, fitted: null });
  }
});

test('a match is fixed by its seed to the byte, and another seed deals other hands', async () => {
  const a = await riverFitted();
  for (const kind of MATCH_KINDS) {
    const first = runMatch({ ...a, kind, seed: 'ci', hands: 224 });
    const second = runMatch({ ...a, kind, seed: 'ci', hands: 224 });
    assert.equal(bytes(second.values), bytes(first.values), kind);
    assert.deepEqual([second.counts, second.interval], [first.counts, first.interval], kind);
    const other = runMatch({ ...a, kind, seed: 'ci-2', hands: 224 });
    assert.notEqual(bytes(other.values), bytes(first.values), kind);
    assert.deepEqual(Object.keys(first.interval).sort(), ['high', 'low', 'mean', 'n', 'se']);
    assert.equal(first.interval.n, 224);
  }
  // The real match numbers its hands one after another; the check match goes round the seeds.
  const real = runMatch({ ...a, kind: 'real', seed: 'ci', hands: 40, trace: true });
  assert.deepEqual(real.leaves.map(({ handNo }) => handNo), Array.from({ length: 40 }, (_, d) => 1 + d));
  // A match cut into ranges of hands is the same hands.
  for (const kind of MATCH_KINDS) {
    const whole = runMatch({ ...a, kind, seed: 'cut', hands: 96 });
    const parts = [[0, 32], [32, 64]].map(([from, hands]) => runMatch({ ...a, kind, seed: 'cut', hands, from }));
    assert.deepEqual(parts.map((part) => part.from), [0, 32]);
    assert.equal(bytes(Float64Array.from([...parts[0].values, ...parts[1].values])), bytes(whole.values), kind);
    assert.deepEqual(Object.fromEntries(Object.keys(whole.counts).map((name) => [name, parts[0].counts[name] + parts[1].counts[name]])), whole.counts);
  }
  // A board spelled another way the solver takes (`ks` for `Ks`) deals the same hands, the same river cards and the same
  // results: the engine is given the board as the solver reads it.
  const turn = await turnLight();
  const lower = { ...turn, spec: { ...turn.spec, board: turn.spec.board.map((card) => card[0].toLowerCase() + card[1]) } };
  assert.notDeepEqual(lower.spec.board, turn.spec.board);
  for (const kind of MATCH_KINDS) {
    const canonical = runMatch({ ...turn, kind, seed: 'spelled', hands: 64, trace: true });
    const spelled = runMatch({ ...lower, kind, seed: 'spelled', hands: 64, trace: true });
    assert.equal(bytes(spelled.values), bytes(canonical.values), kind);
    assert.deepEqual(spelled.leaves.map((leaf) => leaf.board), canonical.leaves.map((leaf) => leaf.board), kind);
    assert.ok(canonical.leaves.every((leaf) => leaf.board.length === 5 && leaf.board.slice(0, 4).join() === turn.spec.board.join()), kind);
  }
  const late = runMatch({ ...a, kind: 'real', seed: 'ci', hands: 3, from: 37, trace: true });
  assert.deepEqual(late.leaves.map(({ handNo }) => handNo), [38, 39, 40]);
  assert.equal(bytes(late.values), bytes(real.values.subarray(37)));
  // Each hand draws the bot's actions from a key of its own: in a check match, the hands of one seed (d mod K) whose bot
  // holds the same hand do not all act alike at the root, where the bot, out of position, acts first.
  const K = 32;
  const traced = runMatch({ ...a, kind: 'check', seed: 'ci', hands: 224, trace: true });
  const roots = new Map();
  traced.leaves.forEach(({ pair, path }, d) => {
    assert.equal(path[0][0], a.prepared.tree.root.id);
    const key = `${d % K} ${pair[a.side]}`;
    roots.set(key, (roots.get(key) ?? new Set()).add(path[0][1]));
  });
  assert.ok([...roots.values()].some((actions) => actions.size > 1));
});

test('the rounding match differs from the tree\'s only where the policy rounded, and the real match keeps the bot\'s own amounts and counts what left the tree', async () => {
  const a = await riverFitted();
  const paired = runMatch({ ...a, kind: 'paired', seed: 'round', hands: 224 });
  assert.ok(paired.counts.moved > 0, JSON.stringify(paired.counts));
  assert.ok([...paired.values].some((value) => value !== 0));
  assert.equal(paired.counts.unmapped + paired.counts.desync, 0);
  // Its first play is the check match of the same seed, and each hand's share is the second play less the first.
  assert.equal(bytes(paired.parts.tree), bytes(runMatch({ ...a, kind: 'check', seed: 'round', hands: 224 }).values));
  paired.values.forEach((value, d) => assert.equal(value, paired.parts.kept[d] - paired.parts.tree[d]));
  assert.ok(paired.parts.kept.some((value, d) => value !== paired.parts.tree[d]));
  // The real match's bot plays its own amounts. Its first K hands have the check match's keys and hand numbers, and
  // nothing left the tree on them, so the two differ only where the bot's amount was not the tree's.
  const own = runMatch({ ...a, kind: 'real', seed: 'real', hands: 32 });
  const atTree = runMatch({ ...a, kind: 'check', seed: 'real', hands: 32 });
  assert.equal(own.counts.unmapped + own.counts.desync + own.counts.clamped, 0, JSON.stringify(own.counts));
  assert.ok(own.counts.moved > 0);
  assert.ok(own.values.some((value, d) => value !== atTree.values[d]));
  // The light tree has no size left after a raise: the bot's raise there is answered with a call.
  const b = await riverLight();
  const real = runMatch({ ...b, kind: 'real', seed: 'real', hands: 224 });
  assert.ok(real.counts.moved > 0 && real.counts.unmapped > 0, JSON.stringify(real.counts));
  // The hero's answer to a raise with no size is the call the tree takes for it: the tree and the engine stay together.
  assert.equal(real.counts.desync, 0, JSON.stringify(real.counts));
  // On the light tree none of the policy's sizes is within half a small blind of the tree's: a paired match keeps
  // nothing, and its two plays of a hand are one.
  const kept = runMatch({ ...b, kind: 'paired', seed: 'round', hands: 64 });
  assert.equal(kept.counts.moved, 0);
  assert.deepEqual([...new Set(kept.values)], [0]);
});

test('the rounding match keeps a raise exactly half a small blind from the tree\'s', () => {
  // The small blind opens and bets three quarters of the flop. On the river the fitted tree bets 0.66 of 12.5 bb (82,500
  // chips), and the policy's bet is 85,000: half a small blind away. The hero only checks and calls, so that the hand
  // stays on the tree.
  const made = presetSpot({ seated: 6, potType: 'srp', opener: 'SB', defender: 'BB', street: 'river', flopLine: 'bet75-call', turnLine: 'xx', board: RIVER, tree: 'standard' }, chartOf);
  const spec = fittedSpec(normalizeSpec({ ...made.spec, ranges: [{ AA: 1, KQs: 1, QJs: 1, '77': 1 }, { KJs: 1, '99': 1, A9s: 1, T8s: 1 }] }));
  const prepared = prepareSpot(spec);
  assert.deepEqual(prepared.tree.decisions[0].actions.map(({ kind, to }) => [kind, to === null ? null : Math.round(to * CHIPS_PER_BB)]), [['check', null], ['bet', 82_500]]);
  const n = prepared.hands[1].c1.length;
  const strategy = new Map(prepared.tree.decisions.filter((node) => node.player !== 0).map((node) => {
    const a = node.actions.findIndex((action) => action.kind === 'call' || action.kind === 'check');
    const row = new Float64Array(node.actions.length * n);
    for (let i = 0; i < n; i += 1) row[a * n + i] = 1;
    return [node.id, row];
  }));
  const paired = runMatch({ spec, replay: replayOf(made.context), policyId: 'tag-v3', side: 0, prepared, strategy, kind: 'paired', seed: 'half', hands: 32 });
  assert.ok(paired.counts.moved > 0, JSON.stringify(paired.counts));
  // Each hand the bot bets is called for 2,500 chips more or less: a quarter of a big blind won or lost.
  assert.deepEqual([...new Set(paired.values)].sort((x, y) => x - y), [-0.25, 0, 0.25]);
  assert.equal(paired.values.filter((value) => value !== 0).length, paired.counts.moved);
});

/**
 * A pure strategy of the hero's (one action per node and hand, as a best answer is), not an answer to anything: at
 * its k-th node, hand i takes action (7k + 3i + salt) mod the node's actions, or with `last` the node's last action.
 */
function pureStrategy(prepared, side, { salt = 0, last = false } = {}) {
  const n = prepared.hands[1 - side].c1.length;
  return new Map(prepared.tree.decisions.filter((node) => node.player !== side).map((node, k) => {
    const row = new Float64Array(node.actions.length * n);
    for (let i = 0; i < n; i += 1) row[(last ? node.actions.length - 1 : (7 * k + 3 * i + salt) % node.actions.length) * n + i] = 1;
    return [node.id, row];
  }));
}

/**
 * Plays a traced hand of a real match again in the engine, from its root, and checks that each of the bot's actions is
 * the policy's own choice there, drawn as the design draws it (policy seed lab-match:<seed>, epoch <seed>:<d>), and that
 * the hand ends where the match says. Returns how often the hero folded. With `others`, adds to it each catalog persona
 * that would have chosen otherwise at one of the bot's decisions after the tree's last action.
 */
function replayed({ spec, replay, policyId, side, prepared }, seed, d, leaf, others = null) {
  const holes = leaf.pair.map((i, s) => [cardStr(prepared.hands[s].c2[i]), cardStr(prepared.hands[s].c1[i])]);
  const root = replaySpot(spec, replay, { handNo: leaf.handNo, holes, upcoming: leaf.board.slice(spec.board.length) });
  let st = root.state;
  let folds = 0;
  const asked = (snapshot, legal, policy) => {
    const chosen = decide({ snapshot, legal, policy, policySeed: `lab-match:${seed}`, gameEpoch: `${seed}:${d}` });
    return [chosen.action, chosen.action === 'raise' ? chosen.amount : null];
  };
  for (const [x, [pid, action, amount]] of leaf.actions.entries()) {
    const legal = legalFor(st);
    assert.equal(legal.toAct, pid);
    if (pid === root.pids[side]) {
      const snapshot = snapshotDecision(st, pid, null, { blinds: blindsForLevel(st.level, st.config.blinds0), legal });
      const own = asked(snapshot, legal, policyId);
      assert.deepEqual([action, action === 'raise' ? amount : null], own);
      if (others && x >= leaf.path.length) {
        for (const p of EXPLOIT_POLICY_IDS) if (p !== policyId && asked(snapshot, legal, p).join() !== own.join()) others.add(p);
      }
    } else if (action === 'fold') folds += 1;
    st = applyAction(st, pid, action, action === 'raise' ? amount : undefined).state;
  }
  assert.equal(st.hand, null);
  return folds;
}

test('a real match plays on where the tree and the engine part: the bot keeps to its policy, the hero checks or calls, and both are counted', async () => {
  const notLeaf = ({ node }) => node.type !== 'fold' && node.type !== 'showdown';
  // A 3-bet pot's turn whose bot, in position, bets into the hero's tree all-ins short of the engine's: the tree reaches a
  // showdown while the engine plays on to the river.
  const deep = spot({ street: 'turn', tree: 'standard', potType: '3bp', opener: 'CO', defender: 'BTN', flopLine: 'bet75-call',
    ranges: [{ AA: 1, KK: 1, AKs: 1, QJs: 1, '76s': 1, A5s: 1, '22': 1, T9s: 1 }, { KQs: 1, '99': 1, AKs: 1, '76s': 1, JTs: 1, '44': 1, A2s: 1, QTo: 1 }] });
  // A single-raised pot's turn whose hero always takes the tree's last action, a raise the engine cannot always make.
  const srp = spot({ street: 'turn', tree: 'standard',
    ranges: [{ AA: 1, KK: 1, AKs: 1, QJs: 1, '76s': 1, A5s: 1, '22': 1, T9s: 1 }, { KQs: 1, '99': 1, AKs: 1, '76s': 1, JTs: 1, '44': 1, A2s: 1, QTo: 1 }] });
  const cases = [
    { at: deep, policyId: 'maniac-v3', side: 1, salt: 3, seed: 'part' },
    { at: srp, policyId: 'baseline-v3', side: 0, last: true, seed: 'part' },
  ];
  const seen = [];
  for (const { at, policyId, side, salt, last, seed } of cases) {
    const prepared = prepareSpot(at.spec);
    const a = { ...at, policyId, side, prepared, strategy: pureStrategy(prepared, side, { salt, last }) };
    const match = runMatch({ ...a, kind: 'real', seed, hands: 100, trace: true });
    const others = new Set();
    match.leaves.forEach((leaf, d) => {
      // The hero folds where its strategy folds on the tree, and nowhere else.
      const folded = leaf.node.type === 'fold' && leaf.node.folder === 1 - side;
      assert.equal(replayed(a, seed, d, leaf, others), Number(folded), `hand ${d}`);
    });
    const after = match.leaves.reduce((sum, leaf) => sum + leaf.actions.length - leaf.path.length, 0);
    seen.push({ counts: match.counts, ended: match.leaves.filter(notLeaf).length, after, others: [...others].sort() });
  }
  // The first: every hand ends on a leaf of the tree, and each action the engine wanted after it is counted. There the
  // bot asks its own policy: every other persona of the catalog would have chosen otherwise at one of those decisions.
  assert.equal(seen[0].ended, 0);
  assert.ok(seen[0].counts.desync > 0, JSON.stringify(seen[0]));
  assert.equal(seen[0].counts.unmapped, 0);
  assert.equal(seen[0].after, seen[0].counts.desync);
  assert.deepEqual(seen[0].others, EXPLOIT_POLICY_IDS.filter((p) => p !== 'maniac-v3').sort());
  // The second: raises the engine could not make are fitted and counted, and hands the engine ended before the tree did
  // are counted once each.
  assert.ok(seen[1].counts.clamped > 0, JSON.stringify(seen[1]));
  assert.ok(seen[1].ended > 0);
  assert.equal(seen[1].counts.desync, seen[1].ended, JSON.stringify(seen[1]));
});

test('a match at the tree\'s amounts plays a multiple of the seeds, and a match of an unknown kind is none', async () => {
  const a = await riverLight();
  for (const kind of ['check', 'paired']) {
    for (const hands of [31, 33, 0, -32, 32.5, '32']) assert.equal(codeOf(() => runMatch({ ...a, kind, seed: 1, hands })), 'SOLVER_SPEC_INVALID', `${kind} ${hands}`);
    for (const from of [1, 31, -32, 0.5, '0', null]) assert.equal(codeOf(() => runMatch({ ...a, kind, seed: 1, hands: 32, from })), 'SOLVER_SPEC_INVALID', `${kind} from ${from}`);
  }
  assert.equal(runMatch({ ...a, kind: 'real', seed: 1, hands: 31 }).interval.n, 31);
  assert.equal(runMatch({ ...a, kind: 'real', seed: 1, hands: 3, from: 5 }).interval.n, 3);
  assert.equal(codeOf(() => runMatch({ ...a, kind: 'real', seed: 1, hands: 3, from: -1 })), 'SOLVER_SPEC_INVALID');
  for (const kind of ['exact', 'Check', undefined]) assert.equal(codeOf(() => runMatch({ ...a, kind, seed: 1, hands: 32 })), 'SOLVER_SPEC_INVALID');
  const b = await turnLight();
  assert.equal(codeOf(() => runMatch({ ...b, kind: 'check', seed: 1, hands: 3 })), 'SOLVER_SPEC_INVALID');
  assert.equal(runMatch({ ...b, kind: 'check', seed: 1, hands: 2 }).interval.n, 2);
});

test('the real and the rounding match share no dealt hand, and a row whose two do is refused', async () => {
  const keys = new Set(dealKeys('real', 50_000));
  assert.equal(keys.size, 50_000);
  assert.ok(!dealKeys('rounding', 50_000).some((key) => keys.has(key)));
  assert.equal(dealKey('real', 7), dealKeys('real', 8)[7]);
  assert.deepEqual(dealKeys('real', 3, 5), dealKeys('real', 8).slice(5));
  const a = await riverFitted();
  const check = runMatch({ ...a, kind: 'check', seed: 'check', hands: 64 });
  const real = runMatch({ ...a, kind: 'real', seed: 'real', hands: 64 });
  const paired = runMatch({ ...a, kind: 'paired', seed: 'rounding', hands: 64 });
  const row = matchRow({ value: a.value, seValue: 0.01, check, real, paired });
  assert.equal(row.value, a.value);
  for (const part of ['check', 'real', 'paired']) {
    for (const field of ['n', 'mean', 'se', 'low', 'high', 'moved', 'unmapped', 'desync', 'clamped']) assert.equal(typeof row[part][field], 'number', `${part}.${field}`);
  }
  assert.equal(row.check.contains, row.check.low <= a.value && a.value <= row.check.high);
  assert.equal(row.real.gap, real.interval.mean - a.value);
  assert.deepEqual([row.real.gapLow, row.real.gapHigh], [row.real.gap - 1.96 * row.real.gapSe, row.real.gap + 1.96 * row.real.gapSe]);
  assert.equal(row.real.positive, real.interval.low > 0);
  assert.equal(typeof row.explained, 'boolean');
  // The same seed, or a rounding match whose hands run into the real one's: refused; the same seed past them is not.
  assert.equal(codeOf(() => matchRow({ value: a.value, seValue: 0.01, check, real, paired: runMatch({ ...a, kind: 'paired', seed: 'real', hands: 32 }) })), 'SOLVER_INTERNAL');
  assert.equal(codeOf(() => matchRow({ value: a.value, seValue: 0.01, check, real, paired: runMatch({ ...a, kind: 'paired', seed: 'real', hands: 32, from: 32 }) })), 'SOLVER_INTERNAL');
  assert.equal(codeOf(() => matchRow({ value: a.value, seValue: 0.01, check, real, paired: runMatch({ ...a, kind: 'paired', seed: 'real', hands: 32, from: 64 }) })), null);
  // A real match that starts past its seed's first hands is compared from its own start: the same hands are refused,
  // the hands before them are not.
  const part = (seed, from, hands) => ({ seed, from, hands, counts: check.counts, interval: check.interval });
  assert.equal(codeOf(() => matchRow({ value: a.value, seValue: 0.01, check, real: part('same', 64, 32), paired: part('same', 64, 32) })), 'SOLVER_INTERNAL');
  assert.equal(codeOf(() => matchRow({ value: a.value, seValue: 0.01, check, real: part('same', 64, 32), paired: part('same', 0, 32) })), null);
});

test('a row says whether the check interval holds the value, whether the real gain is above zero, and whether the rounding explains the gap', () => {
  const counts = { moved: 0, unmapped: 0, desync: 0, clamped: 0 };
  const match = (seed, mean, se, told = counts) => ({ seed, from: 0, hands: 2, counts: told, interval: { n: 2, mean, se, low: mean - 2 * se, high: mean + 2 * se } });
  // Each part of a row is its own match's interval and counts; the real gap has its interval, the match's and the
  // seeds' errors added in squares.
  const parts = { check: match('check', 1, 0.125, { moved: 1, unmapped: 2, desync: 3, clamped: 4 }), real: match('real', 1.5, 0.375, { moved: 5, unmapped: 6, desync: 7, clamped: 8 }),
    paired: match('paired', 0.25, 0.01, { moved: 9, unmapped: 10, desync: 11, clamped: 12 }) };
  const told = matchRow({ value: 1, seValue: 0.5, ...parts });
  for (const name of ['check', 'real', 'paired']) {
    const { contains, gap, gapSe, gapLow, gapHigh, positive, ...own } = told[name];
    assert.deepEqual(own, { ...parts[name].interval, ...parts[name].counts }, name);
  }
  assert.deepEqual([told.real.gap, told.real.gapSe, told.real.gapLow, told.real.gapHigh], [0.5, 0.625, 0.5 - 1.96 * 0.625, 0.5 + 1.96 * 0.625]);
  const row = (value, { check = match('check', 1, 0.125), real = match('real', 1, 0.125), paired = match('paired', 0, 0.01) } = {}) => (
    matchRow({ value, seValue: 0.01, check, real, paired }));
  // The check interval is [0.75, 1.25]: a value inside it, at either end, above it and below it.
  assert.deepEqual([1, 0.75, 1.25, 1.5, 0.5].map((value) => row(value).check.contains), [true, true, true, false, false]);
  // The real gain is above zero only where its interval's low end is: a mean above zero whose interval reaches below is not.
  assert.equal(row(0, { real: match('real', 0.125, 0.125) }).real.positive, false);
  assert.equal(row(0, { real: match('real', 0.5, 0.125) }).real.positive, true);
  // A gap of 0.5 is explained by a rounding share of 0.5, and not by a share of nothing.
  assert.equal(row(1, { real: match('real', 1.5, 0.01), paired: match('paired', 0.5, 0.01) }).explained, true);
  assert.equal(row(1, { real: match('real', 1.5, 0.01), paired: match('paired', 0, 0.01) }).explained, false);
  // Each match's own error counts: a gap of 0.5 left over is within 1.96 times the root of 0.3² + 0.01² + 0.01², whichever
  // of the two matches the 0.3 is the error of, and not within it with 0.01 on all three.
  assert.equal(row(1, { real: match('real', 1.5, 0.3), paired: match('paired', 0, 0.01) }).explained, true);
  assert.equal(row(1, { real: match('real', 1.5, 0.01), paired: match('paired', 0, 0.3) }).explained, true);
  assert.equal(row(1, { real: match('real', 1.5, 0.01), paired: match('paired', 0, 0.01) }).explained, false);
  // And so does the seeds' error: the same 0.5 is within it when the computed value's error is 0.3.
  assert.equal(matchRow({ value: 1, seValue: 0.3, check: match('check', 1, 0.125), real: match('real', 1.5, 0.01), paired: match('paired', 0, 0.01) }).explained, true);
});

test('a spot as presetSpot gives it plays as its normal form, and each match\'s interval is its hands\' own', async () => {
  const a = await riverShort();
  assert.deepEqual(normalizeSpec(a.raw), a.spec);
  assert.deepEqual([prepareSpot(a.raw).tree.decisions.length, a.prepared.tree.decisions.length], [6, 8]);
  for (const [kind, seed] of [['check', 'check'], ['real', 'real'], ['paired', 'rounding']]) {
    const normal = runMatch({ ...a, kind, seed, hands: 64 });
    const given = runMatch({ ...a, spec: a.raw, kind, seed, hands: 64 });
    assert.equal(bytes(given.values), bytes(normal.values), kind);
    assert.deepEqual(given.counts, normal.counts, kind);
    // The paired match's values are what the rounding adds, nothing on this spot: its two plays are compared too, and
    // its first play is the one that wins and loses.
    if (kind === 'paired') {
      assert.deepEqual([bytes(given.parts.tree), bytes(given.parts.kept)], [bytes(normal.parts.tree), bytes(normal.parts.kept)]);
      assert.ok([...normal.values].every((value) => value === 0));
    }
    // The interval is the mean of the hands' own results, which win and lose, and the error of that mean.
    const values = [...normal.values];
    const played = kind === 'paired' ? [...normal.parts.tree] : values;
    assert.ok(played.some((value) => value < 0) && played.some((value) => value > 0), kind);
    const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
    const se = Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / (values.length - 1) / values.length);
    assert.ok(Math.abs(normal.interval.mean - mean) <= 1e-12 && Math.abs(normal.interval.se - se) <= 1e-12, `${kind}: ${JSON.stringify(normal.interval)} ${mean} ${se}`);
    assert.deepEqual([normal.interval.low, normal.interval.high], [normal.interval.mean - 1.96 * normal.interval.se, normal.interval.mean + 1.96 * normal.interval.se]);
  }
});

test('the fitted tree is the design\'s, a setting of the harness alone', () => {
  assert.deepEqual(JSON.parse(JSON.stringify(FITTED_TREE)), { bet: [0.66], raise: [0.57], maxRaises: 2 });
  assert.ok(Object.isFrozen(FITTED_TREE) && Object.isFrozen(FITTED_TREE.bet) && Object.isFrozen(FITTED_TREE.raise));
  const { spec } = spot({ street: 'river', tree: 'standard', ranges: RIVER_RANGES });
  const fitted = fittedSpec(spec);
  assert.deepEqual(fitted.tree, { ...spec.tree, bet: [0.66], raise: [0.57], maxRaises: 2 });
  assert.deepEqual({ ...fitted, tree: null }, { ...spec, tree: null });
  assert.deepEqual([spec.tree.bet, spec.tree.raise], [[0.33, 0.75], [0.6]]);
  // The tree's other settings are the spot's own.
  const own = normalizeSpec({ ...spec, tree: { ...spec.tree, allInThreshold: 0.5, allInMaxSpr: 4 } });
  assert.deepEqual(fittedSpec(own).tree, { bet: [0.66], raise: [0.57], maxRaises: 2, allInThreshold: 0.5, allInMaxSpr: 4 });
});

test('a tournament spot is not matched: its values are ICM, not the chips the engine pays', () => {
  const made = presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: RIVER, tree: 'light',
    icm: { stacks: [120, 150, 130, 100, 80, 150], payouts: [5000, 3000, 2000] } }, chartOf);
  assert.equal(made.spec.utility.kind, 'icm');
  for (const kind of ['check', 'real', 'paired']) {
    assert.equal(codeOf(() => runMatch({ spec: made.spec, replay: replayOf(made.context), policyId: 'tag-v3', side: 1, strategy: null, kind, seed: 'icm', hands: 32 })), 'SOLVER_SPEC_INVALID', kind);
  }
});
