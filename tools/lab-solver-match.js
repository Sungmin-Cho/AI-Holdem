// Engine matches of a policy bot against the best answer to its lock (issue 487, design §3.5). Each hand deals a pair
// of the spot's ranges from a seed of its own, replays the preset's line to the spot's root (tools/lab-solver-policy.js
// replaySpot), and plays it out in the game engine: the bot by the policy as the game loop's caller asks it
// (tools/policy-player.js decide, its own draw), the hero by the tree's strategy. The hero's result is counted as the
// tree counts a value, (end stack − root stack) − root pot / 2, in bb.
//
//   check    the bot's action is moved onto the tree (§3.3) and played at the tree's amount: the hands never leave the
//            tree, so the mean is the computed value; hand numbers are 1 + (d mod K), so the hands must be K's multiple
//   real     the bot's action is played as it is; the hero follows the tree where the bot's move was mapped, answers a
//            raise the tree has no size for with a call, and checks (or calls) where the tree and the engine disagree;
//            hand numbers are 1 + d
//   paired   per hand, the result with the bot's amounts kept where they are only the policy's rounding (within half a
//            small blind of the tree's) minus the result at the tree's amounts: the share of the gap the rounding makes
//
// It is a tool of the lab's measurements and its tests, never of the service: a match is a few hundred hands to
// hundreds of thousands, run on the caller's thread.
import { createHash } from 'node:crypto';
import { snapshotDecision } from '../engine/decision.js';
import { applyAction, blindsForLevel, legalFor } from '../engine/hand.js';
import { cardInt, cardStr } from '../shared/poker-eval.js';
import { createSolver } from '../training/solver/cfr.js';
import { CHIPS_PER_BB, explainedByRounding, gapCi, mapEntry, meanCi, seedPlan } from '../training/solver/exploit.js';
import { normalizeSpec, prepareSpot } from '../training/solver/spot.js';
import { BOARD_CARDS } from '../training/solver/tree.js';
import { decide } from './policy-player.js';
import { engineAction, locksOf, replaySpot } from './lab-solver-policy.js';

export const MATCH_KINDS = Object.freeze(['check', 'real', 'paired']);
/** The tree fitted to the policy's sizes (design §3.5): a spot setting of the harness alone, never a preset of the lab. */
export const FITTED_TREE = Object.freeze({ bet: Object.freeze([0.66]), raise: Object.freeze([0.57]), maxRaises: 2 });
/** The small blind in chips: the policy sizes its raises to it. */
const SB_CHIPS = CHIPS_PER_BB / 2;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const internal = (message) => coded('SOLVER_INTERNAL', message);

/** The key of hand d of a match of seed `seed`: every draw of that hand (cards, hero, bot) comes from it alone. */
export function dealKey(seed, d) {
  return createHash('sha256').update(`lab-match|${seed}|${d}`).digest('hex');
}

/** The keys of a match's hands d = from .. from + hands − 1: two matches whose sets share none dealt no hand from the same draws. */
export function dealKeys(seed, hands, from = 0) {
  return Array.from({ length: hands }, (_, d) => dealKey(seed, from + d));
}

/** A stream of draws for one hand: xoshiro128** from the first 16 bytes of SHA-256(key|tag); unit() is in [0, 1), 53 bits. */
export function drawStream(key, tag) {
  const bytes = createHash('sha256').update(`${key}|${tag}`).digest();
  const s = new Uint32Array([bytes.readUInt32BE(0), bytes.readUInt32BE(4), bytes.readUInt32BE(8), bytes.readUInt32BE(12)]);
  const next = () => {
    const x = Math.imul(s[1], 5);
    const result = Math.imul((x << 7) | (x >>> 25), 9) >>> 0;
    const t = s[1] << 9;
    s[2] ^= s[0]; s[3] ^= s[1]; s[1] ^= s[2]; s[0] ^= s[3]; s[2] ^= t;
    s[3] = (s[3] << 11) | (s[3] >>> 21);
    return result;
  };
  return { unit: () => ((next() >>> 5) * 2 ** 26 + (next() >>> 6)) / 2 ** 53 };
}

