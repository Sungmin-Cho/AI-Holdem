// Synthetic showdown sources and an independent best-response oracle for the push/fold solver tests (#413 PR-B1).
import { WEAK_ORDERINGS } from '../../training/pushfold/allin-format.js';
import { buildGame, settle } from '../../training/pushfold/pf-game.js';
import { beforeSeats, ledgerLeaves, leafBits } from './pushfold-ledger.mjs';

// Who is in at each end state, from the independent ledger (an opener or a forced all-in is in without a bit).
const ledgerIns = new WeakMap();
function insOf(game, bits) {
  if (!ledgerIns.has(game)) ledgerIns.set(game, new Map(ledgerLeaves(game).leaves.map((leaf) => [leafBits(leaf), leaf.inSeats.length])));
  return ledgerIns.get(game).get(bits);
}

/** The bits of the seats that act before `seat` (the opener answers last), from the spec's open and nothing else. */
export const beforeMask = (n, open, seat) => beforeSeats(n, open, seat).reduce((m, s) => m | (1 << s), 0);

export const PAIR_RANKS = [[0, 1], [0, 0], [1, 0]];

/** A source over `classes` toy classes: higher class wins, equal classes tie, weights are lopsided on purpose. */
export function toySource(players, classes, { noise = 0, weightOf } = {}) {
  const weight = weightOf ?? ((...c) => {
    if (c.every((x) => x === c[0]) && players === 3) return 0; // like three aces: impossible
    return 1 + ((c.reduce((a, x, i) => a + (i + 2) * x, 0)) % 3);
  });
  const outcomes = (...c) => {
    if (players === 2) {
      const v = c[0] > c[1] ? [1, 0, 0] : c[0] < c[1] ? [0, 0, 1] : [0, 1, 0];
      return v.map((p, i) => (1 - noise) * p + (i === 1 ? noise : 0));
    }
    const distinct = [...new Set(c)];
    const dense = c.map((x) => distinct.filter((y) => y > x).length); // 0 = best, no gaps after a tie
    const index = WEAK_ORDERINGS.findIndex((r) => r.every((rank, i) => rank === dense[i]));
    const out = new Array(13).fill(0);
    if (index < 0) throw new Error(`no weak ordering for ${c}`);
    out[index] += 1 - noise;
    out[0] += noise; // everybody ties
    return out;
  };
  return {
    players, classes, rankVectors: players === 2 ? PAIR_RANKS : WEAK_ORDERINGS, cardModel: 'toy', stdErrBound: 0, weight, outcomes,
  };
}

/** Wraps a source and records every call, throwing if outcomes is asked about a cell of weight zero. */
export function guarded(source) {
  const calls = { weight: 0, outcomes: 0 };
  return {
    ...source,
    calls,
    weight: (...c) => { calls.weight += 1; return source.weight(...c); },
    outcomes: (...c) => {
      calls.outcomes += 1;
      if (source.weight(...c) === 0) throw new Error(`outcomes asked for the weightless cell ${c}`);
      return source.outcomes(...c);
    },
  };
}

/** xorshift32, so the tests need no Math.random. */
export function prng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/**
 * Expected net chips of `seat` when every seat plays `acts` (node key -> in-probability per class),
 * except that the seats in `override` play the pure strategy given there. Plain enumeration of cells and
 * action profiles: no counterfactual values, no regret, nothing shared with the solver but `settle`.
 */
export function expectedNet(game, source, acts, seat, override = {}, payoff = null) {
  const n = game.players;
  const pay = payoff ?? ((b, r) => settle(game, b, r));
  const K = source.classes;
  const nodeOf = (s, prefix) => game.nodes.find((x) => x.seat === s && x.prefix === prefix);
  const probIn = (node, cls) => (override[node.key] !== undefined ? override[node.key][cls] : acts[node.key][cls]);
  let total = 0;
  let weights = 0;
  const cell = new Array(n).fill(0);
  const visit = (depth) => {
    if (depth < n) {
      for (let c = 0; c < K; c += 1) { cell[depth] = c; visit(depth + 1); }
      return;
    }
    const w = source.weight(...cell);
    if (w === 0) return;
    weights += w;
    const dist = source.outcomes(...cell);
    for (let bits = 0; bits < 2 ** n; bits += 1) {
      let p = 1;
      for (let s = 0; s < n; s += 1) {
        const prefix = bits & beforeMask(n, game.open, s);
        const node = nodeOf(s, prefix);
        const bit = (bits >> s) & 1;
        if (node === undefined) { if (bit === 1) p = 0; continue; }
        const q = probIn(node, cell[s]);
        p *= bit === 1 ? q : 1 - q;
      }
      if (p === 0) continue;
      let value = 0;
      if (insOf(game, bits) >= 2) dist.forEach((prob, o) => { if (prob > 0) value += prob * pay(bits, source.rankVectors[o])[seat]; });
      else value = pay(bits, new Array(n).fill(0))[seat];
      total += w * p * value;
    }
  };
  visit(0);
  return { total, weights };
}

