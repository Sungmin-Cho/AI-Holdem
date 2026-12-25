// A bot's policy as the locked strategy of its side of a lab spot (tools/lab-solver-policy.js): the engine's replay of a
// preset, the conversion checked against an independent walk that asks the policy the way the game loop's caller does
// (tools/policy-player.js distributionFor), what the lock is worth, and that threads, ranges of hands and stops change
// no byte of it.
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Worker } from 'node:worker_threads';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { snapshotDecision } from '../engine/decision.js';
import { applyAction, blindsForLevel, legalFor } from '../engine/hand.js';
import { cardStr } from '../shared/poker-eval.js';
import { distributionFor } from '../tools/policy-player.js';
import {
  CHUNK_HANDS, convertHands, createConversion, engineAction, locksOf, offsetsOf, readReplay, replayOf, replaySpot,
} from '../tools/lab-solver-policy.js';
import { policyById } from '../training/policies/catalog.js';
import { createSolver } from '../training/solver/cfr.js';
import { CHIPS_PER_BB, EXPLOIT_POLICY_IDS, POLICY_CALL_LIMIT, mapEntry, policyCalls, seedPlan, sizeShare, sizeSummary } from '../training/solver/exploit.js';
import { checkStrategy } from '../training/solver/locks.js';
import { positionPairs, presetSpot } from '../training/solver/presets.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { RIVER, TURN, chartOf } from './helpers/solver-kernel-fixtures.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const caught = (run) => { try { run(); } catch (error) { return error; } return null; };
const codeOf = (run) => caught(run)?.code ?? null;
const chips = (bb) => Math.round(bb * CHIPS_PER_BB);
const digest = (cells) => createHash('sha256').update(Buffer.concat(cells.map((block) => Buffer.from(block.buffer)))).digest('hex');

/** A preset spot and its replay; `ranges` narrows the spot's ranges (the policy never sees them) to keep the calls few. */
function preset({ seated = 6, potType = 'srp', opener = 'BTN', defender = 'BB', street, flopLine = 'xx', turnLine = 'xx', tree = 'light', ranges = null }) {
  const made = presetSpot({ seated, potType, opener, defender, street, flopLine, turnLine, board: street === 'river' ? RIVER : TURN, tree }, chartOf);
  return { spec: ranges ? normalizeSpec({ ...made.spec, ranges }) : made.spec, replay: replayOf(made.context), made };
}

// The spots the conversion is checked on. The river's bot out of position depends on the seed (the policy's equity is
// sampled), in position it does not with these ranges; it bets, raises and is raised where the light tree has no size
// left. The 3-bet pot's river (a third of the pot on the flop, three quarters on the turn) leaves a raise short of a
// full one. On the turn the bot in position takes two sizes to the tree's one bet, a seed of it reaches a decision the
// other does not, and river cards block some of its hands.
const RIVER_SPOT = preset({ street: 'river', ranges: [{ AA: 1, KK: 1, QQ: 1, AKs: 1 }, { KQs: 1, QJs: 1, '99': 1, A9s: 1 }] });
const SHORT_SPOT = preset({ potType: '3bp', opener: 'CO', defender: 'BTN', street: 'river', flopLine: 'bet33-call', turnLine: 'bet75-call',
  ranges: [{ AA: 1, KK: 1, '77': 1, AKs: 1 }, { AKs: 1, K9s: 1, '99': 1, QQ: 1, A4s: 1 }] });
const TURN_SPOT = preset({ street: 'turn', ranges: [{ AA: 1, KQs: 1 }, { KK: 1, '98s': 1 }] });
// A 3-bet pot's turn after a flop bet of three quarters: an all-in called on the turn, which the engine runs out to the
// end of the hand while the tree deals a river to its showdown.
const TURN_3BP = preset({ potType: '3bp', opener: 'CO', defender: 'BTN', street: 'turn', flopLine: 'bet75-call',
  ranges: [{ AA: 1, KK: 1, AKs: 1, QJs: 1 }, { KQs: 1, '99': 1, AKs: 1, '76s': 1 }] });
const THREE = preset({ seated: 3, street: 'river', ranges: RIVER_SPOT.spec.ranges.map((range) => ({ ...range })) });
// The turn with the bot out of position on king-ten suited: the two seeds take its earlier decisions with different
// probabilities, and both come to a river decision after two of its own, where they act apart. How the seeds are mixed
// there depends on every earlier probability of the bot, not only on its last one.
const TURN_REACH = preset({ street: 'turn', ranges: [{ KTs: 1 }, { AA: 1, JJ: 1 }] });

/**
 * Walks a spot with the engine beside it, independently of the module's walk: calls visit(node, state, legal, pid) at
 * every decision; at a chance node the engine's last card becomes the tree's card. The tree is the spot's normal form's,
 * the one the solver and the conversion build.
 */
function walkEngine({ spec, replay }, visit, { prune = () => false } = {}) {
  const { tree } = prepareSpot(normalizeSpec(spec));
  const { state, pids } = replaySpot(spec, replay);
  const walk = (node, st, data) => {
    if (node.type === 'fold' || node.type === 'showdown') return;
    if (node.type === 'chance' && !st.hand) {
      if (visit.ended) visit.ended(data);
      return;
    }
    if (node.type === 'chance') {
      node.children.forEach((child, c) => {
        const next = structuredClone(st);
        next.hand.board[next.hand.board.length - 1] = cardStr(node.cards[c]);
        walk(child, next, visit.chance ? visit.chance(node.cards[c], data) : data);
      });
      return;
    }
    const legal = legalFor(st);
    assert.equal(legal.toAct, pids[node.player], 'who acts');
    const below = visit(node, st, legal, legal.toAct, data);
    node.actions.forEach((action, a) => {
      const [kind, amount] = engineAction(node, a);
      if (!prune(below?.[a])) walk(node.children[a], applyAction(st, legal.toAct, kind, amount).state, below ? below[a] : data);
    });
  };
  walk(tree.root, state, null);
}

/**
 * What a conversion should give, computed from the policy as the game loop asks it (distributionFor with the policy's
 * name): per seed, its reach (the product of its own earlier probabilities) and its mapped probabilities; per block and
 * over all, the reach-weighted mixture. Also counts the cases the design names, so that a test can see they were met.
 */
