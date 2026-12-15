import { anteLedgerHolds, fullAnteAttainable } from '../shared/hand-replay.js';

export const EXPORT_MAX_BYTES = 4 * 1024 * 1024;

// unsupported: record the reason and exclude the hand from rendered text.
// warning: record the reason but keep the hand in rendered text.
const LEGAL_ACTIONS = new Set(['fold', 'check', 'call', 'raise']);

function isPlainObject(value) {
  return value !== null
    && typeof value === 'object'
    && Object.getPrototypeOf(value) === Object.prototype;
}

// Rules v3 (issue 406): the ante row is the big blind's, paid from what its blind left,
// and every payment of an ante hand (blinds, ante, calls, raises to) comes out of the
// seats' stacks and funds its pots, returns and end stacks exactly, so no ante amount is
// printed that the chips did not pay.
// Hands of other rules are exported as before.
function anteHandMismatch(hand) {
  // A seat row names its seat by a string: any other key would look up the same stack as
  // the string it reads as. A hole in the list is no seat row.
  if (Array.from(hand.seats).some((seat) => !isPlainObject(seat) || typeof seat.playerId !== 'string')) return 'seat rows are not closed';
  const start = Object.fromEntries(hand.seats.map((seat) => [seat.playerId, seat.stack]));
  // The seat list and the starting stacks the ledger reads are one record of the same
  // chips: the same seats, the same stacks.
  const stacks = isPlainObject(hand.startStacks) ? hand.startStacks : {};
  const listed = new Set(hand.seats.map((seat) => seat.playerId));
  if (listed.size !== hand.seats.length || Object.keys(stacks).length !== listed.size
    || hand.seats.some((seat) => !Object.hasOwn(stacks, seat.playerId) || stacks[seat.playerId] !== seat.stack)) {
    return 'seats and starting stacks do not agree';
  }
  // At most one row (the big blind's), and the two blind rows are the seats the button
  // names among the seats dealt in, each posting the level's blind or its whole stack.
  if (hand.antes.length > 1) return 'more than one ante row';
  if (!hand.blinds.every((blind) => Number.isInteger(blind) && blind >= 1)) return 'blinds are not chip counts';
  // The closed row the engine writes, of a positive amount: its payer, amount and all-in
  // mark are then checked against the big blind below.
  // Nothing is read from a value that only coerces to a number or a name.
  if ([...hand.antes].some((row) => !isPlainObject(row) || Object.keys(row).length !== 3 || typeof row.playerId !== 'string'
    || !Number.isSafeInteger(row.amount) || row.amount <= 0 || typeof row.allIn !== 'boolean')) return 'ante row is not closed';
  const blindSeats = blindSeatsOfHand(hand);
  if (!blindSeats || hand.posts.length !== 2 || [0, 1].some((index) => {
    const post = hand.posts[index];
    return post?.playerId !== blindSeats[index] || post.amount !== Math.min(start[post.playerId], hand.blinds[index])
      || post.allIn !== (post.amount === start[post.playerId]);
  })) {
    return 'blind rows are not the hand\'s blinds';
  }
  const blind = hand.posts[1];
  // A big blind with chips left after its blind pays the ante: no row means its blind
  // took the whole stack.
  if ((hand.antes.length === 0) !== (start[blind.playerId] === blind.amount)) return 'ante row is missing or not owed';
  for (const row of hand.antes) {
    const left = (start[row.playerId] ?? 0) - (blind?.amount ?? 0);
    if (row.playerId !== blind?.playerId || row.amount > left || row.amount > (blind?.amount ?? 0)
      || row.allIn !== (row.amount === left) || (!row.allIn && !fullAnteAttainable(blind.amount, row.amount))) {
      return 'ante row is not the big blind\'s';
    }
  }
  // Every payment, seat by seat, against its pots, returns and stacks (the shared reader's
  // own check).
  return anteLedgerHolds(hand, hand.antes) ? null : 'ante hand payments do not match its pots and stacks';
}

// The small and big blind seats: in table order among the seats dealt in, the seat after
// the button and the next (heads-up the button posts the small blind).
function blindSeatsOfHand(hand) {
  if (!Array.isArray(hand.tableSeats)) return null;
  const dealt = new Set(hand.seats.map((seat) => seat.playerId));
  const order = hand.tableSeats.filter((playerId) => dealt.has(playerId));
  const button = order.indexOf(hand.button);
  if (button < 0 || order.length < 2) return null;
  const small = order.length === 2 ? button : (button + 1) % order.length;
  return [order[small], order[(small + 1) % order.length]];
}

// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function validateCanonicalHand(hand) {
  if (!hand || !Number.isInteger(hand.handNo)) {
    return { exportStatus: 'unsupported', reason: 'missing handNo' };
  }
  if (!Array.isArray(hand.seats) || hand.seats.length < 2) {
    return { exportStatus: 'unsupported', reason: 'not enough seats' };
  }
  if (!Array.isArray(hand.blinds) || hand.blinds.length !== 2) {
    return { exportStatus: 'unsupported', reason: 'missing blinds' };
  }
  if (!Array.isArray(hand.posts)) {
    return { exportStatus: 'unsupported', reason: 'legacy archive: missing posts' };
  }
  if (hand.antes === null) {
    return { exportStatus: 'unsupported', reason: 'unknown rules version or ante rows' };
  }
  // An ante hand names its rules version and carries its ante list; a hand without either
  // is an older one, which has neither.
  if ((hand.rulesVersion !== undefined && hand.rulesVersion !== 3) || (hand.rulesVersion === 3) !== (hand.antes !== undefined)) {
    return { exportStatus: 'unsupported', reason: 'ante rows and rules version do not agree' };
  }
  if (!isPlainObject(hand.uncalledReturns)) {
    return { exportStatus: 'unsupported', reason: 'legacy archive: missing uncalledReturns' };
  }
  if (!Array.isArray(hand.actions)) {
    return { exportStatus: 'unsupported', reason: 'legacy archive: missing actions' };
  }
  for (const action of hand.actions) {
    // A row that is not an action is no standard action (nothing is read from it).
    if (!isPlainObject(action) || !LEGAL_ACTIONS.has(action.action)) {
      return { exportStatus: 'unsupported', reason: 'nonstandard action' };
    }
    if (action.action === 'raise' && !Number.isFinite(action.currentBet)) {
      return { exportStatus: 'unsupported', reason: 'legacy archive: raise without currentBet' };
    }
  }
  if (hand.antes !== undefined) {
    // A row this check cannot read (one that throws when read) is a hand it cannot vouch for.
    let mismatch;
    try {
      mismatch = Array.isArray(hand.antes) ? anteHandMismatch(hand) : 'ante rows are not a list';
    } catch {
      mismatch = 'ante hand is not readable';
    }
    if (mismatch) return { exportStatus: 'unsupported', reason: mismatch };
  }
  return { exportStatus: 'ok' };
}

export function warningsFor(hand) {
  const sum = (stacks) => Object.values(stacks ?? {}).reduce((total, value) => total + value, 0);
  if (sum(hand.startStacks) !== sum(hand.endStacks)) {
    return { exportStatus: 'warning', reason: 'chip conservation mismatch' };
  }
  return null;
}