/** The index a unit in [0, 1) falls on in `weights` (a range's hands, all above 0), laid end to end; the last on a rounding overflow. */
export function pick(weights, unit) {
  let at = unit * weights.reduce((sum, w) => sum + w, 0);
  for (let i = 0; i < weights.length - 1; i += 1) {
    if (at < weights[i]) return i;
    at -= weights[i];
  }
  return weights.length - 1;
}

/**
 * The hero's tree action as the engine will take it: a raise to the nearest legal amount (the all-in when only that
 * is left, a call when no raise is), a check where the engine wants a call and the other way round. Returns
 * { action, amount, fitted } with fitted null when nothing changed, 'clamped' for a raise, 'desync' for the others.
 */
export function fitAction(legal, action, amount) {
  if (action === 'raise') {
    if (!legal.canRaise) return { action: 'call', amount: undefined, fitted: 'clamped' };
    const to = Math.min(legal.maxRaiseTo, Math.max(Math.min(legal.minRaiseTo, legal.maxRaiseTo), amount));
    return { action, amount: to, fitted: to === amount ? null : 'clamped' };
  }
  if (action === 'check' && !legal.canCheck) return { action: 'call', amount: undefined, fitted: 'desync' };
  if (action === 'call' && legal.canCheck) return { action: 'check', amount: undefined, fitted: 'desync' };
  return { action, amount, fitted: null };
}

/**
 * The best answer of the hero (the side that is not the bot's) to the bot's lock (one of a conversion's cells):
 * { value, strategy } with strategy Map(node id => one-hot row block [a * n + i]). `prepared` is prepareSpot of the
 * spot's normal form (normalizeSpec), the tree the conversion locked.
 */
export function bestAnswer(prepared, conversion, side, cells = conversion.cells[0]) {
  const { tree, board, hands } = prepared;
  const solver = createSolver({ tree, board, hands, locks: locksOf(tree, conversion.offsets, cells, hands[side].c1.length) });
  const value = solver.bestResponse(1 - side);
  const strategy = new Map(tree.decisions.filter((node) => node.player !== side).map((node) => [node.id, solver.averageStrategy(node)]));
  return { value, strategy };
}

/** A spot on the fitted tree. */
export function fittedSpec(spec) {
  return normalizeSpec({ ...spec, tree: { ...spec.tree, bet: [...FITTED_TREE.bet], raise: [...FITTED_TREE.raise], maxRaises: FITTED_TREE.maxRaises } });
}