function oracle({ spec, replay }, policyId, side) {
  const prepared = prepareSpot(normalizeSpec(spec));
  const { c1, c2 } = prepared.hands[side];
  const n = c1.length;
  const plan = seedPlan(spec.street);
  const K = plan.seeds;
  const per = K / plan.blocks;
  const expected = new Map();
  const seen = { calls: 0, merged: 0, zeroBlock: 0, oneBlockLater: 0, blocked: 0, shortAllIn: 0, unmapped: 0, mapped: 0, ranOut: 0, earlierMix: 0 };
  // Each raise's size error by node, worked out here from the tree action's chips and the policy's (design §3.3), and
  // each raise that had nowhere to go.
  const errors = new Map();
  const unmappedAt = new Map();
  const errorsOf = (id) => { if (!errors.has(id)) errors.set(id, []); return errors.get(id); };
  const visit = (node, st, legal, pid, data) => {
    const reach = data?.reach ?? new Float64Array(K * n).fill(1);
    const depth = data?.depth ?? 0;
    // Each seed's probability at the bot's last decision only: mixed by it instead of the reach, a later decision would differ.
    const last = data?.last ?? new Float64Array(K * n).fill(1);
    if (node.player !== side) return null;
    const A = node.actions.length;
    const snapshot = snapshotDecision(st, pid, null, { blinds: blindsForLevel(st.level, st.config.blinds0), legal });
    const facts = { currentBet: snapshot.currentBet, potBefore: snapshot.potBefore, callAmount: legal.callAmount, maxRaiseTo: legal.maxRaiseTo };
    const rows = Array.from({ length: plan.blocks + 1 }, () => new Float64Array(A * n));
    const below = Array.from({ length: A }, () => ({ reach: new Float64Array(K * n), depth: depth + 1, last: new Float64Array(K * n) }));
    const sizes = Array.from({ length: A }, () => new Set());
    for (let i = 0; i < n; i += 1) {
      const f = Array.from({ length: K }, () => new Float64Array(A));
      for (let k = 0; k < K; k += 1) {
        if (!(reach[k * n + i] > 0)) continue;
        seen.calls += 1;
        const at = { ...snapshot, holeCards: [cardStr(c2[i]), cardStr(c1[i])], decisionId: `d-${k + 1}-${snapshot.street}-${st.hand.actionIndex}` };
        for (const entry of distributionFor(at, legal, policyId)) {
          const { a, unmapped } = mapEntry(node, entry, facts);
          f[k][a] += entry.frequency;
          if (entry.action !== 'raise') continue;
          if (unmapped) seen.unmapped += 1; else seen.mapped += 1;
          if (unmapped) unmappedAt.set(node.id, (unmappedAt.get(node.id) ?? 0) + 1);
          else {
            const pot = facts.potBefore + facts.callAmount;
            const to = Math.round((node.actions[a].to - node.base) * CHIPS_PER_BB);
            errorsOf(node.id).push((to - facts.currentBet) / pot - (entry.amount - facts.currentBet) / pot);
          }
          if (!unmapped) sizes[a].add(entry.amount);
          if (entry.amount === legal.maxRaiseTo && legal.minRaiseTo > legal.maxRaiseTo) seen.shortAllIn += 1;
        }
        const sum = f[k].reduce((x, y) => x + y, 0);
        for (let a = 0; a < A; a += 1) { f[k][a] /= sum; below[a].reach[k * n + i] = reach[k * n + i] * f[k][a]; below[a].last[k * n + i] = f[k][a]; }
      }
      const mix = (from, to, row) => {
        let total = 0;
        const w = new Float64Array(A);
        for (let k = from; k < to; k += 1) { total += reach[k * n + i]; for (let a = 0; a < A; a += 1) w[a] += reach[k * n + i] * f[k][a]; }
        for (let a = 0; a < A; a += 1) row[a * n + i] = total > 0 ? w[a] / total : Number(a === 0);
        // A decision whose seeds the bot's earlier decisions weigh, not its last one alone (design §3.1: the product).
        let lastTotal = 0;
        const v = new Float64Array(A);
        for (let k = from; k < to; k += 1) { if (!(reach[k * n + i] > 0)) continue; lastTotal += last[k * n + i]; for (let a = 0; a < A; a += 1) v[a] += last[k * n + i] * f[k][a]; }
        if (total > 0 && v.some((x, a) => Math.abs(x / lastTotal - row[a * n + i]) > 1e-9)) seen.earlierMix += 1;
        return total > 0;
      };
      const all = mix(0, K, rows[0]);
      const blocks = Array.from({ length: plan.blocks }, (_, b) => mix(b * per, (b + 1) * per, rows[1 + b]));
      if (all && blocks.includes(false)) seen.zeroBlock += 1;
      if (depth > 0 && blocks.filter(Boolean).length === 1) seen.oneBlockLater += 1;
    }
    // Two sizes the policy chose here (for two hands or seeds) that became one action of the tree.
    seen.merged += sizes.filter((amounts) => amounts.size > 1).length;
    expected.set(node.id, rows);
    return below;
  };
  visit.ended = (data) => { if (data?.reach.some((r) => r > 0)) seen.ranOut += 1; };
  visit.chance = (card, data) => {
    if (!data) return data;
    const reach = Float64Array.from(data.reach);
    for (let i = 0; i < n; i += 1) {
      if (c1[i] !== card && c2[i] !== card) continue;
      for (let k = 0; k < K; k += 1) { if (reach[k * n + i] > 0) seen.blocked += 1; reach[k * n + i] = 0; }
    }
    return { ...data, reach };
  };
  walkEngine({ spec, replay }, visit);
  const ids = [...new Set([...errors.keys(), ...unmappedAt.keys()])].sort((x, y) => x - y);
  const sizes = {
    ...sizeSummary([...errors.values()].flat(), [...unmappedAt.values()].reduce((x, y) => x + y, 0)),
    nodes: ids.map((node) => ({ node, ...sizeSummary(errors.get(node) ?? [], unmappedAt.get(node) ?? 0) })),
  };
  return { prepared, n, plan, expected, seen, sizes };
}

/** A finished conversion, run once; its result and the workers ended. */
async function converted(spot, policyId, side, options = {}) {
  const conversion = createConversion({ spec: spot.spec, replay: spot.replay, policyId, side, ...options });
  try {
    for (let runs = 0; ; runs += 1) {
      // A run that ends at once without the workers would loop here without end: that is a failure, not a hang.
      if (runs > 100_000) throw new Error('runs that never end');
      const { finished } = await conversion.run(options.units ? { units: options.units } : {});
      if (finished) return { ...conversion.result(), runs };
      if (options.onPause) options.onPause(conversion);
    }
  } finally {
    await conversion.close();
  }
}

const memo = new Map();
const convertedOnce = (name, spot, policyId, side) => {
  const key = `${name}|${policyId}|${side}`;
  if (!memo.has(key)) memo.set(key, converted(spot, policyId, side, { workers: 3 }));
  return memo.get(key);
};

