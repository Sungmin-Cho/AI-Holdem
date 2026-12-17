// The real-deck diagnostic of #413 PR-B2c. A strategy solved in the independent-seats model (pf-indep.js) is laid on the
// real game with a real deck and the pot cap removed, and one seat at a time is given a better policy that was chosen
// on one set of deals and is valued on another. It describes how far the model is from the real deck; it is not a
// certificate, and nothing in it bounds the best-response gain of the real game.
//
// For seat i: on the deals of role 'check-a', every (node, class) of seat i takes the action with the larger
// counterfactual value (the others fixed to the result's average strategy; nodes the model does not have fold);
// that is one fixed one-seat policy pi_i. On the independent deals of role 'check-b' the value of pi_i minus the value
// of the result's own strategy is taken deal by deal; `perSeat[i]` is its mean (an unbiased estimate of the
// real gain of that one policy) and `stdErr[i]` the standard error of the paired differences. `plugIn[i]` chooses
// and values on the same deals: it is biased upwards and only shown for comparison. `outsideModel[i]` is the part of
// `perSeat[i]` that comes from nodes the capped model does not have (entering a pot that already holds `maxIn` seats).
import {
  PushFoldError, beforeMask, buildGame, validateSpec,
} from './pf-game.js';
import { payoffOf } from './pf-utility.js';
import { dealHands, MAX_DEALS } from './pf-deals.js';

const refuse = (message) => new PushFoldError('PF_SPEC_INVALID', message);
export const DEFAULT_DEALS = 131072;
const DENSE_BASE = 1e10; // a terminal's cache keys live in [terminal * 1e10, terminal * 1e10 + 1e9)

/**
 * Payoffs of an end state for the hands of one real deal, cached: the payoff depends on the in-pot seats' scores only
 * through the dense order of the scores (0 = best, equal scores equal), so the key is the end state and that pattern.
 * `keyOf` is injective over (end state, pattern) because a pattern has at most nine digits below 9.
 */
export function createSettler(game, utility) {
  const { terminals } = game;
  const n = game.players;
  const inSeats = terminals.map((t) => [...Array(n).keys()].filter((s) => (t.inMask >> s) & 1));
  const cache = new Map();
  const patternOf = (ti, scores) => {
    const seats = inSeats[ti];
    const distinct = [...new Set(seats.map((s) => scores[s]))].sort((a, b) => b - a);
    let pattern = 0;
    for (const s of seats) pattern = pattern * 10 + distinct.indexOf(scores[s]);
    return pattern;
  };
  const keyOf = (ti, pattern) => ti * DENSE_BASE + pattern;
  const direct = (ti, scores) => {
    const ranks = new Array(n).fill(0);
    const seats = inSeats[ti];
    const distinct = [...new Set(seats.map((s) => scores[s]))].sort((a, b) => b - a);
    for (const s of seats) ranks[s] = distinct.indexOf(scores[s]);
    return Float64Array.from(payoffOf(game, utility, terminals[ti].bits, ranks));
  };
  return {
    keyOf,
    patternOf,
    direct,
    payoff(ti, scores) {
      const key = keyOf(ti, patternOf(ti, scores));
      let value = cache.get(key);
      if (value === undefined) { value = direct(ti, scores); cache.set(key, value); }
      return value;
    },
  };
}

