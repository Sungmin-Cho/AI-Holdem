// What a tournament's displays say about its prizes (issue 406): the places taken, what each
// pays, and the prize money the players still in play can expect (ICM, shared/icm.js). Shares
// are parts of PAYOUT_SCALE of the prize pool. Public stacks and the public payout structure
// only: no card is read. Server side: the browser gets the numbers, not this module.
import { endedInsideAHand, finalStackOf } from './final-stacks.js';
import { icmEquities } from './icm.js';
import { normalizePayouts, PAYOUT_SCALE, payoutsOf, placeBusts, prizeForPlace, remainingPrizes } from './payouts.js';

// A share to a millionth of a part: the last bits of a sum are noise, and they would put a share
// that is exactly the half of a shown decimal on either side of it.
const settled = (parts) => Math.round(parts * 1e6) / 1e6;

// ICM for the players still in play, `rows` of { playerId, stack } with chips: they play for
// places 1..rows.length, whatever was paid below. Its sums depend, in their last bits, on the
// order of the stacks, so they are taken largest first and each size of stack has one value:
// the same table reads the same wherever it is shown, and so do equal stacks in it.
function equitiesOf(payouts, rows) {
  const stacks = rows.map((row) => row.stack).sort((a, b) => b - a);
  const shares = icmEquities(stacks, remainingPrizes(payouts, rows.length));
  return Object.fromEntries(rows.map((row) => [row.playerId, settled(shares[stacks.indexOf(row.stack)])]));
}

const chips = (value) => Number.isSafeInteger(value) && value >= 0;

/** Each dealt player's share before and after one hand. After it, a player it eliminated has
 * the prize of the place it took, and the others play for the places above. Throws for a hand
 * that does not give every dealt player's stack after it, that leaves chips with a player not
 * dealt in, or whose chips do not add up. */
export function handEquities(payouts, { startStacks, endStacks }) {
  const dealt = Object.entries(startStacks).filter(([, stack]) => stack !== 0).map(([playerId, stack]) => ({ playerId, stack }));
  const sum = (stackOf) => dealt.reduce((total, row) => total + stackOf(row), 0);
  if (!dealt.every((row) => chips(row.stack) && Object.hasOwn(endStacks, row.playerId))
    || !Object.entries(endStacks).every(([playerId, stack]) => chips(stack) && (stack === 0 || startStacks[playerId] > 0))
    || sum((row) => row.stack) !== sum((row) => endStacks[row.playerId])) throw new TypeError('the stacks of a whole hand');
  const left = dealt.filter((row) => endStacks[row.playerId] > 0);
  const asBust = (row) => ({ playerId: row.playerId, startStack: row.stack });
  const placed = placeBusts({ busted: dealt.filter((row) => !left.includes(row)).map(asBust), survivors: left.map(asBust) });
  const end = equitiesOf(payouts, left.map((row) => ({ playerId: row.playerId, stack: endStacks[row.playerId] })));
  for (const row of placed) end[row.playerId] = prizeForPlace(payouts, row.place, row.placeTo);
  return { start: equitiesOf(payouts, dealt), end: Object.fromEntries(dealt.map((row) => [row.playerId, end[row.playerId]])) };
}

// The structure the state records, or null for one this table could not have been given (a
// hand-edited file: the engine deals no hand under it).
function storedPayouts(state) {
  try {
    return state.config.payouts === undefined ? payoutsOf({}) : normalizePayouts(state.config.payouts, { seats: state.seats.length });
  } catch {
    return null;
  }
}

// The places taken so far, and no others: from last place up to the number still in play, and
// first place once one is left; a shared place has exactly as many rows as places it covers.
function placesHold(rows, seats) {
  const alive = seats.filter((seat) => seat.out !== true);
  const expected = alive.length === 1 ? seats : seats.filter((seat) => seat.out === true);
  const ids = rows.map((row) => row?.playerId);
  if (ids.length !== expected.length || !expected.every((seat) => ids.includes(seat.playerId))) return false;
  if (!rows.every((row) => Number.isInteger(row.place) && Number.isInteger(row.placeTo))) return false;
  if (alive.length === 1 && rows.find((row) => row.playerId === alive[0].playerId).placeTo !== 1) return false;
  const first = seats.length - rows.length + 1;
  const count = (holds) => rows.filter(holds).length;
  return rows.every(({ place, placeTo }) => place === first + count((row) => row.place < place)
    && placeTo === place + count((row) => row.place === place) - 1);
}

/** The places taken and what they pay, public facts; null for a game that records none (cash,
 * whatever its file holds, and tournaments from before placements) or whose payout structure
 * cannot be read. Rows that are not exactly this table's places (a seat out without one: its
 * game was carried on by an older version; a hand-edited file) leave them incomplete: none is
 * given rather than a guess. */
export function placementsOf(state) {
  if (!Array.isArray(state?.placements) || !Array.isArray(state.seats) || state.config?.mode === 'cash-training') return null;
  const payouts = storedPayouts(state);
  if (!payouts) return null;
  const holds = placesHold(state.placements, state.seats);
  return {
    payouts,
    ranking: holds ? 'recorded' : 'incomplete',
    placements: holds ? state.placements.map((row) => ({
      playerId: row.playerId, place: row.place, placeTo: row.placeTo, prize: prizeForPlace(payouts, row.place, row.placeTo),
    })) : [],
  };
}

// The chips the players in play hold, and since when: the stacks a hand in progress started
// with (its blinds, ante and bets are still the players' to win back), the settled stacks
// between hands, and after an abort, whose open hand settles nothing, the last finished hand's.
function chipsOf(state) {
  if (state.hand) return { basis: 'hand-start', stackOf: (seat) => state.hand.startStacks[seat.playerId] };
  if (state.result !== 'abort') return { basis: 'settled', stackOf: (seat) => seat.stack };
  if (state.lastHand) {
    // Read as it was stored unless the game was ended inside a hand.
    const inside = endedInsideAHand(state);
    return { basis: 'last-hand', stackOf: (seat) => (inside ? finalStackOf(state, seat) : state.lastHand.endStacks[seat.playerId]) };
  }
  return { basis: null };
}

/** placementsOf, and for each player in play the chips, their share of all chips and the ICM
 * equity: the host's own displays (the HUD). Without every one of those stacks there is no
 * basis and no equity. */
export function standingsOf(state) {
  const read = placementsOf(state);
  if (!read) return null;
  try {
    const { basis, stackOf } = chipsOf(state);
    const rows = state.seats.filter((seat) => seat.out !== true).map((seat) => ({ playerId: seat.playerId, stack: stackOf(seat) }));
    if (basis && rows.every((row) => chips(row.stack) && row.stack > 0)) {
      const total = rows.reduce((sum, row) => sum + row.stack, 0);
      const equities = equitiesOf(read.payouts, rows);
      return { ...read, basis, seats: rows.map((row) => ({ ...row, chipShare: settled(row.stack / total * PAYOUT_SCALE), equity: equities[row.playerId] })) };
    }
  } catch { /* stacks that cannot be read */ }
  return { ...read, basis: null, seats: [] };
}
