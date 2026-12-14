import { fullAnteAttainable, uncalledReturnsMatch } from '../shared/hand-replay.js';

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
// and every payment of an ante hand (blinds, ante, calls, raises to) funds its pots and
// uncalled returns exactly, so no ante amount is printed that the chips did not pay.
// Hands of other rules are exported as before.
function anteHandMismatch(hand) {
  const start = Object.fromEntries(hand.seats.map((seat) => [seat.playerId, seat.stack]));
  // At most one row (the big blind's), and the two blind rows are the seats the button
  // names among the seats dealt in, each posting the level's blind or its whole stack.
  if (hand.antes.length > 1) return 'more than one ante row';
  if (!hand.blinds.every((blind) => Number.isInteger(blind) && blind >= 1)) return 'blinds are not chip counts';
  // The closed row the engine writes, of a positive amount: its payer, amount and all-in
  // mark are then checked against the big blind below.
  if ([...hand.antes].some((row) => !isPlainObject(row) || Object.keys(row).length !== 3 || !(row.amount > 0))) return 'ante row is not closed';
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
  let paid = 0;
  for (const row of [...hand.posts, ...hand.antes]) paid += row.amount;
  let street = 'preflop';
  let bets = Object.fromEntries(hand.posts.map((post) => [post.playerId, post.amount]));
  // Live contributions (the ante is dead): the uncalled return is the engine's.
  const contrib = Object.fromEntries(hand.seats.map((seat) => [seat.playerId, 0]));
  for (const post of hand.posts) contrib[post.playerId] += post.amount;
  for (const action of hand.actions) {
    if (action.street !== street) {
      street = action.street;
      bets = {};
    }
    const before = bets[action.playerId] ?? 0;
    if (action.action === 'call') {
      paid += action.amount;
      bets[action.playerId] = before + action.amount;
      contrib[action.playerId] = (contrib[action.playerId] ?? 0) + action.amount;
    } else if (action.action === 'raise') {
      paid += action.amount - before;
      bets[action.playerId] = action.amount;
      contrib[action.playerId] = (contrib[action.playerId] ?? 0) + action.amount - before;
    }
  }
  if (!uncalledReturnsMatch(hand.uncalledReturns, contrib)) return 'uncalled return is not the engine\'s';
  let funded = 0;
  for (const pot of hand.pots ?? []) funded += pot.amount;
  for (const amount of Object.values(hand.uncalledReturns)) funded += amount;
  return paid === funded ? null : 'ante hand payments do not match its pots';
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
    if (!LEGAL_ACTIONS.has(action.action)) {
      return { exportStatus: 'unsupported', reason: 'nonstandard action' };
    }
    if (action.action === 'raise' && !Number.isFinite(action.currentBet)) {
      return { exportStatus: 'unsupported', reason: 'legacy archive: raise without currentBet' };
    }
  }
  if (hand.antes !== undefined) {
    const mismatch = Array.isArray(hand.antes) ? anteHandMismatch(hand) : 'ante rows are not a list';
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
