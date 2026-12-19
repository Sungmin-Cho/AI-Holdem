// Exact Malmuth-Harville equities of a table inside a field whose players all hold the same stack (#472 PR-A).
//
// A state is (mask, j): the table seats in `mask` and j field players have taken the places so far, place |mask| + j.
// The next place goes to table seat x with probability stack(x) / R and to some field player with probability
// (M - j) m / R, R = the chips of everybody not yet placed. Field players are interchangeable, so j is all that is
// kept of them. Transitions go from (mask, j) to (mask | x, j) or to (mask, j + 1), so with j outside and mask inside,
// both predecessors of a state come before it and two slices of 2^s numbers are the whole memory. Time is
// O(min(M, K - 1) * 2^s * s). There is no sampling: the only error is the model (all field stacks equal).
// Pure; it imports nothing.

/**
 * `chips`: the table's stacks (whole chips; a seat with 0 is busted and finishes below everyone who is not, at most
 * one such seat), `fieldPlayers` M >= 1 players holding `fieldStack` each, `prizes` place 1 first (places past the
 * list pay nothing). Returns `{ equities, fieldEquity }` in prize units, one equity per table seat.
 */
export function exactEqualField(chips, fieldPlayers, fieldStack, prizes) {
  const seats = chips.length;
  const liveSeats = [];
  for (let i = 0; i < seats; i += 1) if (chips[i] > 0) liveSeats.push(i);
  const dead = seats - liveSeats.length;
  if (dead > 1) throw new RangeError('at most one busted seat');
  const s = liveSeats.length;
  const c = Float64Array.from(liveSeats, (i) => chips[i]);
  const size = 1 << s;
  const taken = new Float64Array(size);
  const placed = new Uint8Array(size);
  for (let mask = 1; mask < size; mask += 1) {
    const low = 31 - Math.clz32(mask & -mask);
    const rest = mask & (mask - 1);
    taken[mask] = taken[rest] + c[low];
    placed[mask] = placed[rest] + 1;
  }
  const tableChips = size > 1 ? taken[size - 1] : 0;
  const k = prizes.length;
  let cur = new Float64Array(size);
  let next = new Float64Array(size);
  cur[0] = 1;
  // Equities are sums of millions of small positive terms: a compensated (Neumaier) sum keeps the pool conserved to
  // the last bits, where a plain sum drifts by more than 1e-12 of the pool for a field of 10,000.
  const equity = new Float64Array(s);
  const equityLost = new Float64Array(s);
  let fieldEquity = 0;
  let fieldLost = 0;
  const last = Math.min(fieldPlayers, k - 1);
  for (let j = 0; j <= last; j += 1) {
    next.fill(0);
    const fieldLeft = fieldPlayers - j;
    const fieldChips = fieldLeft * fieldStack;
    for (let mask = 0; mask < size; mask += 1) {
      const p = cur[mask];
      if (p === 0) continue;
      const place = placed[mask] + j;
      if (place >= k) continue;
      const remaining = tableChips - taken[mask] + fieldChips;
      if (!(remaining > 0)) continue;
      const prize = prizes[place];
      const share = p / remaining;
      if (fieldLeft > 0) {
        const q = share * fieldChips;
        const term = q * prize;
        const sum = fieldEquity + term;
        fieldLost += Math.abs(fieldEquity) >= Math.abs(term) ? (fieldEquity - sum) + term : (term - sum) + fieldEquity;
        fieldEquity = sum;
        next[mask] += q;
      }
      for (let b = 0; b < s; b += 1) {
        const bit = 1 << b;
        if (mask & bit) continue;
        const q = share * c[b];
        const term = q * prize;
        const sum = equity[b] + term;
        equityLost[b] += Math.abs(equity[b]) >= Math.abs(term) ? (equity[b] - sum) + term : (term - sum) + equity[b];
        equity[b] = sum;
        cur[mask | bit] += q;
      }
    }
    const swap = cur; cur = next; next = swap;
  }
  const out = new Array(seats).fill(0);
  liveSeats.forEach((seat, index) => { out[seat] = equity[index] + equityLost[index]; });
  if (dead === 1) {
    const place = s + fieldPlayers; // below every player still in
    const bustedPrize = place < k ? prizes[place] : 0;
    for (let i = 0; i < seats; i += 1) if (chips[i] === 0) out[i] = bustedPrize;
  }
  return { equities: out, fieldEquity: fieldEquity + fieldLost };
}