/** Counterfactual per-(node, class, action) values of the deals, and per-deal values for a chosen policy. */
function evaluator(game, utility, sigma, deals, count) {
  const n = game.players;
  const { nodes, terminals } = game;
  const m = nodes.length;
  const T = terminals.length;
  const C = 169;
  const nodeAt = new Map(nodes.map((node) => [`${node.seat}:${node.prefix}`, node.index]));
  const nodeOf = new Int32Array(T * n).fill(-1);
  const bitOf = new Uint8Array(T * n);
  terminals.forEach((t, ti) => {
    for (let s = 0; s < n; s += 1) {
      bitOf[ti * n + s] = (t.bits >> s) & 1;
      if ((t.decided >> s) & 1) nodeOf[ti * n + s] = nodeAt.get(`${s}:${t.bits & beforeMask(game, s)}`);
    }
  });
  const settler = createSettler(game, utility);
  const constant = terminals.map((t, ti) => (t.inMask.toString(2).replace(/0/g, '').length < 2
    ? Float64Array.from(payoffOf(game, utility, t.bits, new Array(n).fill(0))) : null));
  const pIn = new Float64Array(m);
  const q = new Float64Array(n);
  const pre = new Float64Array(n + 1);
  const suf = new Float64Array(n + 1);
  const seatOf = Int32Array.from(nodes.map((node) => node.seat));
  const scores = new Array(n);

  /** Visit every deal; `perDeal(d, Ud)` gets the node-local counterfactual values of the deal (Ud[k * 2 + action]). */
  function run(into, perDeal) {
    const Ud = new Float64Array(m * 2);
    for (let d = 0; d < count; d += 1) {
      const base = d * n;
      for (let k = 0; k < m; k += 1) pIn[k] = sigma[k * C + deals.classes[base + seatOf[k]]];
      for (let s = 0; s < n; s += 1) scores[s] = deals.scores[base + s];
      if (perDeal) Ud.fill(0);
      for (let ti = 0; ti < T; ti += 1) {
        const at = ti * n;
        let zeros = 0;
        for (let s = 0; s < n; s += 1) {
          const k = nodeOf[at + s];
          q[s] = k < 0 ? 1 : (bitOf[at + s] === 1 ? pIn[k] : 1 - pIn[k]);
          if (q[s] === 0) zeros += 1;
        }
        if (zeros >= 2) continue; // every seat's "others" product has a zero in it
        pre[0] = 1;
        for (let s = 0; s < n; s += 1) pre[s + 1] = pre[s] * q[s];
        suf[n] = 1;
        for (let s = n - 1; s >= 0; s -= 1) suf[s] = suf[s + 1] * q[s];
        const pay = constant[ti] === null ? settler.payoff(ti, scores) : constant[ti];
        for (let s = 0; s < n; s += 1) {
          const k = nodeOf[at + s];
          if (k < 0) continue;
          const others = pre[s] * suf[s + 1];
          if (others === 0) continue;
          const v = others * pay[s];
          if (into) into[(k * C + deals.classes[base + s]) * 2 + bitOf[at + s]] += v;
          if (perDeal) Ud[k * 2 + bitOf[at + s]] += v;
        }
      }
      if (perDeal) perDeal(d, Ud);
    }
  }
  return { run, seatOf, m, C };
}

/**
 * The diagnostic of a solved result on the real deck. `spec` is the spec the result was solved for (its `maxIn` is
 * ignored: the real game has no cap); the result's own average strategy and, with an open, its own opening fractions are
 * used. Returns `{ method: 'hold-out', deals, seed, perSeat, stdErr, max, plugIn, outsideModel, top }` in BB per hand
 * (per opened hand with an open). `max` is the largest `perSeat`: a descriptive statistic with the upward bias of a maximum.
 */
