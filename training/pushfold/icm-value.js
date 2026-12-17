// ICM values for the push/fold solver of #413 (PR-B2a): what a hand is worth in prize units when chips are not
// chips, the chip-equivalent utility the solver maximizes, and the bubble factor shown next to it.
//
// Hand values: the seats that end with chips share the top places by the Malmuth-Harville ICM (shared/icm.js);
// the seats the hand busted take the places below them, a larger starting stack finishing higher and equal
// starting stacks sharing the places they cover (shared/payouts.js placeBusts, the same rule the engine applies).
// The utility of a hand for a seat is the change of its value in units of chips: (V(end) - V(start)) * chips / pool.
import { icmEquities } from '../../shared/icm.js';
import { placeBusts, prizeForPlace } from '../../shared/payouts.js';
import { SCALE } from './pf-game.js';

export { SCALE };

function invalid(message) {
  const error = new Error(`ICM_INVALID: ${message}`);
  error.code = 'ICM_INVALID';
  return error;
}

function wholeList(list, name) {
  if (!Array.isArray(list)) throw invalid(`${name} must be a list`);
  const copy = [];
  for (let i = 0; i < list.length; i += 1) { // by index: a hole is not a value
    if (!Number.isSafeInteger(list[i]) || list[i] < 0) throw invalid(`${name} must be non-negative whole numbers`);
    copy.push(list[i]);
  }
  return copy;
}

/** True when only first place pays (a pool with nothing below first place, or no second place). */
export function winnerTakeAll(prizes) {
  const list = wholeList(prizes, 'prizes');
  for (let place = 1; place < list.length; place += 1) if (list[place] !== 0) return false;
  return true;
}

/**
 * Value of every seat in prize units when the hand ends with `end` chips (any common scale) from `start` chips.
 * A seat with no chips left finished below the seats that kept chips.
 */
function valuesOf(start, end, prizes) {
  if (start.length !== end.length) throw new TypeError('start and end need one entry per seat');
  if (!Number.isSafeInteger(start.reduce((a, b) => a + b, 0))) throw invalid('the chips in play must add up to a safe integer');
  const n = start.length;
  const out = icmEquities(end, prizes); // refuses more than nine seats or places and non-integers
  const busted = [];
  const survivors = [];
  for (let seat = 0; seat < n; seat += 1) {
    if (start[seat] === 0) { // a seat without chips is not at the table: no place, no prize
      if (end[seat] !== 0) throw invalid(`seat ${seat} has no chips to start with but ends with some`);
      out[seat] = 0;
      continue;
    }
    (end[seat] === 0 ? busted : survivors).push({ playerId: String(seat), startStack: start[seat] });
  }
  if (busted.length > 0) {
    const shares = { shares: prizes };
    for (const row of placeBusts({ busted, survivors })) {
      if (row.playerId === undefined || busted.every((b) => b.playerId !== row.playerId)) continue;
      out[Number(row.playerId)] = prizeForPlace(shares, row.place, row.placeTo);
    }
  }
  return out;
}

/** Hand values in prize units. `start` is chips, `end` the end stacks in 1/2520 chip, `prizes` whole units by place. */
export function handValues(start, end, prizes) {
  wholeList(start, 'stacks');
  wholeList(end, 'end stacks');
  return valuesOf(start, end, wholeList(prizes, 'prizes'));
}

/** Utility of a hand per seat in chips: the value change scaled by chips per prize unit; zero-sum. */
export function icmUtility(start, end, prizes) {
  const stacks = wholeList(start, 'stacks');
  const after = wholeList(end, 'end stacks');
  const places = wholeList(prizes, 'prizes');
  if (stacks.length !== after.length) throw new TypeError('start and end need one entry per seat');
  const pool = places.reduce((a, b) => a + b, 0);
  if (!(pool > 0)) throw invalid('the prizes must add up to a positive number');
  const chips = stacks.reduce((a, b) => a + b, 0);
  const now = valuesOf(stacks, stacks.map((s) => s * SCALE), places);
  const then = valuesOf(stacks, after, places);
  return then.map((value, seat) => ((value - now[seat]) * chips) / pool);
}

// Worst-case operation count of icmEquities for n seats: one pass over 2^n subsets with n extensions each and a few
// operations per extension, plus the sums (read from the loops of shared/icm.js).
const errorUnits = (n) => 5 * n * 2 ** (n - 1) + 2 * n;
const EPS = 2 ** -52;
const RELATIVE_WIDTH = 1e-9;

/**
 * How much more the hero loses than gains by risking the smaller of the two stacks against the villain:
 * (value now - value after a loss) / (value after a win - value now), for a wager that wins or loses the same number of
 * chips. Under ICM the hero needs a win chance of bf/(bf + 1) to break even (chip EV needs one half).
 * `status` is 'ok', 'flat' (every paying place pays the same), 'no-contest' (same seat or no chips) or
 * 'numerical-limit' (the value differences are too small for the ICM arithmetic to tell the ratio to 1e-9).
 */
export function bubbleFactor(stacks, prizes, hero, villain) {
  const all = wholeList(stacks, 'stacks');
  const list = wholeList(prizes, 'prizes');
  for (const seat of [hero, villain]) {
    if (!Number.isInteger(seat) || seat < 0 || seat >= all.length) throw new RangeError('hero and villain must be seat numbers');
  }
  icmEquities(all, list); // the shared module's limits and validation apply before any shortcut below
  const none = (status) => ({ status, bf: null, interval: null });
  if (hero === villain || all[hero] === 0 || all[villain] === 0) return none('no-contest');
  const seats = all.map((s, i) => [s, i]).filter(([s]) => s > 0);
  const k = seats.length;
  const chips = seats.map(([s]) => s);
  const h = seats.findIndex(([, i]) => i === hero);
  const v = seats.findIndex(([, i]) => i === villain);
  const padded = Array.from({ length: k }, (_, place) => list[place] ?? 0);
  const floor = Math.min(...padded);
  const shifted = padded.map((p) => p - floor);
  if (shifted.every((p) => p === 0)) return none('flat');
  if (k === 2 || shifted.slice(1).every((p) => p === 0)) return { status: 'ok', bf: 1, interval: [1, 1] };
  const e = Math.min(chips[h], chips[v]);
  const move = (sign) => chips.map((c, i) => (i === h ? c + sign * e : i === v ? c - sign * e : c));
  const at = (end) => valuesOf(chips, end, shifted)[h];
  const now = at(chips);
  const dLose = now - at(move(-1));
  const dWin = at(move(1)) - now;
  const eps = errorUnits(k) * EPS * shifted.reduce((a, b) => a + b, 0);
  const bf = dLose / dWin;
  if (!(dWin > 2 * eps && dLose > 2 * eps)) return { status: 'numerical-limit', bf: null, interval: null };
  const lo = (dLose - 2 * eps) / (dWin + 2 * eps);
  const hi = (dLose + 2 * eps) / (dWin - 2 * eps);
  const interval = [lo, hi];
  if (!((hi - lo) / lo <= RELATIVE_WIDTH)) return { status: 'numerical-limit', bf: null, interval };
  return { status: 'ok', bf, interval };
}

/** The extra win chance over one half that the hero needs: bf / (bf + 1) - 1/2. */
export function riskPremium(bf) {
  if (bf === null || bf === undefined) return null;
  return bf / (bf + 1) - 0.5;
}