test('the engine replays a preset to its spot: the pot, both stacks, and the player out of position to act', () => {
  let replays = 0;
  for (const seated of [3, 6, 9]) {
    for (const potType of ['srp', '3bp']) {
      for (const { opener, defender } of positionPairs(seated).filter((_, k, all) => k === 0 || k === all.length - 1)) {
        for (const [street, flopLine, turnLine] of [['turn', 'bet33-call', 'xx'], ['river', 'xx', 'bet75-call'], ['river', 'bet75-call', 'bet33-call']]) {
          const { spec, replay } = preset({ seated, potType, opener, defender, street, flopLine, turnLine });
          const { state, pids } = replaySpot(spec, replay);
          assert.equal(Object.values(state.hand.contribs).reduce((x, y) => x + y, 0), chips(spec.pot));
          assert.deepEqual(pids.map((pid) => state.seats.find((seat) => seat.playerId === pid).stack), [chips(spec.stack), chips(spec.stack)]);
          assert.equal(legalFor(state).toAct, pids[0]);
          assert.deepEqual(state.hand.board, spec.board);
          replays += 1;
        }
      }
    }
  }
  assert.equal(replays, 36);
  // A flop bet of a third of 5.5 bb is 18,150 chips into the pot from each of the two.
  const { spec, replay } = preset({ street: 'turn', flopLine: 'bet33-call' });
  const { state, pids } = replaySpot(spec, replay);
  const flop = state.hand.actions.filter((action) => action.street === 'flop');
  assert.deepEqual(flop.map(({ playerId, action, amount }) => [pids.indexOf(playerId), action, amount]), [[0, 'check', 0], [1, 'raise', 18150], [0, 'call', 18150]]);
  assert.equal(state.seats.find((seat) => seat.playerId === pids[0]).stack, 956850);
  // In a single-raised pot the opener bets the line, also out of position: the cutoff opens, the button calls, and the
  // cutoff bets a third of 6.5 bb on the flop. The button's call is the hand's eighth action, so the bot's first decision
  // id (its seed) is d-1-turn-8.
  const led = preset({ opener: 'CO', defender: 'BTN', street: 'turn', flopLine: 'bet33-call' });
  const ledRoot = replaySpot(led.spec, led.replay);
  assert.deepEqual(ledRoot.state.hand.actions.filter((action) => action.street === 'flop').map(({ playerId, action, amount }) => [ledRoot.pids.indexOf(playerId), action, amount]),
    [[0, 'raise', 21450], [1, 'call', 21450]]);
  assert.equal(snapshotDecision(ledRoot.state, ledRoot.pids[0], null, { blinds: blindsForLevel(ledRoot.state.level, ledRoot.state.config.blinds0), legal: legalFor(ledRoot.state) }).decisionId,
    'd-1-turn-8');
  // In a 3-bet pot the 3-bettor is the aggressor: the cutoff opens to 2.5 bb, the button 3-bets to 8.5 bb, and after
  // the cutoff's call the button bets three quarters of the flop's 18.5 bb from in position.
  const threeBet = replaySpot(TURN_3BP.spec, TURN_3BP.replay);
  const played = threeBet.state.hand.actions.filter((action) => action.action !== 'fold');
  assert.deepEqual(played.map(({ playerId, street, action, amount }) => [threeBet.pids.indexOf(playerId), street, action, amount]),
    [[0, 'preflop', 'raise', 25000], [1, 'preflop', 'raise', 85000], [0, 'preflop', 'call', 60000], [0, 'flop', 'check', 0], [1, 'flop', 'raise', 138750], [0, 'flop', 'call', 138750]]);
  // Out of position as well: the button opens, the big blind 3-bets to 8.5 bb and, after the call, bets a third of the
  // flop's 17.5 bb first; the bot's first decision id is d-1-turn-9.
  const oop = preset({ potType: '3bp', street: 'turn', flopLine: 'bet33-call' });
  const oopRoot = replaySpot(oop.spec, oop.replay);
  assert.deepEqual(oopRoot.state.hand.actions.filter((action) => action.action !== 'fold').map(({ playerId, street, action, amount }) => [oopRoot.pids.indexOf(playerId), street, action, amount]),
    [[1, 'preflop', 'raise', 25000], [0, 'preflop', 'raise', 85000], [1, 'preflop', 'call', 60000], [0, 'flop', 'raise', 57750], [1, 'flop', 'call', 57750]]);
  assert.equal(snapshotDecision(oopRoot.state, oopRoot.pids[0], null, { blinds: blindsForLevel(oopRoot.state.level, oopRoot.state.config.blinds0), legal: legalFor(oopRoot.state) }).decisionId,
    'd-1-turn-9');
  // The hole cards asked for are the ones each player holds, in the order given.
  const dealt = replaySpot(TURN_SPOT.spec, TURN_SPOT.replay, { holes: [['Qh', 'Jh'], ['3c', '2d']] });
  assert.deepEqual(dealt.pids.map((pid) => dealt.state.hand.holes[pid]), [['Qh', 'Jh'], ['3c', '2d']]);
  // Three and six seats make the same spot, but the bot's decision ids are not the same.
  assert.deepEqual(THREE.spec, RIVER_SPOT.spec);
  const ids = [THREE, RIVER_SPOT].map(({ spec: s, replay: r }) => {
    const root = replaySpot(s, r);
    return snapshotDecision(root.state, root.pids[0], null, { blinds: blindsForLevel(root.state.level, root.state.config.blinds0), legal: legalFor(root.state) }).decisionId;
  });
  assert.deepEqual(ids, ['d-1-river-7', 'd-1-river-10']);
  // The hand's number is the one asked for.
  assert.equal(replaySpot(spec, replay, { handNo: 17 }).state.handNo, 17);
  // A board spelled another way the solver takes (`ks` for `Ks`) is the same board to the engine, and the deck holds every
  // card once: the holes, the board and the cards left.
  const lower = { ...RIVER_SPOT.spec, board: RIVER_SPOT.spec.board.map((card) => card[0].toLowerCase() + card[1]) };
  assert.notDeepEqual(lower.board, RIVER_SPOT.spec.board);
  const read = replaySpot(lower, RIVER_SPOT.replay).state;
  assert.deepEqual(read.hand.board, RIVER_SPOT.spec.board);
  const cards = [...Object.values(read.hand.holes).flat(), ...read.hand.board, ...read.hand.deck];
  assert.deepEqual([cards.length, new Set(cards).size], [52, 52]);
});

