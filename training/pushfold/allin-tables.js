// Pure reader of the all-in equity tables (#413): takes the bytes and the
// SHA-256 they must have, and answers by hand-class index (HAND_CLASSES order).
import { HAND_CLASSES, combosOfClass } from '../../shared/poker-eval.js';
import {
  BOARDS_PER_MATCHUP, ORDERINGS, STORED_ORDERINGS, WEAK_ORDERINGS,
  pairIndex, recordsOf, sha256Hex, tripleIndex,
} from './allin-format.js';

const COMBOS = HAND_CLASSES.map((name) => combosOfClass(name));

// For each class: how many of its combos hold a card, and whether it holds a given card pair.
const DEGREE = COMBOS.map((list) => {
  const out = new Uint8Array(52);
  for (const [a, b] of list) { out[a] += 1; out[b] += 1; }
  return out;
});
const HOLDS = COMBOS.map((list) => {
  const out = new Uint8Array(52 * 52);
  for (const [a, b] of list) { out[a * 52 + b] = 1; out[b * 52 + a] = 1; }
  return out;
});

const overlap = (x, y) => x[0] === y[0] || x[0] === y[1] || x[1] === y[0] || x[1] === y[1];

/** Ordered pairs of card-disjoint combos, one of class i and one of class j. */
export function disjointPairCount(i, j) {
  let count = 0;
  for (const x of COMBOS[i]) for (const y of COMBOS[j]) if (!overlap(x, y)) count += 1;
  return count;
}

/** Ordered triples of card-disjoint combos of classes i, j and k. */
export function disjointTripleCount(i, j, k) {
  const degree = DEGREE[k];
  const holds = HOLDS[k];
  let count = 0;
  for (const x of COMBOS[i]) {
    for (const y of COMBOS[j]) {
      if (overlap(x, y)) continue;
      const [a, b] = x;
      const [c, d] = y;
      // Combos of k that share a card: a two-card combo lies in at most two of the four card sets.
      const shared = degree[a] + degree[b] + degree[c] + degree[d]
        - holds[a * 52 + b] - holds[a * 52 + c] - holds[a * 52 + d]
        - holds[b * 52 + c] - holds[b * 52 + d] - holds[c * 52 + d];
      count += COMBOS[k].length - shared;
    }
  }
  return count;
}

// The reader works on its own copy: what was hashed is what is read, whatever the caller does to its buffer later.
function verified(input, expectedSha, table) {
  if (!ArrayBuffer.isView(input)) throw new TypeError('the table bytes must be a Uint8Array or Buffer');
  const bytes = new Uint8Array(new Uint8Array(input.buffer, input.byteOffset, input.byteLength));
  const actual = sha256Hex(bytes);
  if (actual !== expectedSha) throw new Error(`table ${table}: SHA-256 ${actual} is not the pinned ${expectedSha}`);
  return { bytes, records: recordsOf(bytes, table) };
}

export function openAllin2(input, expectedSha) {
  const { records } = verified(input, expectedSha, 2);
  const combos = new Map();
  return {
    /** Exact counts for class a against class b over every disjoint combo pair and board. */
    lookup(a, b) {
      const [i, j] = a <= b ? [a, b] : [b, a];
      const cell = pairIndex(i, j);
      let pairs = combos.get(cell);
      if (pairs === undefined) combos.set(cell, pairs = disjointPairCount(i, j));
      const total = pairs * BOARDS_PER_MATCHUP;
      const first = records.getUint32(cell * 8, true);
      const tie = records.getUint32(cell * 8 + 4, true);
      const second = total - first - tie;
      return a <= b ? { combos: pairs, total, win: first, tie, lose: second } : { combos: pairs, total, win: second, tie, lose: first };
    },
  };
}

const PERMUTATIONS = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
const RANKS_KEY = WEAK_ORDERINGS.map((r) => r[0] * 9 + r[1] * 3 + r[2]);
const indexOfRanks = (a, b, c) => RANKS_KEY.indexOf(a * 9 + b * 3 + c);
// Twelve times a seat's share of the pot: 12, 6, 4 or 0, all whole numbers.
const SHARE12 = WEAK_ORDERINGS.map((ranks) => {
  const winners = ranks.filter((rank) => rank === 0).length;
  return ranks.map((rank) => (rank === 0 ? 12 / winners : 0));
});

export function openAllin3(input, expectedSha) {
  const { bytes, records } = verified(input, expectedSha, 3);
  const samples = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(12, true);
  const combos = new Map();
  const counts = new Float64Array(ORDERINGS);
  return {
    samples,
    /**
     * The showdown of classes a, b and c, seats in the order asked. `prob` has
     * the 13 weak orderings, `equity` and `se` each seat's share of the pot and
     * the standard error of that share. Seats of one class are averaged.
     */
    lookup(a, b, c) {
      const asked = [a, b, c];
      const seats = [0, 1, 2].sort((x, y) => asked[x] - asked[y]); // sorted slot -> asked seat
      const sorted = seats.map((seat) => asked[seat]);
      const cell = tripleIndex(sorted[0], sorted[1], sorted[2]);
      let deals = combos.get(cell);
      if (deals === undefined) combos.set(cell, deals = disjointTripleCount(sorted[0], sorted[1], sorted[2]));
      const prob = new Array(ORDERINGS).fill(0);
      const equity = [0, 0, 0];
      const se = [0, 0, 0];
      if (deals === 0) return { possible: false, combos: 0, samples, prob, equity, se };
      let rest = samples;
      for (let o = 0; o < STORED_ORDERINGS; o += 1) {
        counts[o] = records.getUint16((cell * STORED_ORDERINGS + o) * 2, true);
        rest -= counts[o];
      }
      if (rest < 0) throw new Error(`table 3: cell ${cell} counts more than the samples`);
      counts[STORED_ORDERINGS] = rest;
      // Swaps of slots that hold the same class.
      const same = PERMUTATIONS.filter((p) => p.every((from, slot) => sorted[from] === sorted[slot]));
      for (let o = 0; o < ORDERINGS; o += 1) {
        const ranks = WEAK_ORDERINGS[o];
        let total = 0;
        for (const p of same) total += counts[indexOfRanks(ranks[p[0]], ranks[p[1]], ranks[p[2]])];
        const relabelled = [0, 0, 0];
        seats.forEach((seat, slot) => { relabelled[seat] = ranks[slot]; });
        prob[indexOfRanks(...relabelled)] = total / (samples * same.length);
      }
      // Whole-number moments, so a share that never changes has exactly zero error.
      seats.forEach((seat, slot) => {
        let first = 0;
        let second = 0;
        for (let o = 0; o < ORDERINGS; o += 1) {
          let share = 0;
          for (const p of same) share += SHARE12[o][p[slot]];
          share /= same.length;
          first += counts[o] * share;
          second += counts[o] * share * share;
        }
        equity[seat] = first / (12 * samples);
        se[seat] = Math.sqrt(samples * second - first * first) / (12 * samples * Math.sqrt(samples));
      });
      return { possible: true, combos: deals, samples, prob, equity, se };
    },
  };
}