/** One hand of a match; `rounded` keeps the bot's amounts that are only rounding (the paired match's second play). */
function playHand(ctx, d, rounded) {
  const { prepared, spec, replay, policyId, side, strategy, kind, seed, K } = ctx;
  const key = dealKey(seed, d);
  const draw = drawStream(key, 'deal');
  const heroDraw = drawStream(key, 'hero');
  // A pair by the ranges' weights; one that shares a card is drawn again, so pairs come as the tree weighs them.
  let pair;
  for (;;) {
    pair = [0, 1].map((s) => pick(prepared.hands[s].weight, draw.unit()));
    const cards = pair.flatMap((i, s) => [prepared.hands[s].c1[i], prepared.hands[s].c2[i]]);
    if (new Set(cards).size === 4) break;
  }
  const holes = pair.map((i, s) => [cardStr(prepared.hands[s].c2[i]), cardStr(prepared.hands[s].c1[i])]);
  // The board as the solver reads it (replaySpot deals the same cards).
  const board = prepared.board.map((card) => cardStr(card));
  const dead = new Set([...board, ...holes.flat()]);
  const upcoming = [];
  for (let c = BOARD_CARDS[spec.street]; c < 5; c += 1) {
    const left = Array.from({ length: 52 }, (_, card) => cardStr(card)).filter((card) => !dead.has(card));
    const card = left[Math.min(left.length - 1, Math.floor(draw.unit() * left.length))];
    upcoming.push(card);
    dead.add(card);
  }
  const handNo = kind === 'real' ? 1 + d : 1 + (d % K);
  const root = replaySpot(spec, replay, { handNo, holes, upcoming });
  const hero = 1 - side;
  const heroIndex = pair[hero];
  const nHero = prepared.hands[hero].c1.length;
  const counts = { moved: 0, unmapped: 0, desync: 0, clamped: 0 };
  const policySeed = `lab-match:${seed}`;
  const gameEpoch = `${seed}:${d}`;
  let st = root.state;
  let node = prepared.tree.root;
  let echo = false;
  const path = [];
  const play = (pid, action, amount) => { st = applyAction(st, pid, action, amount).state; };
  const take = (a) => { path.push([node.id, a]); node = node.children[a]; };
  while (st.hand) {
    const legal = legalFor(st);
    const pid = legal.toAct;
    const actor = pid === root.pids[side] ? side : hero;
    if (echo) {
      echo = false;
      if (actor === hero) { play(pid, legal.canCheck ? 'check' : 'call'); continue; }
    }
    if (node.type === 'chance') {
      const card = cardInt(st.hand.board.at(-1));
      const c = node.cards.indexOf(card);
      if (c < 0) throw internal('the engine dealt a card the tree does not have');
      node = node.children[c];
      continue;
    }
    if (node.type !== 'decision' || node.player !== actor || node.street !== st.hand.street) {
      // The tree and the engine disagree on whether, or who, acts: the hero checks (or calls) and the bot keeps to its policy.
      if (kind !== 'real') throw internal('a match at the tree\'s amounts left the tree');
      counts.desync += 1;
      if (actor === hero) play(pid, legal.canCheck ? 'check' : 'call');
      else {
        const snapshot = snapshotDecision(st, pid, null, { blinds: blindsForLevel(st.level, st.config.blinds0), legal });
        const chosen = decide({ snapshot, legal, policy: policyId, policySeed, gameEpoch });
        play(pid, chosen.action, chosen.action === 'raise' ? chosen.amount : undefined);
      }
      continue;
    }
    if (actor === side) {
      const snapshot = snapshotDecision(st, pid, null, { blinds: blindsForLevel(st.level, st.config.blinds0), legal });
      const chosen = decide({ snapshot, legal, policy: policyId, policySeed, gameEpoch });
      const facts = { currentBet: snapshot.currentBet, potBefore: snapshot.potBefore, callAmount: legal.callAmount, maxRaiseTo: legal.maxRaiseTo };
      const mapped = mapEntry(node, { action: chosen.action, amount: chosen.amount }, facts);
      const [action, amount] = engineAction(node, mapped.a);
      if (kind === 'real') {
        if (chosen.action === 'raise' && mapped.unmapped) { counts.unmapped += 1; echo = true; } else if (chosen.action === 'raise' && chosen.amount !== amount) counts.moved += 1;
        play(pid, chosen.action, chosen.action === 'raise' ? chosen.amount : undefined);
      } else if (rounded && chosen.action === 'raise' && action === 'raise' && chosen.amount !== amount && Math.abs(chosen.amount - amount) <= SB_CHIPS / 2) {
        counts.moved += 1;
        play(pid, 'raise', chosen.amount);
      } else play(pid, action, amount);
      take(mapped.a);
      continue;
    }
    const row = strategy.get(node.id);
    const u = heroDraw.unit();
    let a = 0;
    let below = row[heroIndex];
    while (a < node.actions.length - 1 && !(u < below)) { a += 1; below += row[a * nHero + heroIndex]; }
    const fit = fitAction(legal, ...engineAction(node, a));
    if (fit.fitted) {
      if (kind === 'check') throw internal('the tree\'s action is not legal in the engine');
      counts[fit.fitted] += 1;
    }
    play(pid, fit.action, fit.amount);
    take(a);
  }
  // An all-in the engine ran out: the tree's cards are the engine's.
  const ranOut = node.type === 'chance';
  while (node.type === 'chance') {
    const card = cardInt(st.lastHand.board[BOARD_CARDS[node.street] - 1] ?? '');
    const c = node.cards.indexOf(card);
    if (c < 0) break;
    node = node.children[c];
  }
  if (node.type !== 'fold' && node.type !== 'showdown') {
    if (kind !== 'real') throw internal('the hand ended before the tree did');
    counts.desync += 1;
  }
  const heroPid = root.pids[hero];
  const chips = st.lastHand.endStacks[heroPid] - Math.round(spec.stack * CHIPS_PER_BB) - Math.round(spec.pot * CHIPS_PER_BB) / 2;
  const actions = st.lastHand.actions.slice(root.state.hand.actions.length).map((record) => [record.playerId, record.action, record.amount]);
  return { value: chips / CHIPS_PER_BB, counts, leaf: node, pair, board: [...board, ...upcoming], handNo, path, ranOut, actions };
}

