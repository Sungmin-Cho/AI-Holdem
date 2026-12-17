// An independent oracle for the "independent seats" push/fold solver of #413 PR-B2c. It enumerates every class tuple
// of the seats and every leaf of the betting from the chip ledger (pushfold-ledger.mjs), evaluates payoffs from the
// ledger and the exact rational ICM, and reads the showdown tables as plain numbers it normalises itself. It uses none
// of pf-game's node map, none of the solver's contraction, and none of the model module's normalisation.
import { WEAK_ORDERINGS } from '../../training/pushfold/allin-format.js';
import {
  SCALE, beforeSeats, exactUtility, ledgerLeaves, leafBits, leafNodeKey, ledgerNetsScaled,
} from './pushfold-ledger.mjs';

const PAIR_RANKS = [[0, 1], [0, 0], [1, 0]];

/** The probabilities the model means: marginals normalised, pair rows normalised, triple rows fround-ed then normalised. */
export function lawOf({ classes, weight, pair, triple }) {
  const top = Math.max(...weight);
  const total = weight.reduce((a, b) => a + b / top, 0);
  const marginal = Array.from(weight, (x) => x / top / total);
  const pairRow = (a, b) => {
    const at = (a * classes + b) * 3;
    const row = [pair[at], pair[at + 1], pair[at + 2]];
    const top = Math.max(...row);
    if (top === 0) return [0, 1, 0];
    const shape = row.map((x) => x / top);
    const sum = shape.reduce((x, y) => x + y, 0);
    return shape.map((x) => x / sum);
  };
  const tripleRow = (a, b, c) => {
    const at = ((a * classes + b) * classes + c) * 13;
    const top = Math.max(...Array.from({ length: 13 }, (_, o) => triple[at + o]));
    if (top === 0) return [1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    const row = Array.from({ length: 13 }, (_, o) => Math.fround(triple[at + o] / top)); // the weights: shape in [0, 1], Float32
    const sum = row.reduce((x, y) => x + y, 0);
    return row.map((x) => x / sum);
  };
  return { marginal, pairRow, tripleRow };
}

/** What the leaves of a spec with a cap look like, from the ledger alone: leaves that remain, and the decision keys. */
export function cappedLeaves(spec) {
  const { leaves, setup } = ledgerLeaves(spec);
  const kept = spec.maxIn === undefined ? leaves : leaves.filter((leaf) => leaf.inSeats.length <= spec.maxIn);
  const seen = new Map();
  for (const leaf of kept) {
    for (const a of leaf.actions) {
      const key = leafNodeKey(leaf, a.seat, spec.open);
      seen.set(key, (seen.get(key) ?? 0) | (a.act === 'in' ? 2 : 1));
    }
  }
  const decisions = new Set([...seen].filter(([, v]) => v === 3).map(([k]) => k));
  return { leaves: kept, setup, decisions };
}

/**
 * The counterfactual value of every (decision key, class, action), the way the definition says it: sum over all class
 * tuples and all leaves, each seat's recorded action weighted by its probability, except the evaluated seat's, which
 * is fixed to the action asked. Returns `{ values: key -> [class * 2 + action], gains: per seat, keys }`.
 */
export function indepOracle(spec, model, acts, opening) {
  const n = spec.players;
  const C = model.classes;
  const law = lawOf(model);
  const marginals = Array.from({ length: n }, () => law.marginal.slice());
  if (spec.open !== undefined) {
    const o = spec.open.seat;
    // the opener's classes are the ones it opens with that are dealt at all: their given weights and fractions,
    // each over the largest of the opened classes, multiplied and normalised (no class outside that set takes part)
    const support = Array.from({ length: C }, (_, c) => c).filter((c) => model.weight[c] > 0 && opening[c] > 0);
    const topW = Math.max(...support.map((c) => model.weight[c]));
    const topF = Math.max(...support.map((c) => opening[c]));
    const mass = Array.from({ length: C }, (_, c) => (support.includes(c) ? (model.weight[c] / topW) * (opening[c] / topF) : 0));
    const sum = mass.reduce((a, b) => a + b, 0);
    marginals[o] = mass.map((x) => x / sum);
  }
  const { leaves, setup, decisions } = cappedLeaves(spec);
  const utilityNets = (leaf, ranks) => {
    const nets = ledgerNetsScaled(setup, leaf, ranks);
    if (spec.utility === undefined || spec.utility.kind !== 'icm') return nets.map((v) => v / SCALE);
    const end = spec.stacks.map((stack, seat) => stack * SCALE + nets[seat]);
    return exactUtility(spec.stacks, end, spec.utility.prizes);
  };
  // Payoffs per leaf and outcome, from the ledger (the winner of a rank vector is the lowest rank).
  const leafPay = leaves.map((leaf) => {
    const inSeats = leaf.inSeats;
    const vectors = inSeats.length === 2 ? PAIR_RANKS : inSeats.length === 3 ? WEAK_ORDERINGS : [new Array(inSeats.length).fill(0)];
    return vectors.map((vec) => {
      const ranks = new Array(n).fill(0);
      inSeats.forEach((seat, i) => { ranks[seat] = vec[i]; });
      return utilityNets(leaf, ranks);
    });
  });
  const keys = [...decisions].sort();
  const values = Object.fromEntries(keys.map((key) => [key, new Array(C * 2).fill(0)]));
  const tuple = new Array(n).fill(0);
  const visit = (depth) => {
    if (depth < n) {
      for (let c = 0; c < C; c += 1) { tuple[depth] = c; visit(depth + 1); }
      return;
    }
    let weight = 1;
    for (let s = 0; s < n; s += 1) weight *= marginals[s][tuple[s]];
    if (weight === 0) return;
    leaves.forEach((leaf, li) => {
      // the probability of each seat's recorded action; a seat with no decision here (or no action) has factor 1
      const factor = new Array(n).fill(1);
      const here = new Array(n).fill(null);
      for (const a of leaf.actions) {
        const key = leafNodeKey(leaf, a.seat, spec.open);
        if (!decisions.has(key)) continue;
        const p = acts[key][tuple[a.seat]];
        factor[a.seat] = a.act === 'in' ? p : 1 - p;
        here[a.seat] = { key, act: a.act === 'in' ? 1 : 0 };
      }
      const inSeats = leaf.inSeats;
      let probs;
      if (inSeats.length === 2) probs = law.pairRow(tuple[inSeats[0]], tuple[inSeats[1]]);
      else if (inSeats.length === 3) probs = law.tripleRow(tuple[inSeats[0]], tuple[inSeats[1]], tuple[inSeats[2]]);
      else probs = [1];
      for (let s = 0; s < n; s += 1) {
        if (here[s] === null) continue;
        let others = weight;
        for (let j = 0; j < n; j += 1) if (j !== s) others *= factor[j];
        if (others === 0) continue;
        let pay = 0;
        for (let o = 0; o < probs.length; o += 1) pay += probs[o] * leafPay[li][o][s];
        values[here[s].key][tuple[s] * 2 + here[s].act] += others * pay;
      }
    });
  };
  visit(0);
  const gains = new Array(n).fill(0);
  for (const key of keys) {
    const seat = Number(key.slice(0, key.indexOf(':')));
    for (let c = 0; c < C; c += 1) {
      const u0 = values[key][c * 2];
      const u1 = values[key][c * 2 + 1];
      const p = acts[key][c];
      gains[seat] += Math.max(u0, u1) - (p * u1 + (1 - p) * u0);
    }
  }
  // Reach of a decision: the probability, over the classes of the seats asked before it, that their recorded actions bring the
  // hand there (a seat that has no decision in that situation is no factor; the opener is asked after everybody else).
  const reach = Object.fromEntries(keys.map((key) => {
    const seat = Number(key.slice(0, key.indexOf(':')));
    const history = key.slice(key.indexOf(':') + 1);
    const asked = beforeSeats(n, spec.open, seat);
    let total = 0;
    const walk = (i, weight) => {
      if (i === asked.length) { total += weight; return; }
      const j = asked[i];
      const earlier = `${j}:${history.slice(0, spec.open !== undefined && j === spec.open.seat ? history.length : j)}`;
      for (let c = 0; c < C; c += 1) {
        let f = 1;
        if (decisions.has(earlier)) f = history[j] === '1' ? acts[earlier][c] : 1 - acts[earlier][c];
        walk(i + 1, weight * marginals[j][c] * f);
      }
    };
    walk(0, 1);
    return [key, total];
  }));
  return {
    values, gains: gains.map((g) => g / spec.bb), keys, reach, marginals,
  };
}

export { leafBits };
