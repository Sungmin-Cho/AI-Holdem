// Synthetic showdown sources for the preflop solver tests (#498 PR-A, DESIGN §4.10). A source has the shape of P2's
// pairSource / tripleSource ({ players, classes, rankVectors, weight(), outcomes() }), so the same object can be handed
// to P2's createSolver and to the preflop solver's model.
//
// The rows keep the share invariants of §4.3: a row is made once per sorted class tuple and laid out again for every
// order of the seats; a tuple with equal classes averages its row over the orders that keep the tuple (as
// training/pushfold/allin-tables.js does), so the same tuple reads the same row whichever equal seat is asked first.
// Every row has its own small jitter, so no two actions of a seat have exactly the same value, and the pairwise share
// of a and b with c's cards removed differs from the pair table's and changes with c.
import { WEAK_ORDERINGS } from '../../training/pushfold/allin-format.js';
import { PAIR_RANKS, prng } from './pushfold-fixtures.mjs';

const orderingIndex = (ranks) => {
  const distinct = [...new Set(ranks)].sort((x, y) => x - y);
  const dense = ranks.map((r) => distinct.indexOf(r));
  const index = WEAK_ORDERINGS.findIndex((w) => w.every((r, i) => r === dense[i]));
  if (index < 0) throw new Error(`no weak ordering for ${ranks}`);
  return index;
};

const PERMS3 = [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];

// the row of the sorted tuple, read for the seats in `perm` order: seat i holds sorted position perm[i]
function permuteRow(row, perm) {
  const out = new Array(13).fill(0);
  WEAK_ORDERINGS.forEach((ranks, o) => {
    if (row[o] === 0) return;
    out[orderingIndex(perm.map((p) => ranks[p]))] += row[o];
  });
  return out;
}

/**
 * A bundle { pair, triple } over C classes. Class strength grows with the class number; `seed` picks the jitter.
 * `pairWeight(a, b)` and `tripleWeight(a, b, c)` default to lopsided symmetric weights with some impossible cells.
 * `tilt` (#498 PR-B2b) is how much a stronger class tends to rank better in a three-seat row: a large tilt makes the weak
 * class's three-way share small (an ICM fixture whose realized flop shares clip at 0).
 */
export function syntheticBundle(C, seed, {
  pairWeight, tripleWeight, jitter = 0.08, tilt = 0.4,
} = {}) {
  const rand = prng(seed);
  // pair rows of sorted pairs a <= b: [first wins, tie, second wins]
  const pairRows = new Map();
  for (let a = 0; a < C; a += 1) {
    for (let b = a; b < C; b += 1) {
      if (a === b) {
        const tie = 0.2 + 0.6 * rand();
        pairRows.set(`${a},${b}`, [(1 - tie) / 2, tie, (1 - tie) / 2]);
        continue;
      }
      const edge = 0.15 + 0.5 * ((b - a) / C) + jitter * rand(); // b is stronger
      const tie = 0.02 + 0.05 * rand();
      const lose = Math.min(0.95, 0.5 + edge / 2);
      pairRows.set(`${a},${b}`, [1 - lose - tie, tie, lose].map((x) => Math.max(x, 0.001)));
    }
  }
  const normalize = (row) => { const s = row.reduce((x, y) => x + y, 0); return row.map((x) => x / s); };
  for (const [key, row] of pairRows) pairRows.set(key, normalize(row));
  const pairRow = (a, b) => (a <= b ? pairRows.get(`${a},${b}`) : [...pairRows.get(`${b},${a}`)].reverse());

  // triple rows of sorted triples: random weights over the 13 orderings tilted toward the stronger classes
  const tripleRows = new Map();
  for (let a = 0; a < C; a += 1) {
    for (let b = a; b < C; b += 1) {
      for (let c = b; c < C; c += 1) {
        const tuple = [a, b, c];
        let row = WEAK_ORDERINGS.map((ranks) => {
          let w = 0.02 + jitter * rand();
          // a seat with the stronger class tends to rank better
          for (let i = 0; i < 3; i += 1) w *= 1 + tilt * (tuple[i] / C) * (2 - ranks[i]);
          if (new Set(ranks).size < 3) w *= 0.3; // ties are rarer
          return w;
        });
        // equal classes: average over the orders that keep the tuple
        const keep = PERMS3.filter((p) => p.every((q, i) => tuple[q] === tuple[i]));
        if (keep.length > 1) {
          const sum = new Array(13).fill(0);
          for (const p of keep) permuteRow(row, p).forEach((x, o) => { sum[o] += x; });
          row = sum;
        }
        tripleRows.set(tuple.join(','), normalize(row));
      }
    }
  }
  const tripleRow = (...seats) => {
    const sorted = [...seats].sort((x, y) => x - y);
    const used = [false, false, false];
    const perm = seats.map((cls) => {
      const p = sorted.findIndex((s, i) => s === cls && !used[i]);
      used[p] = true;
      return p;
    });
    return permuteRow(tripleRows.get(sorted.join(',')), perm);
  };

  const pw = pairWeight ?? ((a, b) => (a === b ? 1 : 2 + ((a + b) % 3)));
  const tw = tripleWeight ?? ((a, b, c) => {
    if (a === b && b === c) return 0; // like three aces
    const s = a + b + c;
    return 1 + (s % 4);
  });
  return {
    pair: {
      players: 2, classes: C, rankVectors: PAIR_RANKS, cardModel: 'synthetic', stdErrBound: 0,
      weight: pw,
      outcomes: (a, b) => {
        if (pw(a, b) === 0) throw new RangeError(`pair ${a},${b} cannot be dealt`);
        return pairRow(a, b);
      },
    },
    triple: {
      players: 3, classes: C, rankVectors: WEAK_ORDERINGS, cardModel: 'synthetic', stdErrBound: 0,
      weight: tw,
      outcomes: (a, b, c) => {
        if (tw(a, b, c) === 0) throw new RangeError(`triple ${a},${b},${c} cannot be dealt`);
        return tripleRow(a, b, c);
      },
    },
  };
}

/** The same rows as raw numbers for P2's independentModel: marginal weights, pair rows, triple rows (unnormalized). */
export function independentInput(C, seed, { marginal, tilt } = {}) {
  const { pair, triple } = syntheticBundle(C, seed, tilt === undefined ? {} : { tilt });
  const weight = marginal ?? Array.from({ length: C }, (_, c) => 1 + (c % 3));
  const pairRaw = new Float64Array(C * C * 3);
  const tripleRaw = new Float64Array(C ** 3 * 13);
  for (let a = 0; a < C; a += 1) {
    for (let b = 0; b < C; b += 1) {
      pair.outcomes(a, b).forEach((p, o) => { pairRaw[(a * C + b) * 3 + o] = p; });
      for (let c = 0; c < C; c += 1) {
        const cell = (a * C + b) * C + c;
        if (triple.weight(a, b, c) === 0) continue; // a chop in the model
        // P2 stores each row over its largest entry, rounded to Float32: the stored row no longer adds up to one
        triple.outcomes(a, b, c).forEach((p, o) => { tripleRaw[cell * 13 + o] = p; });
      }
    }
  }
  return { classes: C, weight, pair: pairRaw, triple: tripleRaw };
}