/**
 * A match of `hands` hands from seed `seed` (any string or number), hands d = from .. from + hands − 1 of it (a match
 * cut into ranges is the same hands): { kind, seed, from, hands, values (per hand, bb), counts (summed), interval
 * (meanCi), parts (paired: the two plays' results, tree and kept), leaves (with trace: per hand { node, pair, board,
 * handNo, path ([node id, action] down the tree), ranOut (an all-in the engine ran out), actions (the engine's actions
 * after the root, [player id, action, amount]) }) }. `strategy` is the hero's (bestAnswer).
 * SOLVER_SPEC_INVALID for an unknown kind, or a check or paired match whose hands or start are not a multiple of K.
 */
export function runMatch({ spec: given, replay, policyId, side, strategy, kind, seed, hands, from = 0, trace = false }) {
  if (!MATCH_KINDS.includes(kind)) throw coded('SOLVER_SPEC_INVALID', 'the kind of a match');
  // The spot in its normal form: the tree the solver builds from it, and the one the conversion locked.
  const spec = normalizeSpec(given);
  const K = seedPlan(spec.street).seeds;
  if (!(Number.isInteger(hands) && hands > 0) || !(Number.isInteger(from) && from >= 0)
    || (kind !== 'real' && (hands % K !== 0 || from % K !== 0))) {
    throw coded('SOLVER_SPEC_INVALID', 'a match at the tree\'s amounts plays a multiple of the seeds');
  }
  const ctx = { prepared: prepareSpot(spec), spec, replay, policyId, side, strategy, kind, seed, K };
  const values = new Float64Array(hands);
  const parts = kind === 'paired' ? { tree: new Float64Array(hands), kept: new Float64Array(hands) } : null;
  const counts = { moved: 0, unmapped: 0, desync: 0, clamped: 0 };
  const leaves = trace ? [] : null;
  for (let j = 0; j < hands; j += 1) {
    const d = from + j;
    const played = playHand(ctx, d, false);
    let value = played.value;
    if (kind === 'paired') {
      const kept = playHand(ctx, d, true);
      value = kept.value - played.value;
      parts.tree[j] = played.value;
      parts.kept[j] = kept.value;
      for (const name of Object.keys(counts)) counts[name] += kept.counts[name];
    } else for (const name of Object.keys(counts)) counts[name] += played.counts[name];
    values[j] = value;
    if (leaves) leaves.push({ node: played.leaf, pair: played.pair, board: played.board, handNo: played.handNo, path: played.path, ranOut: played.ranOut, actions: played.actions });
  }
  return { kind, seed, from, hands, values, counts, interval: meanCi([...values]), ...(parts ? { parts } : {}), ...(leaves ? { leaves } : {}) };
}

/**
 * A row of the match table (design §3.5): the computed value against the check match's interval, the real match's
 * gap to it with its interval (gapCi), the rounding's share F and whether F explains the gap. The real and paired matches must not share a
 * dealt hand's draws (two estimates whose errors add in squares), or SOLVER_INTERNAL.
 */
export function matchRow({ value, seValue, check, real, paired }) {
  const keys = new Set(dealKeys(real.seed, real.hands, real.from));
  if (dealKeys(paired.seed, paired.hands, paired.from).some((key) => keys.has(key))) throw internal('the rounding and the real match share dealt hands');
  const per = (match) => ({ ...match.interval, ...Object.fromEntries(Object.entries(match.counts).map(([name, count]) => [name, count])) });
  return {
    value,
    seValue,
    check: { ...per(check), contains: check.interval.low <= value && value <= check.interval.high },
    real: { ...per(real), ...gapCi(real.interval, value, seValue), positive: real.interval.low > 0 },
    paired: per(paired),
    explained: explainedByRounding({ mean: real.interval.mean, seMean: real.interval.se, value, seValue, f: paired.interval.mean, seF: paired.interval.se }),
  };
}