export function realDeckCheck(rawSpec, result, options = {}) {
  const { maxIn, ...rest } = rawSpec;
  const spec = validateSpec(rest);
  const { deals: count = DEFAULT_DEALS, seed = 0 } = options;
  if (!Number.isInteger(count) || count < 2 || count > MAX_DEALS) throw refuse(`the number of deals is a whole number from 2 to ${MAX_DEALS}`);
  if (result === null || typeof result !== 'object' || !Array.isArray(result.nodes)) throw refuse('a result with its nodes is required');
  if (spec.open !== undefined && !(result.open && Array.isArray(result.open.fractions))) throw refuse('the result of a spec with an open must carry its opening fractions');
  if (spec.open === undefined && result.open !== undefined) throw refuse('the result has an open the spec does not');
  const game = buildGame(spec);
  const n = game.players;
  const { nodes } = game;
  const C = 169;
  const m = nodes.length;
  // The result's strategy on the real tree: nodes the model has take its average, the others fold.
  const sigma = new Float64Array(m * C);
  const inModel = new Uint8Array(m);
  const rows = new Map(result.nodes.map((node) => [node.key, node.act]));
  // The rows must be exactly the decisions of the game that was solved (the capped one, if the spec had a cap): a missing row is
  // an error, not a fold, and only the decisions the cap took away are filled in with a fold.
  const solved = maxIn === undefined ? game : buildGame({ ...rest, maxIn });
  if (rows.size !== result.nodes.length) throw refuse('the result has two rows for one node');
  const expected = new Set(solved.nodes.map((node) => node.key));
  for (const key of rows.keys()) if (!expected.has(key)) throw refuse(`the result has the node ${key}, the solved game has no such node`);
  for (const key of expected) if (!rows.has(key)) throw refuse(`the result has no row for the node ${key} of the solved game`);
  for (const key of expected) { // a row of the solved game is a row, whatever else it holds: it is never read as a fold
    const act = rows.get(key);
    if (!(Array.isArray(act) || ArrayBuffer.isView(act))) throw refuse(`node ${key} has no action probabilities`);
  }
  nodes.forEach((node, k) => {
    const act = rows.get(node.key);
    if (act === undefined) return; // a decision the cap took away: a fold
    if (act.length !== C) throw refuse(`node ${node.key} has ${act.length} probabilities, not ${C}`);
    inModel[k] = 1;
    for (let c = 0; c < C; c += 1) {
      if (!(typeof act[c] === 'number' && act[c] >= 0 && act[c] <= 1)) throw refuse(`node ${node.key} class ${c}: ${act[c]} is not a probability`);
      sigma[k * C + c] = act[c];
    }
  });
  const dealOptions = { players: n, count, seed };
  // the fractions as given: the deal stream checks that they are numbers before anything converts them
  if (spec.open !== undefined) { dealOptions.opener = spec.open.seat; dealOptions.fractions = result.open.fractions; }
  const A = dealHands({ ...dealOptions, role: 'check-a' });
  const B = dealHands({ ...dealOptions, role: 'check-b' });
  const evalA = evaluator(game, spec.utility, sigma, A, count);
  const evalB = evaluator(game, spec.utility, sigma, B, count);
  const UA = new Float64Array(m * C * 2);
  evalA.run(UA, null);
  // The one-seat policy: the larger counterfactual value on A at every (node, class).
  const best = new Uint8Array(m * C);
  for (let i = 0; i < m * C; i += 1) best[i] = UA[2 * i + 1] > UA[2 * i] ? 1 : 0;
  const UB = new Float64Array(m * C * 2);
  const sum = new Float64Array(n);
  const sumSq = new Float64Array(n); // the sum of squared deviations from the running mean (Welford)
  const runMean = new Float64Array(n);
  const outsideSum = new Float64Array(n);
  const diff = new Float64Array(n);
  const outDiff = new Float64Array(n);
  const nodesOfSeat = Array.from({ length: n }, () => []);
  nodes.forEach((node, k) => nodesOfSeat[node.seat].push(k));
  evalB.run(UB, (d, Ud) => {
    diff.fill(0);
    outDiff.fill(0);
    for (let s = 0; s < n; s += 1) {
      const c = B.classes[d * n + s];
      for (const k of nodesOfSeat[s]) {
        const p = sigma[k * C + c];
        const gained = Ud[k * 2 + best[k * C + c]] - (p * Ud[k * 2 + 1] + (1 - p) * Ud[k * 2]);
        diff[s] += gained;
        if (!inModel[k]) outDiff[s] += gained;
      }
    }
    for (let s = 0; s < n; s += 1) { // Welford: the spread of nearly constant differences is not lost to a difference of two large sums
      sum[s] += diff[s];
      const delta = diff[s] - runMean[s];
      runMean[s] += delta / (d + 1);
      sumSq[s] += delta * (diff[s] - runMean[s]);
      outsideSum[s] += outDiff[s];
    }
  });
  const plug = new Float64Array(n);
  for (let k = 0; k < m; k += 1) {
    for (let c = 0; c < C; c += 1) {
      const at = (k * C + c) * 2;
      const p = sigma[k * C + c];
      plug[nodes[k].seat] += Math.max(UB[at], UB[at + 1]) - (p * UB[at + 1] + (1 - p) * UB[at]);
    }
  }
  const unit = game.bb * count;
  const perSeat = Array.from(sum, (x) => x / unit);
  const stdErr = Array.from(sum, (_, s) => {
    const variance = sumSq[s] / (count - 1);
    return Math.sqrt(variance / count) / game.bb;
  });
  const contributions = [];
  for (let k = 0; k < m; k += 1) {
    let value = 0;
    for (let c = 0; c < C; c += 1) {
      const at = (k * C + c) * 2;
      const p = sigma[k * C + c];
      value += UB[at + best[k * C + c]] - (p * UB[at + 1] + (1 - p) * UB[at]);
    }
    contributions.push({ key: nodes[k].key, seat: nodes[k].seat, value: value / unit, inModel: inModel[k] === 1 });
  }
  contributions.sort((x, y) => (y.value - x.value) || (x.key < y.key ? -1 : x.key > y.key ? 1 : 0));
  return {
    method: 'hold-out',
    deals: count,
    seed,
    perSeat,
    stdErr,
    max: Math.max(...perSeat),
    plugIn: Array.from(plug, (x) => x / unit),
    outsideModel: Array.from(outsideSum, (x) => x / unit),
    top: contributions.slice(0, 5),
  };
}