test('a replay is the closed form or nothing, and one that is not the spot is a fault', () => {
  const { spec, replay } = RIVER_SPOT;
  assert.deepEqual(readReplay(replay), { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', lines: ['xx', 'xx'] });
  const copy = readReplay(replay);
  copy.lines.push('xx');
  assert.deepEqual(replay.lines, ['xx', 'xx']);
  for (const bad of [null, [], 'replay', { ...replay, extra: 1 }, { ...replay, seated: 2 }, { ...replay, seated: '6' }, { ...replay, potType: '4bp' },
    { ...replay, opener: 'BB' }, { ...replay, opener: 'XX' }, { ...replay, lines: ['xx', 'bet50-call'] }, { ...replay, lines: [] }, { ...replay, lines: 'xx' },
    { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' }]) {
    assert.equal(codeOf(() => readReplay(bad)), 'SOLVER_SPEC_INVALID', JSON.stringify(bad));
  }
  assert.equal(codeOf(() => replaySpot(spec, { ...replay, lines: ['xx'] })), 'SOLVER_SPEC_INVALID');
  // The engine's root is compared with the spot: a pot, a stack or a player that differ is the replay's fault.
  assert.equal(codeOf(() => replaySpot({ ...spec, pot: spec.pot + 1e-4 }, replay)), 'SOLVER_INTERNAL');
  assert.equal(codeOf(() => replaySpot({ ...spec, stack: spec.stack - 1e-4 }, replay)), 'SOLVER_INTERNAL');
  assert.equal(codeOf(() => replaySpot(spec, { ...replay, lines: ['bet33-call', 'xx'] })), 'SOLVER_INTERNAL');
  assert.equal(codeOf(() => replaySpot(spec, { ...replay, potType: '3bp' })), 'SOLVER_INTERNAL');
  // Another line to the same numbers is the same spot, with other decision ids: the cutoff opens where the button did.
  assert.equal(replaySpot(spec, { ...replay, opener: 'CO' }).pids.length, 2);
  assert.equal(codeOf(() => replaySpot(spec, replay, { holes: [['As', 'Ad'], ['Ks', 'Kd']] })), 'SOLVER_INTERNAL');
});

test('at every decision the engine and the tree agree: who acts, every action is legal, a size is the same share of the pot', () => {
  let sized = 0;
  for (const spot of [preset({ street: 'river', tree: 'standard' }), preset({ street: 'river', tree: 'big', flopLine: 'bet33-call', turnLine: 'bet75-call' }), TURN_SPOT, SHORT_SPOT, TURN_3BP]) {
    walkEngine(spot, (node, st, legal, pid) => {
      const snapshot = snapshotDecision(st, pid, null, { blinds: blindsForLevel(st.level, st.config.blinds0), legal });
      const facts = { currentBet: snapshot.currentBet, potBefore: snapshot.potBefore, callAmount: legal.callAmount };
      node.actions.forEach((action, a) => {
        if (action.to === null || action.kind === 'call') return;
        const [, amount] = engineAction(node, a);
        const counted = (action.to - node.commit[1 - node.player]) / (node.pot + node.toCall);
        assert.ok(Math.abs(sizeShare(amount, facts) - counted) <= 5e-16 * Math.max(1, counted), `${node.id} ${action.kind}`);
        if (action.kind === 'allin') assert.equal(amount, legal.maxRaiseTo);
        sized += 1;
      });
      return null;
    }, { prune: () => false });
  }
  assert.ok(sized > 1000, String(sized));
});

test('a conversion is the policy\'s own, asked as the game loop asks it, for every persona, mixed by each seed\'s reach', async () => {
  const seen = { calls: 0, merged: 0, zeroBlock: 0, oneBlockLater: 0, blocked: 0, shortAllIn: 0, unmapped: 0, mapped: 0, ranOut: 0, earlierMix: 0 };
  const cases = [
    ...EXPLOIT_POLICY_IDS.map((policyId) => ['river', RIVER_SPOT, policyId, 0]),
    ['river', RIVER_SPOT, 'tag-v3', 1], ['three', THREE, 'tag-v3', 0], ['short', SHORT_SPOT, 'maniac-v3', 1], ['turn', TURN_SPOT, 'lag-v3', 1],
    ['allin', TURN_3BP, 'maniac-v3', 0], ['allin', TURN_3BP, 'maniac-v3', 1], ['reach', TURN_REACH, 'maniac-v3', 0],
  ];
  const differs = [];
  const sized = [];
  for (const [name, spot, policyId, side] of cases) {
    const want = oracle(spot, policyId, side);
    const got = await convertedOnce(name, spot, policyId, side);
    assert.equal(got.calls, want.seen.calls, `${name} ${policyId} calls`);
    assert.equal(got.sizes.unmapped, want.seen.unmapped, `${name} ${policyId}`);
    assert.equal(got.sizes.mapped, want.seen.mapped, `${name} ${policyId}`);
    // The size errors themselves, for the spot and node by node (a raise moved by nothing has an error of 0).
    assert.deepEqual(got.sizes, want.sizes, `${name} ${policyId} sizes`);
    if (want.seen.mapped) sized.push(want.sizes);
    const { offsets } = offsetsOf(want.prepared.tree, side, want.n);
    assert.deepEqual([...got.offsets], [...offsets]);
    for (const node of want.prepared.tree.decisions) {
      if (node.player !== side) continue;
      const rows = want.expected.get(node.id) ?? null;
      got.cells.forEach((cells, b) => {
        const lock = cells.subarray(got.offsets[node.id], got.offsets[node.id] + node.actions.length * want.n);
        checkStrategy(lock, node.actions.length, want.n);
        // A decision the walk never came to with any hand of the bot: every hand takes the first action.
        const row = rows ? rows[b] : Float64Array.from({ length: lock.length }, (_, x) => Number(x < want.n));
        for (let x = 0; x < lock.length; x += 1) assert.ok(Math.abs(lock[x] - row[x]) <= 1e-12, `${name} ${policyId} ${node.id} block ${b} cell ${x}: ${lock[x]} ${row[x]}`);
      });
    }
    for (const key of Object.keys(seen)) seen[key] += want.seen[key];
    differs.push(digest(got.cells));
  }
  // The seven personas convert to seven different locks; three seats and six are not the same bot either (the decision
  // ids, so the seeds, differ).
  assert.equal(new Set(differs.slice(0, 7)).size, 7);
  assert.notEqual(differs[8], differs[1]);
  // The cases the design names were met: a raise moved to a size and one that had nowhere to go, two sizes that became
  // one action, an all-in short of a full raise, a block no seed of which brought a hand that others did, a later
  // decision only one block came to, a hand a river card blocked, an all-in the engine ran out on the turn, a later
  // decision whose seeds are weighed by all of the bot's earlier probabilities, not by its last one alone.
  for (const key of Object.keys(seen)) assert.ok(seen[key] > 0, `${key}: ${JSON.stringify(seen)}`);
  // Some raises were moved by a size, and on more than one node of a conversion.
  assert.ok(sized.some((sizes) => sizes.nodes.filter((node) => node.max > 0).length > 1), JSON.stringify(sized));
});

test('the lock is worth what the bot is worth: a strategy against it earns the mean of what it earns against each block', async () => {
  for (const [name, spot, policyId, side] of [['river', RIVER_SPOT, 'tag-v3', 0], ['turn', TURN_SPOT, 'lag-v3', 1], ['short', SHORT_SPOT, 'maniac-v3', 1]]) {
    const got = await convertedOnce(name, spot, policyId, side);
    const { tree, board, hands } = prepareSpot(spot.spec);
    const hero = 1 - side;
    const n = hands[side].c1.length;
    const m = hands[hero].c1.length;
    const fixed = (pick) => new Map(tree.decisions.filter((node) => node.player === hero).map((node) => {
      const strategy = new Float64Array(node.actions.length * m);
      for (let i = 0; i < m; i += 1) for (let a = 0; a < node.actions.length; a += 1) strategy[a * m + i] = pick(node, a, i);
      return [node, strategy];
    }));
    // A strategy that learned against the whole lock for a few iterations.
    const learner = createSolver({ tree, board, hands, locks: locksOf(tree, got.offsets, got.cells[0], n) });
    for (let t = 0; t < 30; t += 1) learner.iterate();
    const trained = new Map(tree.decisions.filter((node) => node.player === hero).map((node) => [node, learner.averageStrategy(node)]));
    for (const [what, heroLocks] of [['uniform', fixed((node) => 1 / node.actions.length)], ['first', fixed((node, a) => Number(a === 0))], ['trained', trained]]) {
      const value = (cells) => createSolver({ tree, board, hands, locks: new Map([...heroLocks, ...locksOf(tree, got.offsets, cells, n)]) }).gameValue(hero);
      const all = value(got.cells[0]);
      const blocks = got.cells.slice(1).map(value);
      const mean = blocks.reduce((x, y) => x + y, 0) / blocks.length;
      assert.ok(Math.abs(all - mean) <= 1e-12 * (1 + Math.abs(all)), `${name} ${what}: ${all} ${mean}`);
      // Out of position on the river the seeds matter, so the blocks are not one value counted four times.
      if (name === 'river' && what === 'uniform') assert.ok(new Set(blocks).size > 2, `${name} ${what}: ${blocks}`);
    }
  }
});

test('a spec as presetSpot gives it is converted in its normal form: the same tree, lock and sizes', async () => {
  // presetSpot's spec has no all-in settings of its tree: read as it is, the 3-bet pot's river is another tree (six
  // decisions on the light tree, not eight), where the policy's all-ins would become bets.
  const raw = { ...SHORT_SPOT.made.spec, ranges: SHORT_SPOT.spec.ranges };
  assert.deepEqual(normalizeSpec(raw), SHORT_SPOT.spec);
  assert.deepEqual([prepareSpot(raw).tree.decisions.length, prepareSpot(SHORT_SPOT.spec).tree.decisions.length], [6, 8]);
  const got = await converted({ spec: raw, replay: SHORT_SPOT.replay }, 'maniac-v3', 1, { workers: 2 });
  const want = await convertedOnce('short', SHORT_SPOT, 'maniac-v3', 1);
  assert.equal(digest(got.cells), digest(want.cells));
  assert.deepEqual([[...got.offsets], got.length, got.calls, got.sizes], [[...want.offsets], want.length, want.calls, want.sizes]);
  // The preset's own ranges on the standard tree (ten decisions as it is, eight in its normal form): laid out the same.
  const whole = presetSpot({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN', street: 'river', flopLine: 'bet33-call', turnLine: 'bet75-call', board: RIVER, tree: 'standard' }, chartOf);
  assert.deepEqual([prepareSpot(whole.spec).tree.decisions.length, prepareSpot(normalizeSpec(whole.spec)).tree.decisions.length], [10, 8]);
  const layouts = [];
  for (const spec of [whole.spec, normalizeSpec(whole.spec)]) {
    const conversion = createConversion({ spec, replay: replayOf(whole.context), policyId: 'maniac-v3', side: 1 });
    layouts.push([[...conversion.offsets], conversion.length]);
    await conversion.close();
  }
  assert.deepEqual(layouts[0], layouts[1]);
});

test('threads, ranges of hands and stops change no byte of a conversion', async () => {
  // The turn: three threads that take three hands at a time and stop after every unit.
  const turn = await convertedOnce('turn', TURN_SPOT, 'lag-v3', 1);
  const n = prepareSpot(TURN_SPOT.spec).hands[1].c1.length;
  assert.ok(n > 3 && n <= CHUNK_HANDS, String(n));
  let stops = 0;
  const unit = await converted(TURN_SPOT, 'lag-v3', 1, { workers: 3, chunk: 3, units: 1, onPause: () => { stops += 1; } });
  assert.ok(stops > 100, String(stops));
  assert.equal(digest(unit.cells), digest(turn.cells));
  assert.deepEqual([unit.calls, unit.sizes], [turn.calls, turn.sizes]);
  // One worker, a hand at a time: `units` is what each run does, also when a range of hands ends inside a run. With one
  // unit a run, the runs before the last count the units; with two, half as many.
  const ones = await converted(TURN_SPOT, 'lag-v3', 1, { workers: 1, chunk: 1, units: 1 });
  const twos = await converted(TURN_SPOT, 'lag-v3', 1, { workers: 1, chunk: 1, units: 2 });
  assert.ok(ones.runs > 2 * n, String(ones.runs));
  assert.equal(twos.runs, Math.floor(ones.runs / 2));
  for (const other of [ones, twos]) assert.equal(digest(other.cells), digest(turn.cells));
  // The river: three threads of two hands each, and a stop asked for while the workers run, which holds them between
  // two units; the next run goes on from there.
  const river = await convertedOnce('river', RIVER_SPOT, 'tag-v3', 0);
  const spread = await converted(RIVER_SPOT, 'tag-v3', 0, { workers: 3, chunk: 2 });
  const conversion = createConversion({ spec: RIVER_SPOT.spec, replay: RIVER_SPOT.replay, policyId: 'tag-v3', side: 0, workers: 2, chunk: 1 });
  let held = 0;
  try {
    for (let finished = false; !finished;) {
      const running = conversion.run();
      // One run at a time: another while this one goes is refused, and this one goes on.
      if (held === 0) await assert.rejects(conversion.run(), (error) => error.code === 'SOLVER_INTERNAL' && /once at a time/.test(error.message));
      if (held < 5) setImmediate(() => conversion.stop());
      ({ finished } = await running);
      if (finished) break;
      held += 1;
      assert.throws(() => conversion.result(), (error) => error.code === 'SOLVER_INTERNAL');
    }
    assert.ok(held > 0);
    const stopped = conversion.result();
    for (const other of [spread, stopped]) {
      assert.equal(digest(other.cells), digest(river.cells));
      assert.deepEqual([other.calls, other.sizes], [river.calls, river.sizes]);
    }
  } finally {
    await conversion.close();
  }
});

test('a walk whose engine is not the tree\'s is a fault: who acts, or an all-in of another size', () => {
  const walk = (spot, side, change, graft = () => {}) => {
    const prepared = prepareSpot(spot.spec);
    graft(prepared.tree);
    const root = replaySpot(spot.spec, spot.replay);
    change(root);
    const plan = seedPlan(spot.spec.street);
    const n = prepared.hands[side].c1.length;
    const { offsets, length } = offsetsOf(prepared.tree, side, n);
    const cells = Array.from({ length: plan.blocks + 1 }, () => new Float64Array(length));
    const tally = { calls: 0, errors: [], at: [], unmapped: [] };
    return caught(() => { for (const unit of convertHands({ prepared, root, side, plan, config: policyById('maniac-v3'), offsets, cells, from: 0, to: n }, tally)) void unit; });
  };
  assert.equal(walk(SHORT_SPOT, 1, () => {}), null);
  assert.equal(walk(SHORT_SPOT, 1, (root) => root.pids.reverse())?.code, 'SOLVER_INTERNAL');
  // A chip more behind the bot: the tree's all-in is no longer the engine's.
  const more = walk(SHORT_SPOT, 1, (root) => { root.state.seats.find((seat) => seat.playerId === root.pids[1]).stack += 1; });
  assert.equal(more?.code, 'SOLVER_INTERNAL');
  assert.match(more.message, /all-in/);
  // An all-in called on the turn ends the engine's hand. A tree that goes on to a decision after it (here every such
  // chance node is given a river decision of the bot) is not the engine's.
  assert.equal(walk(TURN_3BP, 1, () => {}), null);
  const below = (node) => node.type === 'decision' || (node.type === 'chance' && node.children.some(below));
  let grafted = 0;
  const ended = walk(TURN_3BP, 1, () => {}, (tree) => {
    const river = tree.decisions.find((node) => node.player === 1 && node.street === 'river');
    const visit = (node) => {
      if (node.type === 'chance' && !below(node)) { node.children[0] = river; grafted += 1; return; }
      for (const child of node.children ?? []) visit(child);
    };
    visit(tree.root);
  });
  assert.ok(grafted > 0);
  assert.equal(ended?.code, 'SOLVER_INTERNAL');
  assert.match(ended.message, /ended a hand/);
});

test('what is not a conversion is refused before any worker starts', async () => {
  // Every worker started is ended at the end, also when a refusal fails to come and a conversion is left running.
  const threads = [];
  const createWorker = (workerData) => { const thread = new Worker(new URL('../tools/lab-solver-policy.js', import.meta.url), { workerData }); threads.push(thread); return thread; };
  try {
    const start = (fields) => caught(() => createConversion({ spec: RIVER_SPOT.spec, replay: RIVER_SPOT.replay, policyId: 'tag-v3', side: 1, createWorker, ...fields }));
    for (const policyId of ['tag-v2', 'baseline-v1', 'SelfMirror', 'toString', undefined]) assert.equal(start({ policyId })?.code, 'SOLVER_SPEC_INVALID', String(policyId));
    for (const side of [2, -1, '1', null]) assert.equal(start({ side })?.code, 'SOLVER_SPEC_INVALID', String(side));
    assert.equal(start({ replay: { ...RIVER_SPOT.replay, seated: 10 } })?.code, 'SOLVER_SPEC_INVALID');
    assert.equal(start({ spec: { ...RIVER_SPOT.spec, pot: RIVER_SPOT.spec.pot + 1 } })?.code, 'SOLVER_INTERNAL');
    // The lab's flop presets are solved, not converted: a flop spot is refused as it is, and with its replay.
    const flop = presetSpot({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: RIVER.slice(0, 3) }, chartOf);
    assert.equal(start({ spec: flop.spec, replay: replayOf(flop.context) })?.code, 'SOLVER_SPEC_INVALID');
    // A tournament spot is worth ICM, not chips: refused, though its pot and both stacks are the replay's (its chip twin
    // replays). Another depth, or an ante, is not the replay's table: its root is refused.
    const river = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: RIVER, tree: 'light' };
    const tournament = presetSpot({ ...river, icm: { stacks: [120, 150, 130, 100, 80, 150], payouts: [5000, 3000, 2000] } }, chartOf);
    assert.equal(tournament.spec.utility.kind, 'icm');
    const chipTwin = { ...tournament.spec };
    delete chipTwin.utility;
    assert.equal(replaySpot(chipTwin, replayOf(tournament.context)).state.hand.street, 'river');
    assert.equal(start({ spec: tournament.spec, replay: replayOf(tournament.context) })?.code, 'SOLVER_SPEC_INVALID');
    assert.equal(codeOf(() => replaySpot(tournament.spec, replayOf(tournament.context))), 'SOLVER_SPEC_INVALID');
    for (const other of [{ depth: 40 }, { ante: 'bb' }]) {
      const made = presetSpot({ ...river, ...other }, chartOf);
      assert.equal(start({ spec: made.spec, replay: replayOf(made.context) })?.code, 'SOLVER_INTERNAL', JSON.stringify(other));
    }
    // A whole turn of the standard tree asks the policy more often than the limit allows.
    const big = preset({ street: 'turn', tree: 'standard' });
    const prepared = prepareSpot(big.spec);
    assert.ok(policyCalls(prepared, 1, 2) > POLICY_CALL_LIMIT);
    assert.equal(start({ spec: big.spec, replay: big.replay, side: 1 })?.code, 'SOLVER_TOO_LARGE');
    assert.equal(threads.length, 0);
    // The same tree with a few hands is under it, and starts its worker.
    const small = preset({ street: 'turn', tree: 'standard', ranges: [{ AA: 1 }, { KK: 1, QQ: 1 }] });
    const conversion = createConversion({ spec: small.spec, replay: small.replay, policyId: 'tag-v3', side: 1, createWorker });
    await conversion.close();
    assert.equal(threads.length, 1);
  } finally {
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
});

test('a worker that fails fails its conversion, which says so again on the next run, and close ends every worker', async () => {
  const exits = [];
  const threads = [];
  const createWorker = (workerData) => {
    const worker = new Worker(new URL('../tools/lab-solver-policy.js', import.meta.url), { workerData: exits.length ? { ...workerData, policyId: 'tag-v2' } : workerData });
    exits.push(new Promise((resolve) => { worker.once('exit', resolve); }));
    threads.push(worker);
    return worker;
  };
  const conversion = createConversion({ spec: RIVER_SPOT.spec, replay: RIVER_SPOT.replay, policyId: 'tag-v3', side: 1, workers: 2, chunk: 2, createWorker });
  try {
    assert.equal(exits.length, 2);
    let failure = null;
    await assert.rejects(conversion.run(), (error) => { failure = error; return error.code === 'SOLVER_SPEC_INVALID' || /policy/.test(error.message); });
    // The next run starts nothing: it is refused at once with the same failure.
    const again = conversion.run().then(() => 'finished', (error) => error);
    assert.equal(await Promise.race([again, new Promise((resolve) => { setImmediate(() => resolve('pending')); })]), failure);
    // close() resolves when every worker has exited (a bounded wait, so that a worker left running fails this test).
    let timer = null;
    const closed = await Promise.race([conversion.close().then(() => true), new Promise((resolve) => { timer = setTimeout(() => resolve(false), 20_000); })]);
    clearTimeout(timer);
    assert.ok(closed, 'close ends every worker');
    await Promise.all(exits);
  } finally {
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
});

// A worker thread's stand-in: it records what it is told and says only what the test makes it say.
class FakeWorker extends EventEmitter {
  constructor() { super(); this.posts = []; this.ended = false; }
  postMessage(message) { this.posts.push(message); }
  terminate() { this.ended = true; setImmediate(() => this.emit('exit', 1)); return Promise.resolve(1); }
}
const settled = (promise) => Promise.race([promise.then(() => 'resolved', (error) => error), new Promise((resolve) => { setImmediate(() => setImmediate(() => resolve('pending'))); })]);

test('a failure is final: a part a worker finishes after it is no result, no worker is given more, and a worker that ends mid-run fails it', async () => {
  const n = prepareSpot(RIVER_SPOT.spec).hands[1].c1.length;
  const start = (workers, make = () => new FakeWorker()) => {
    const threads = [];
    const conversion = createConversion({ spec: RIVER_SPOT.spec, replay: RIVER_SPOT.replay, policyId: 'tag-v3', side: 1, workers, chunk: Math.ceil(n / 3),
      createWorker: () => { const thread = make(threads.length); threads.push(thread); return thread; } });
    return { conversion, threads };
  };
  const part = (task) => ({ type: 'done', task, used: 1, calls: 1, errors: new Float64Array([0.25]), at: new Int32Array([0]), unmapped: new Int32Array(0) });

  // Three ranges of hands on two workers: the second fails while the first works on. The first's part, finished after
  // the failure, is not counted, the first is given no other range, and result() says what failed.
  const { conversion, threads } = start(2);
  const run = conversion.run();
  assert.deepEqual(threads.map((thread) => thread.posts.map((message) => message.type)), [['task'], ['task']]);
  const failure = new Error('a worker that could not start');
  threads[1].emit('error', failure);
  assert.equal(await settled(run), failure);
  threads[0].emit('message', part(threads[0].posts[0].task));
  assert.equal(threads[0].posts.length, 1);
  // The first failure is the one that stands: another after it changes nothing.
  threads[0].emit('error', new Error('a later one'));
  // Nor is any worker given more when how many convert at once changes after it.
  conversion.setActive(2);
  assert.deepEqual(threads.map((thread) => thread.posts.length), [1, 1]);
  assert.equal(caught(() => conversion.result()), failure);
  assert.equal(await settled(conversion.run()), failure);
  await conversion.close();

  // The limits each worker runs with are its thread's own.
  const limited = start(2, (k) => Object.assign(new FakeWorker(), { resourceLimits: { maxOldGenerationSizeMb: 10 + k } }));
  assert.deepEqual(limited.conversion.limits(), [{ maxOldGenerationSizeMb: 10 }, { maxOldGenerationSizeMb: 11 }]);
  await limited.conversion.close();

  // The same ranges with no failure: every part counted, and the result is given.
  const fine = start(2);
  const finished = fine.conversion.run();
  assert.deepEqual(fine.threads.map((thread) => thread.posts.map((message) => message.task)), [[0], [1]]);
  fine.threads[0].emit('message', part(0));
  assert.deepEqual(fine.threads[0].posts.map((message) => message.task), [0, 2]);
  fine.threads[1].emit('message', part(1));
  fine.threads[0].emit('message', part(2));
  assert.deepEqual(await finished, { finished: true });
  assert.equal(fine.conversion.result().sizes.mapped, 3);
  await fine.conversion.close();
  // What a worker says after close(), an error included, changes nothing: the finished result stands.
  fine.threads[1].emit('error', new Error('an error after close()'));
  assert.equal(fine.conversion.result().sizes.mapped, 3);

  // A run the conversion is closed in fails at once; parts already on their way are not counted and give no worker more,
  // and a later run is refused. (The run's outcome is taken before close(), which rejects it.)
  const closing = start(2);
  let ended = 'pending';
  closing.conversion.run().then(() => { ended = 'resolved'; }, (error) => { ended = error; });
  const shut = closing.conversion.close();
  for (const thread of closing.threads) thread.emit('message', part(thread.posts[0].task));
  await shut;
  await null;
  assert.equal(ended?.code, 'SOLVER_INTERNAL');
  assert.match(ended.message, /closed during a run/);
  assert.deepEqual(closing.threads.map((thread) => thread.posts.length), [1, 1]);
  assert.equal(caught(() => closing.conversion.result()), ended);
  assert.equal(await settled(closing.conversion.run()), ended);

  // A conversion closed between two runs refuses the next one, and a part that comes after close() is not counted and
  // gives its worker no other range.
  const between = start(1);
  const once = between.conversion.run({ units: 1 });
  between.threads[0].emit('message', { type: 'paused', task: between.threads[0].posts[0].task, used: 1 });
  assert.deepEqual(await once, { finished: false });
  await between.conversion.close();
  between.threads[0].emit('message', part(between.threads[0].posts[0].task));
  assert.equal(between.threads[0].posts.length, 1);
  const refusedRun = await settled(between.conversion.run());
  assert.equal(refusedRun?.code, 'SOLVER_INTERNAL');
  assert.match(refusedRun.message, /is closed/);

  // A worker that ends before close() fails the conversion: in the middle of a unit the run fails, and between two units
  // (with no error) the next run is refused at once rather than left waiting for it.
  const crash = start(1);
  const crashing = crash.conversion.run();
  crash.threads[0].emit('exit', 1);
  const crashed = await settled(crashing);
  assert.equal(crashed?.code, 'SOLVER_INTERNAL');
  assert.match(crashed.message, /ended before close/);
  await crash.conversion.close();
  const quiet = start(2);
  const first = quiet.conversion.run({ units: 1 });
  for (const thread of quiet.threads) thread.emit('message', { type: 'paused', task: thread.posts[0].task, used: 1 });
  assert.deepEqual(await first, { finished: false });
  quiet.threads[1].emit('exit', 0);
  // Nothing waits for that failure between two runs: the worker left is ended by the conversion itself.
  assert.deepEqual(quiet.threads.map((thread) => thread.ended), [true, true]);
  const after = await settled(quiet.conversion.run());
  assert.equal(after?.code, 'SOLVER_INTERNAL');
  assert.match(after.message, /ended before close/);
  assert.equal(caught(() => quiet.conversion.result()), after);
  await quiet.conversion.close();

  // A worker that cannot be made: the ones made before it are ended, and the error is the caller's.
  const refused = new Error('no thread');
  const made = [];
  const thrown = caught(() => createConversion({ spec: RIVER_SPOT.spec, replay: RIVER_SPOT.replay, policyId: 'tag-v3', side: 1, workers: 3,
    createWorker: () => { if (made.length === 2) throw refused; const thread = new FakeWorker(); made.push(thread); return thread; } }));
  assert.equal(thrown, refused);
  assert.deepEqual(made.map((thread) => thread.ended), [true, true]);
});

test('fewer converting at once than there are workers: one that holds a range of hands goes on before another takes the next', async () => {
  const n = prepareSpot(RIVER_SPOT.spec).hands[1].c1.length;
  const threads = [];
  const conversion = createConversion({ spec: RIVER_SPOT.spec, replay: RIVER_SPOT.replay, policyId: 'tag-v3', side: 1, workers: 2, chunk: Math.ceil(n / 3),
    createWorker: () => { const thread = new FakeWorker(); threads.push(thread); return thread; } });
  const part = (task) => ({ type: 'done', task, used: 1, calls: 1, errors: new Float64Array([0.25]), at: new Int32Array([0]), unmapped: new Int32Array(0) });
  const types = () => threads.map((thread) => thread.posts.map((message) => message.type));
  try {
    // A unit each: the first ends its range of hands, the second holds its own.
    const first = conversion.run({ units: 1 });
    assert.deepEqual(types(), [['task'], ['task']]);
    threads[0].emit('message', part(threads[0].posts[0].task));
    threads[1].emit('message', { type: 'paused', task: threads[1].posts[0].task, used: 1 });
    assert.deepEqual(await first, { finished: false });
    // One at a time from here: the second goes on with the range it holds, and the first waits for the next.
    conversion.setActive(1);
    const second = conversion.run();
    assert.deepEqual(types(), [['task'], ['task', 'go']]);
    threads[1].emit('message', part(threads[1].posts[0].task));
    assert.deepEqual(types(), [['task', 'task'], ['task', 'go']]);
    threads[0].emit('message', part(threads[0].posts[1].task));
    assert.deepEqual(await second, { finished: true });
    assert.equal(conversion.result().sizes.mapped, 3);
  } finally { await conversion.close(); }
});

test('a worker whose unit throws fails its conversion for good: the run, the next run and the result', async () => {
  // A real worker given the lock of all the seeds but not the blocks': its first unit throws as it mixes a hand.
  const threads = [];
  const conversion = createConversion({ spec: RIVER_SPOT.spec, replay: RIVER_SPOT.replay, policyId: 'tag-v3', side: 1,
    createWorker: (workerData) => {
      const thread = new Worker(new URL('../tools/lab-solver-policy.js', import.meta.url), { workerData: { ...workerData, cells: workerData.cells.slice(0, 1) } });
      threads.push(thread);
      return thread;
    } });
  try {
    let failure = null;
    await assert.rejects(conversion.run(), (error) => { failure = error; return error.code === 'SOLVER_INTERNAL'; });
    assert.equal(await settled(conversion.run()), failure);
    assert.equal(caught(() => conversion.result()), failure);
  } finally {
    await conversion.close();
    await Promise.all(threads.map((thread) => thread.terminate()));
  }
});

test('the other seats\' cards are no input: the bot\'s snapshot and policy are the same whatever they hold, and so is the order of its own two', () => {
  for (const [spot, side] of [[TURN_SPOT, 0], [RIVER_SPOT, 1], [SHORT_SPOT, 0]]) {
    const { state, pids } = replaySpot(spot.spec, spot.replay, { holes: side === 0 ? [['Ac', 'Qc'], ['3h', '3d']] : [['3h', '3d'], ['Ac', 'Qc']] });
    const bot = pids[side];
    // The bot acts at the root (side 0) or after a check (side 1).
    const at = side === 0 ? state : applyAction(state, pids[0], 'check').state;
    const legal = legalFor(at);
    assert.equal(legal.toAct, bot);
    const look = (st) => snapshotDecision(st, bot, null, { blinds: blindsForLevel(st.level, st.config.blinds0), legal: legalFor(st) });
    const others = at.seats.map((seat) => seat.playerId).filter((pid) => pid !== bot);
    assert.ok(others.length >= 5);
    const free = Array.from({ length: 52 }, (_, card) => cardStr(card)).filter((card) => !at.hand.board.includes(card) && !['Ac', 'Qc'].includes(card));
    const swapped = structuredClone(at);
    others.forEach((pid, k) => { swapped.hand.holes[pid] = [free[2 * k + 20], free[2 * k + 21]]; });
    assert.notDeepEqual(others.map((pid) => swapped.hand.holes[pid]), others.map((pid) => at.hand.holes[pid]));
    assert.deepEqual(look(swapped), look(at));
    for (const policyId of EXPLOIT_POLICY_IDS) {
      assert.deepEqual(distributionFor(look(swapped), legal, policyId), distributionFor(look(at), legal, policyId), policyId);
      for (const [first, second] of [['As', 'Ah'], ['Qd', 'Jd'], ['8d', '6s']]) {
        assert.deepEqual(distributionFor({ ...look(at), holeCards: [first, second] }, legal, policyId), distributionFor({ ...look(at), holeCards: [second, first] }, legal, policyId));
      }
    }
  }
});

test('the conversion reaches no file, process or socket module, and not the engine\'s store', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lab-policy-graph-'));
  try {
    const out = path.join(dir, 'edges.ndjson');
    const probe = path.join(dir, 'probe.mjs');
    fs.writeFileSync(out, '');
    fs.writeFileSync(probe, [
      "import { register } from 'node:module';",
      "import { pathToFileURL } from 'node:url';",
      'register(process.env.RECORDER, pathToFileURL(process.env.ROOT + "/"), { data: { out: process.env.RECORD_OUT } });',
      'await import(pathToFileURL(process.env.RECORD_FILE).href);',
      '',
    ].join('\n'));
    execFileSync(process.execPath, [probe], { timeout: 30_000, stdio: 'ignore', env: { ...process.env, ROOT,
      RECORDER: pathToFileURL(path.join(ROOT, 'test/helpers/import-recorder.mjs')).href, RECORD_OUT: out, RECORD_FILE: path.join(ROOT, 'tools/lab-solver-policy.js') } });
    const reached = new Set();
    // Paths relative to the repository with `/` on every platform (Windows gives `\`).
    const relative = (url) => path.relative(ROOT, fileURLToPath(url)).split(path.sep).join('/');
    for (const line of fs.readFileSync(out, 'utf8').split('\n').filter(Boolean)) {
      const { parent, url } = JSON.parse(line);
      if (parent.startsWith('file:') && !relative(parent).startsWith('..')) reached.add(url.startsWith('file:') ? relative(url) : url);
    }
    assert.ok(reached.has('engine/hand.js') && reached.has('training/policies/strategy-v3.js'), [...reached].join(' '));
    const builtins = [...reached].filter((url) => url.startsWith('node:')).sort();
    for (const name of ['node:fs', 'node:fs/promises', 'node:child_process', 'node:net', 'node:http', 'node:https', 'node:dgram']) assert.ok(!builtins.includes(name), builtins.join(' '));
    assert.ok(!reached.has('engine/state.js') && ![...reached].some((file) => file.startsWith('tools/') && file !== 'tools/lab-solver-policy.js'), [...reached].join(' '));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
