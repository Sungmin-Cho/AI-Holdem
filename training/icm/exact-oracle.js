// A reference for the estimators of this folder (#472): the exact Malmuth-Harville equities of up to 20 players, by the
// same subset dynamic programming as shared/icm.js with only its nine-seat limit lifted. Tests and the error-table
// script read it; no service does. It is anchored where both exist: for nine players or fewer it gives exactly what
// `icmEquities` gives (a test holds that), so a result above nine players is the same algorithm on a larger set.
// Stacks that are not whole chips (the average of a field) are allowed; their remaining chips are then summed from the
// players still in, never taken as total minus the placed ones (a subtraction that is exact only for whole chips and
// can cancel to zero or to nonsense for stacks of very different sizes). Pure; it imports the list reader only.

import { readList } from './input.js';

export const ORACLE_MAX_PLAYERS = 20;
// Up to this many players the result is bit for bit that of shared/icm.js (its limit); past it each equity also carries
// the low bits its sum loses (Neumaier): an equity there is a sum of up to 2^19 terms, and the plain sums of twenty
// equal stacks miss the pool by several 1e-12 of it.
const SHARED_MAX_PLAYERS = 9;

function invalid(message) {
  const error = new Error(`FIELD_ICM_INVALID: ${message}`);
  error.code = 'FIELD_ICM_INVALID';
  return error;
}

const copyOf = (value, min, max, message) => readList(value, min, max, message, invalid);

/**
 * Equities in prize units of `stacks` (positive finite numbers, one per player, at most 20; whole chips take the same
 * arithmetic path as shared/icm.js) for `prizes` (place 1 first,
 * non-negative safe integers; places past the list pay nothing). The cost is O(2^n * n) time and 2^n * 17 bytes.
 */
export function oracleEquities(stackList, prizeList) {
  // every length and every entry is read once into a copy: what is checked is what is computed with
  const stacks = copyOf(stackList, 1, ORACLE_MAX_PLAYERS, `stacks must list 1 to ${ORACLE_MAX_PLAYERS} players`);
  const prizes = copyOf(prizeList, 1, Number.MAX_SAFE_INTEGER, 'prizes must list at least one place');
  const n = stacks.length;
  let total = 0;
  let whole = true;
  for (let i = 0; i < n; i += 1) {
    if (!(typeof stacks[i] === 'number' && stacks[i] > 0 && Number.isFinite(stacks[i]))) throw invalid('stacks must be positive finite numbers');
    if (!Number.isSafeInteger(stacks[i])) whole = false;
    total += stacks[i];
  }
  if (!Number.isFinite(total)) throw invalid('the chips must add up to a finite number');
  if (whole && !Number.isSafeInteger(total)) whole = false; // a total past 2^53 cannot be subtracted from exactly
  let pool = 0;
  for (let i = 0; i < prizes.length; i += 1) {
    if (!Number.isSafeInteger(prizes[i]) || prizes[i] < 0) throw invalid('prizes must be non-negative whole units');
    pool += prizes[i];
  }
  if (!Number.isSafeInteger(pool)) throw invalid('the prizes must add up to a safe integer');
  const size = 1 << n;
  const probability = new Float64Array(size);
  const taken = new Float64Array(size);
  const placed = new Uint8Array(size);
  const sums = whole ? null : new Float64Array(size); // chips of each subset, summed from its members
  const equity = new Float64Array(n);
  const lost = n > SHARED_MAX_PLAYERS ? new Float64Array(n) : null;
  probability[0] = 1;
  for (let mask = 1; mask < size; mask += 1) {
    const low = 31 - Math.clz32(mask & -mask);
    const rest = mask & (mask - 1);
    taken[mask] = taken[rest] + stacks[low];
    if (sums !== null) {
      sums[mask] = sums[rest] + stacks[low];
      if (!Number.isFinite(sums[mask])) throw invalid('a subset of the stacks adds up past the largest number'); // a finite total in one order can overflow in another
    }
    placed[mask] = placed[rest] + 1;
  }
  const paid = Math.min(n, prizes.length);
  for (let mask = 0; mask < size; mask += 1) {
    const p = probability[mask];
    const place = placed[mask];
    if (p === 0 || place >= paid) continue;
    const remaining = whole ? total - taken[mask] : sums[(size - 1) ^ mask];
    const prize = prizes[place];
    for (let j = 0; j < n; j += 1) {
      const bit = 1 << j;
      if (mask & bit) continue;
      const next = whole ? p * stacks[j] / remaining : p * (stacks[j] / remaining); // the ratio first: a tiny stack must not underflow the product
      probability[mask | bit] += next;
      if (lost === null) equity[j] += next * prize;
      else {
        const term = next * prize;
        const sum = equity[j] + term;
        lost[j] += equity[j] >= term ? (equity[j] - sum) + term : (term - sum) + equity[j]; // both are never negative
        equity[j] = sum;
      }
    }
  }
  return lost === null ? Array.from(equity) : Array.from(equity, (value, j) => value + lost[j]);
}
