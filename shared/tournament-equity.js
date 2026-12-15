// What a tournament's displays say about its prizes (issue 406): the places taken, what each
// pays, and the prize money the players still in play can expect (ICM, shared/icm.js). Shares
// are parts of PAYOUT_SCALE of the prize pool. Public stacks and the public payout structure
// only: no card is read. Server side: the browser gets the numbers, not this module.
import { icmEquities } from './icm.js';
import { PAYOUT_SCALE, payoutsOf, placeBusts, prizeForPlace, remainingPrizes } from './payouts.js';

// ICM for the players still in play, `rows` of { playerId, stack } with chips: they play for
// places 1..rows.length, whatever was paid below.
function equitiesOf(payouts, rows) {
  const shares = icmEquities(rows.map((row) => row.stack), remainingPrizes(payouts, rows.length));
  return Object.fromEntries(rows.map((row, index) => [row.playerId, shares[index]]));
}

/** Each dealt player's share before and after one hand. After it, a player it eliminated has
 * the prize of the place it took, and the others play for the places above. */
export function handEquities(payouts, { startStacks, endStacks }) {
  const dealt = Object.entries(startStacks).filter(([, stack]) => stack > 0).map(([playerId, stack]) => ({ playerId, stack }));
  const left = dealt.filter((row) => endStacks[row.playerId] > 0);
  const asBust = (row) => ({ playerId: row.playerId, startStack: row.stack });
  const placed = placeBusts({ busted: dealt.filter((row) => !left.includes(row)).map(asBust), survivors: left.map(asBust) });
  const end = equitiesOf(payouts, left.map((row) => ({ playerId: row.playerId, stack: endStacks[row.playerId] })));
  for (const row of placed) end[row.playerId] = prizeForPlace(payouts, row.place, row.placeTo);
  return { start: equitiesOf(payouts, dealt), end: Object.fromEntries(dealt.map((row) => [row.playerId, end[row.playerId]])) };
}

/** The places taken and what they pay, public facts; null for a game that records none (cash,
 * and tournaments from before placements). A seat that is out without a row (its game was
 * carried on by an older version) or a row that is not one of this table's leaves the
 * placements incomplete: none is given rather than a guess. */
export function placementsOf(state) {
  if (!Array.isArray(state?.placements)) return null;
  const payouts = payoutsOf(state.config);
  const seats = state.seats;
  const alive = seats.filter((seat) => !seat.out).length;
  const seen = new Set();
  const holds = state.placements.every((row) => {
    const seat = seats.find((entry) => entry.playerId === row?.playerId);
    if (!seat || seen.has(row.playerId)) return false;
    seen.add(row.playerId);
    // Only the last one standing has a place without being out.
    if (!seat.out && alive !== 1) return false;
    return Number.isInteger(row.place) && Number.isInteger(row.placeTo)
      && row.place >= 1 && row.place <= row.placeTo && row.placeTo <= seats.length;
  }) && seats.every((seat) => !seat.out || seen.has(seat.playerId));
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
  if (state.lastHand) return { basis: 'last-hand', stackOf: (seat) => state.lastHand.endStacks[seat.playerId] };
  return { basis: null, stackOf: () => 0 };
}

/** placementsOf, and for each player in play the chips, their share of all chips and the ICM
 * equity: the host's own displays (the HUD). */
export function standingsOf(state) {
  const read = placementsOf(state);
  if (!read) return null;
  const { basis, stackOf } = chipsOf(state);
  const rows = state.seats.map((seat) => ({ playerId: seat.playerId, stack: stackOf(seat) })).filter((row) => row.stack > 0);
  if (!rows.length) return { ...read, basis: null, seats: [] };
  const chips = rows.reduce((sum, row) => sum + row.stack, 0);
  const equities = equitiesOf(read.payouts, rows);
  return {
    ...read,
    basis,
    seats: rows.map((row) => ({ ...row, chipShare: row.stack / chips * PAYOUT_SCALE, equity: equities[row.playerId] })),
  };
}