/** Best-response gain of every seat in BB per hand by trying every pure strategy of that seat. */
export function bruteForceGains(spec, source, acts, payoff = null) {
  const game = buildGame(spec);
  const K = source.classes;
  const gains = [];
  for (let seat = 0; seat < game.players; seat += 1) {
    const mine = game.nodes.filter((x) => x.seat === seat);
    const bitsCount = mine.length * K;
    const base = expectedNet(game, source, acts, seat, {}, payoff);
    let best = -Infinity;
    for (let mask = 0; mask < 2 ** bitsCount; mask += 1) {
      const override = {};
      mine.forEach((node, k) => { override[node.key] = Array.from({ length: K }, (_, c) => (mask >> (k * K + c)) & 1); });
      best = Math.max(best, expectedNet(game, source, acts, seat, override, payoff).total);
    }
    gains.push((best - base.total) / base.weights / spec.bb);
  }
  return gains;
}

/** Random in-probabilities for every node of the game, with a few exact 0/1 and a rare 0.005. */
export function randomActs(spec, classes, seed) {
  const rand = prng(seed);
  const game = buildGame(spec);
  const acts = {};
  for (const node of game.nodes) {
    acts[node.key] = Array.from({ length: classes }, () => {
      const r = rand();
      return r < 0.15 ? 0 : r < 0.3 ? 1 : r < 0.4 ? 0.005 : rand();
    });
  }
  return acts;
}

/**
 * DCFR (alpha 1.5, beta 0, gamma 2) written out again from the definition, for `iterations` simultaneous rounds,
 * with every regret taken as the brute-force difference between a seat's net when it plays one action at
 * (node, class) and its net under the current profile. Shares no counterfactual code with the solver.
 */
export function referenceDcfr(spec, source, iterations) {
  const game = buildGame(spec);
  const K = source.classes;
  const sigma = {}; const R = {}; const S = {};
  for (const node of game.nodes) {
    sigma[node.key] = new Array(K).fill(0.5);
    R[node.key] = Array.from({ length: K }, () => [0, 0]);
    S[node.key] = Array.from({ length: K }, () => [0, 0]);
  }
  for (let t = 1; t <= iterations; t += 1) {
    const regrets = {};
    for (const node of game.nodes) {
      const base = expectedNet(game, source, sigma, node.seat).total;
      regrets[node.key] = Array.from({ length: K }, (_, c) => [0, 1].map((a) => {
        const row = sigma[node.key].map((p, i) => (i === c ? a : p));
        return expectedNet(game, source, sigma, node.seat, { [node.key]: row }).total - base;
      }));
    }
    const positive = (t ** 1.5) / (t ** 1.5 + 1);
    const decay = ((t - 1) / t) ** 2;
    for (const node of game.nodes) {
      for (let c = 0; c < K; c += 1) {
        const p = sigma[node.key][c];
        for (const a of [0, 1]) {
          const r = R[node.key][c];
          r[a] = r[a] * (r[a] > 0 ? positive : 0.5) + regrets[node.key][c][a];
          S[node.key][c][a] = S[node.key][c][a] * decay + (a === 1 ? p : 1 - p);
        }
        const [r0, r1] = R[node.key][c].map((x) => Math.max(x, 0));
        sigma[node.key][c] = r0 + r1 > 0 ? r1 / (r0 + r1) : 0.5;
      }
    }
  }
  return Object.fromEntries(game.nodes.map((node) => [node.key, S[node.key].map(([s0, s1]) => (s0 + s1 > 0 ? s1 / (s0 + s1) : 0.5))]));
}

/** Reach of every (node, own class) by enumeration: weight of the deals whose earlier seats play into the node. */
export function bruteReach(spec, source, acts) {
  const game = buildGame(spec);
  const n = game.players;
  const K = source.classes;
  const out = {};
  for (const node of game.nodes) {
    const num = new Array(K).fill(0);
    const den = new Array(K).fill(0);
    const cell = new Array(n).fill(0);
    const visit = (depth) => {
      if (depth < n) { for (let c = 0; c < K; c += 1) { cell[depth] = c; visit(depth + 1); } return; }
      const w = source.weight(...cell);
      if (w === 0) return;
      den[cell[node.seat]] += w;
      let p = w;
      for (const j of beforeSeats(n, game.open, node.seat)) {
        const earlier = game.nodes.find((x) => x.seat === j && x.prefix === (node.prefix & beforeMask(n, game.open, j)));
        if (earlier === undefined) continue; // a seat with no decision here is not a factor
        const q = acts[earlier.key][cell[j]];
        p *= (node.prefix >> j) & 1 ? q : 1 - q;
      }
      num[cell[node.seat]] += p;
    };
    visit(0);
    out[node.key] = num.map((x, c) => (den[c] > 0 ? x / den[c] : 0));
  }
  return out;
}
