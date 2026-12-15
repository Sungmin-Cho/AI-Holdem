// Generation of the all-in equity tables (#413): the exact two-way count by
// sweeping boards, and the three-way Monte Carlo cell. Pure: no I/O. The same
// arguments give the same numbers, whatever the order or size of the pieces.
import { createHash } from 'node:crypto';
import { HAND_CLASSES, combosOfClass, scoreCards } from '../../shared/poker-eval.js';
import {
  CANONICAL_BOARDS, CLASS_COUNT, ORDERINGS, PAIR_CELLS, RELEASE, orderingIndex, pairIndex,
} from './allin-format.js';
import { disjointTripleCount } from './allin-tables.js';

const COMBOS = HAND_CLASSES.map((name) => combosOfClass(name));

// ---- canonical boards ----------------------------------------------------

const SUIT_PERMUTATIONS = (() => {
  const out = [];
  for (let a = 0; a < 4; a += 1) for (let b = 0; b < 4; b += 1) for (let c = 0; c < 4; c += 1) {
    const d = 6 - a - b - c;
    if (a !== b && a !== c && b !== c && d >= 0 && d < 4 && d !== a && d !== b && d !== c) out.push([a, b, c, d]);
  }
  return out;
})();

/**
 * One board for every set of boards that differ only in suit names (enumeration
 * version 1: the lexicographically smallest, in ascending order) with the number
 * of boards it stands for.
 */
export function canonicalBoards() {
  const boards = new Uint8Array(CANONICAL_BOARDS * 5);
  const weights = new Uint8Array(CANONICAL_BOARDS);
  const board = [0, 0, 0, 0, 0];
  const image = [0, 0, 0, 0, 0];
  let count = 0;
  const visit = () => {
    let fixed = 0;
    for (const permutation of SUIT_PERMUTATIONS) {
      for (let n = 0; n < 5; n += 1) {
        const card = (board[n] & ~3) | permutation[board[n] & 3];
        let at = n;
        while (at > 0 && image[at - 1] > card) { image[at] = image[at - 1]; at -= 1; }
        image[at] = card;
      }
      let order = 0;
      for (let n = 0; n < 5 && order === 0; n += 1) order = image[n] - board[n];
      if (order < 0) return;
      if (order === 0) fixed += 1;
    }
    boards.set(board, count * 5);
    weights[count] = SUIT_PERMUTATIONS.length / fixed;
    count += 1;
  };
  for (let a = 0; a < 48; a += 1) for (let b = a + 1; b < 49; b += 1) for (let c = b + 1; c < 50; c += 1) {
    for (let d = c + 1; d < 51; d += 1) for (let e = d + 1; e < 52; e += 1) {
      board[0] = a; board[1] = b; board[2] = c; board[3] = d; board[4] = e;
      visit();
    }
  }
  if (count !== CANONICAL_BOARDS) throw new Error(`counted ${count} canonical boards`);
  return { boards, weights };
}

// ---- two-way sweep -------------------------------------------------------

const PAIR_COMBOS = (() => {
  const out = [];
  COMBOS.forEach((list, cls) => { for (const [a, b] of list) out.push({ a, b, cls }); });
  return out;
})();
const FIRST = Uint8Array.from(PAIR_COMBOS, (combo) => combo.a);
const SECOND = Uint8Array.from(PAIR_COMBOS, (combo) => combo.b);
const CLASS = Uint8Array.from(PAIR_COMBOS, (combo) => combo.cls);
const KEY_SPAN = 2048; // more than the 1326 combos

/**
 * Wins and ties of seat i against seat j (class pair i <= j, pair order) summed
 * over boards[start..end), each board counted `weights` times. On each board the
 * live combos are sorted by score and swept upwards: a combo beats every lower
 * combo of a class, less the lower combos holding one of its two cards.
 */
export function sweepBoards(boards, weights, start, end) {
  const win = new Float64Array(CLASS_COUNT * CLASS_COUNT);
  const tie = new Float64Array(CLASS_COUNT * CLASS_COUNT);
  const keys = new Float64Array(PAIR_COMBOS.length);
  const lower = new Int32Array(CLASS_COUNT);
  const lowerByCard = new Int32Array(52 * CLASS_COUNT);
  const taken = new Uint8Array(52);
  const seven = [0, 0, 0, 0, 0, 0, 0];
  for (let at = start; at < end; at += 1) {
    const weight = weights[at];
    taken.fill(0);
    for (let n = 0; n < 5; n += 1) { seven[n + 2] = boards[at * 5 + n]; taken[seven[n + 2]] = 1; }
    let live = 0;
    for (let combo = 0; combo < PAIR_COMBOS.length; combo += 1) {
      if (taken[FIRST[combo]] || taken[SECOND[combo]]) continue;
      seven[0] = FIRST[combo];
      seven[1] = SECOND[combo];
      keys[live] = scoreCards(seven) * KEY_SPAN + combo;
      live += 1;
    }
    const sorted = keys.subarray(0, live).sort();
    lower.fill(0);
    lowerByCard.fill(0);
    let from = 0;
    while (from < live) {
      const score = Math.floor(sorted[from] / KEY_SPAN);
      let to = from + 1;
      while (to < live && Math.floor(sorted[to] / KEY_SPAN) === score) to += 1;
      for (let n = from; n < to; n += 1) {
        const x = sorted[n] % KEY_SPAN;
        const a = FIRST[x];
        const b = SECOND[x];
        const row = CLASS[x] * CLASS_COUNT;
        const ofA = a * CLASS_COUNT;
        const ofB = b * CLASS_COUNT;
        for (let d = 0; d < CLASS_COUNT; d += 1) {
          win[row + d] += weight * (lower[d] - lowerByCard[ofA + d] - lowerByCard[ofB + d]);
        }
        for (let m = from; m < to; m += 1) {
          const y = sorted[m] % KEY_SPAN;
          if (FIRST[y] !== a && FIRST[y] !== b && SECOND[y] !== a && SECOND[y] !== b) tie[row + CLASS[y]] += weight;
        }
      }
      for (let n = from; n < to; n += 1) {
        const x = sorted[n] % KEY_SPAN;
        lower[CLASS[x]] += 1;
        lowerByCard[FIRST[x] * CLASS_COUNT + CLASS[x]] += 1;
        lowerByCard[SECOND[x] * CLASS_COUNT + CLASS[x]] += 1;
      }
      from = to;
    }
  }
  const wins = new Float64Array(PAIR_CELLS);
  const ties = new Float64Array(PAIR_CELLS);
  for (let i = 0; i < CLASS_COUNT; i += 1) {
    for (let j = i; j < CLASS_COUNT; j += 1) {
      wins[pairIndex(i, j)] = win[i * CLASS_COUNT + j];
      ties[pairIndex(i, j)] = tie[i * CLASS_COUNT + j];
    }
  }
  return { wins, ties };
}

