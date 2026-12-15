// Independent Chip Model (Malmuth-Harville): the chance that a player finishes next is
// their share of the chips still in play. Pure, no imports, safe in the browser.
//
// icmEquities(stacks, prizes) gives each seat its expected prize. `stacks` are chip
// counts for up to nine seats (zero = busted, no equity); `prizes[k]` is the prize for
// place k + 1 among the players still in play (up to nine places; missing places pay nothing), in whole
// units (the app's shares are parts of 10000): fractions as small as Number.MIN_VALUE
// would underflow to zero in the products below.
//
// Exact by subset dynamic programming: p[mask] is the probability that the seats in
// `mask` took the top |mask| places in some order. Masks are visited in increasing
// order, so every mask is complete before it extends; the work is O(2^n · n).

const MAX_SEATS = 9;

function invalid(message) {
  const error = new Error(`ICM_INVALID: ${message}`);
  error.code = 'ICM_INVALID';
  return error;
}

// Each list is read once: its length once, then each element once by index, checked as it is
// read. What is checked is what is computed with, a bad or missing value is refused before any
// later one is read, and a read that throws is refused as invalid input.
function readList(list, max, countMessage, valueMessage) {
  if (!Array.isArray(list)) throw invalid(countMessage);
  let length;
  try { length = list.length; } catch { throw invalid(countMessage); }
  if (!(Number.isSafeInteger(length) && length >= 1 && length <= max)) throw invalid(countMessage);
  const copy = [];
  for (let i = 0; i < length; i += 1) {
    let value;
    try { value = list[i]; } catch { throw invalid(valueMessage); }
    if (!Number.isSafeInteger(value) || value < 0) throw invalid(valueMessage);
    copy.push(value);
  }
  return copy;
}

// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function icmEquities(stackList, prizeList) {
  const stacks = readList(stackList, MAX_SEATS, 'stacks must list 1 to 9 seats', 'stacks must be non-negative integer chips');
  // At most nine seats finish, so a tenth place is never paid.
  const prizes = readList(prizeList, MAX_SEATS, 'prizes must list 1 to 9 places', 'prizes must be non-negative whole units');
  // Bounding the whole prize pool keeps every partial equity finite (each is at most the
  // pool); the app's pools are 10000 parts.
  let pool = 0;
  for (const prize of prizes) pool += prize;
  if (!(pool <= Number.MAX_SAFE_INTEGER)) throw invalid('the prizes must add up to at most 2^53 - 1');
  const live = [];
  for (let i = 0; i < stacks.length; i += 1) if (stacks[i] > 0) live.push(i);
  if (live.length === 0) throw invalid('no seat has chips');

  const out = Array.from({ length: stacks.length }, () => 0);
  const n = live.length;
  const chips = live.map((i) => stacks[i]);
  let total = 0;
  for (const value of chips) total += value;
  // Every partial sum below is then exact, so no denominator can round to a wrong value.
  if (!Number.isSafeInteger(total)) throw invalid('the chips in play must add up to a safe integer');
  const prizeAt = (place) => (place < prizes.length ? prizes[place] : 0);
  // Places past the last paying one change nobody's equity.
  const paid = Math.min(n, prizes.length);

  const size = 1 << n;
  const probability = new Float64Array(size);
  const taken = new Float64Array(size);
  const placed = new Uint8Array(size);
  const equity = new Float64Array(n);
  probability[0] = 1;
  for (let mask = 1; mask < size; mask += 1) {
    const low = 31 - Math.clz32(mask & -mask);
    const rest = mask & (mask - 1);
    taken[mask] = taken[rest] + chips[low];
    placed[mask] = placed[rest] + 1;
  }
  for (let mask = 0; mask < size; mask += 1) {
    const p = probability[mask];
    const place = placed[mask];
    if (p === 0 || place >= paid) continue;
    const remaining = total - taken[mask];
    const prize = prizeAt(place);
    for (let j = 0; j < n; j += 1) {
      const bit = 1 << j;
      if (mask & bit) continue;
      const next = p * chips[j] / remaining;
      probability[mask | bit] += next;
      equity[j] += next * prize;
    }
  }
  for (let j = 0; j < n; j += 1) out[live[j]] = equity[j];
  return out;
}