// ---- three-way Monte Carlo ----------------------------------------------

const rotl = (x, k) => ((x << k) | (x >>> (32 - k))) >>> 0;

/** xoshiro128** over four 32-bit state words. */
export function xoshiro128(state) {
  let [s0, s1, s2, s3] = state;
  if ((s0 | s1 | s2 | s3) === 0) s0 = 1;
  return () => {
    const result = Math.imul(rotl(Math.imul(s1, 5) >>> 0, 7), 9) >>> 0;
    const t = s1 << 9;
    s2 ^= s0; s3 ^= s1; s1 ^= s2; s0 ^= s3; s2 ^= t; s3 = rotl(s3 >>> 0, 11);
    return result;
  };
}

/** The generator state of one cell: the first 16 bytes of a SHA-256, little-endian. */
export function cellState(baseSeed, i, j, k) {
  const digest = createHash('sha256').update(`allin3/v1/${baseSeed}/${i}/${j}/${k}`, 'ascii').digest();
  return [0, 4, 8, 12].map((offset) => digest.readUInt32LE(offset));
}

// One of 0..n-1, uniformly: draws above the last whole multiple of n are thrown away.
export function bounded(next, n) {
  const limit = 4294967296 - (4294967296 % n);
  let x = next();
  while (x >= limit) x = next();
  return x % n;
}

const clashes = (x, y) => x[0] === y[0] || x[0] === y[1] || x[1] === y[0] || x[1] === y[1];

/** Three disjoint hands from three combo lists, uniformly: any clash redraws all three. */
export function drawHoles(next, first, second, third) {
  for (;;) {
    const a = first[bounded(next, first.length)];
    const b = second[bounded(next, second.length)];
    const c = third[bounded(next, third.length)];
    if (!clashes(a, b) && !clashes(a, c) && !clashes(b, c)) return [a, b, c];
  }
}

// Five of the cards left, by a partial Fisher-Yates over them in ascending order.
function boardInto(next, holes, deck, taken) {
  for (const hand of holes) { taken[hand[0]] = 1; taken[hand[1]] = 1; }
  let size = 0;
  for (let card = 0; card < 52; card += 1) {
    if (taken[card]) taken[card] = 0; else { deck[size] = card; size += 1; }
  }
  for (let t = 0; t < 5; t += 1) {
    const x = t + bounded(next, size - t);
    const held = deck[t];
    deck[t] = deck[x];
    deck[x] = held;
  }
}

export function drawBoard(next, holes) {
  const deck = new Uint8Array(46);
  boardInto(next, holes, deck, new Uint8Array(52));
  return Array.from(deck.subarray(0, 5));
}

/**
 * How often each of the 13 weak orderings came up in `samples` deals of classes
 * i, j and k. All zero when the three cannot be dealt together.
 */
export function sampleCell(i, j, k, { samples = RELEASE.samples, baseSeed = RELEASE.baseSeed } = {}) {
  const counts = new Float64Array(ORDERINGS);
  if (disjointTripleCount(i, j, k) === 0) return counts;
  const next = xoshiro128(cellState(baseSeed, i, j, k));
  const deck = new Uint8Array(46);
  const taken = new Uint8Array(52);
  const seats = [[0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0], [0, 0, 0, 0, 0, 0, 0]];
  for (let n = 0; n < samples; n += 1) {
    const holes = drawHoles(next, COMBOS[i], COMBOS[j], COMBOS[k]);
    boardInto(next, holes, deck, taken);
    for (let s = 0; s < 3; s += 1) {
      const seat = seats[s];
      seat[0] = holes[s][0]; seat[1] = holes[s][1];
      seat[2] = deck[0]; seat[3] = deck[1]; seat[4] = deck[2]; seat[5] = deck[3]; seat[6] = deck[4];
    }
    counts[orderingIndex(scoreCards(seats[0]), scoreCards(seats[1]), scoreCards(seats[2]))] += 1;
  }
  return counts;
}
