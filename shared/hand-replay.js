import {dealSelectionFields} from './deal-selection.js';
export const HAND_REPLAY_SCHEMA_VERSION = 1;

export const SAFE_ACTION_KEYS = Object.freeze([
  'decisionId', 'playerId', 'action', 'amount', 'street', 'potTotal',
  'callAmount', 'minRaiseTo', 'maxRaiseTo', 'board', 'stacks', 'currentBet',
]);

export const REPLAY_ACTION_KEYS = Object.freeze([
  ...SAFE_ACTION_KEYS.filter((key) => key !== 'stacks'),
  'forced', 'reasonKind', 'reason', 'note',
]);

const DECISION_KEYS = [
  'decisionId', 'street', 'position', 'holeCards', 'potBefore',
  'toCall', 'effectiveStack', 'forced', 'chosenAction', 'assistance',
  'dealSelection','dealSelectionContractVersion',
];

function replayError(message) {
  const error = new Error(`REPLAY_RECORD_INVALID: ${message}`);
  error.code = 'REPLAY_RECORD_INVALID';
  return error;
}

// Rules v3 (issue 406): the big-blind ante rows of a record, rebuilt key by key. A
// hand has at most one ante row (the big blind pays it); a row carries exactly
// playerId (a seat of the hand), amount (positive chips) and allIn. Anything else -
// an extra key, a stranger, a second row, a hole in the list - is refused, so no path
// can carry a private value out inside an ante row.
export function publicAntes(rows, seatIds) {
  const seats = new Set(seatIds);
  if (!Array.isArray(rows) || rows.length > 1) throw replayError('antes must be a list of at most one row');
  return (rows.length === 0 ? [] : [rows[0]]).map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw replayError('an ante row must be an object');
    const keys = Object.keys(row);
    if (keys.length !== 3 || !keys.includes('playerId') || !keys.includes('amount') || !keys.includes('allIn')
      || typeof row.playerId !== 'string' || !seats.has(row.playerId)
      || !Number.isSafeInteger(row.amount) || row.amount <= 0 || typeof row.allIn !== 'boolean') {
      throw replayError('an ante row has exactly a seat playerId, positive chips and allIn');
    }
    return { playerId: row.playerId, amount: row.amount, allIn: row.allIn };
  });
}

// The engine's uncalled return (engine/hand.js returnUncalled): the single largest live
// contributor gets back what nobody matched, the gap to the second largest contribution.
// The ante is dead money and is no contribution.
export function uncalledReturnOf(contrib) {
  const ranked = Object.entries(contrib).sort(([, a], [, b]) => b - a);
  const first = ranked[0]?.[1] ?? 0;
  const second = ranked[1]?.[1] ?? 0;
  // Two seats sharing the largest contribution leave nothing unmatched.
  return first > second ? { [ranked[0][0]]: first - second } : {};
}

// The returns a record or canonical hand gives match the engine's; a zero row returns
// nothing, as the browser replay and the text writer read it.
export function uncalledReturnsMatch(returns, contrib) {
  const expected = uncalledReturnOf(contrib);
  const given = Object.entries(returns ?? {}).filter(([, amount]) => amount !== 0);
  return given.length === Object.keys(expected).length && given.every(([playerId, amount]) => expected[playerId] === amount);
}

// The chips an ante hand says were paid - the blinds, the ante, then each call (the chips
// added) and raise (to an amount; bets start again each street) - are its own evidence for
// the ante, which no action names. Seat by seat they come out of what the seat brought (all
// of it exactly for the seats the engine lists all-in); together they fund the pots and
// uncalled returns; each action's recorded pot before it is the running total; the return
// is the engine's (live chips only: the ante is dead); every pot is shared out whole; and
// each seat ends with what it brought, less what it paid, plus its return and its shares.
// The exporter checks its canonical hand, which carries the same fields, with this too;
// both callers check the blind and ante rows first. Input: plain JSON values (defined at
// rulesOfRecord).
export function anteLedgerHolds(hand, antes) {
  // Every count read here is a positive chip count: a seat is dealt in only with chips, and
  // the engine records no payment of nothing (a call of nothing is a check).
  const chips = (value) => Number.isSafeInteger(value) && value > 0;
  const start = hand.startStacks ?? {};
  const seats = Object.keys(start);
  if (!Array.isArray(hand.actions) || !Array.isArray(hand.pots) || !Array.isArray(hand.allIn) || !Array.isArray(hand.folded)
    || !seats.every((playerId) => chips(start[playerId]))) return false;
  const spent = Object.fromEntries(seats.map((playerId) => [playerId, 0]));
  const contrib = { ...spent };
  const won = { ...spent };
  let paid = 0;
  const pay = (playerId, amount, live) => {
    if (!Object.hasOwn(spent, playerId) || !chips(amount)) return false;
    spent[playerId] += amount;
    if (live) contrib[playerId] += amount;
    paid += amount;
    return true;
  };
  // The blind and ante rows were checked against the hand's seats before this.
  let bets = {};
  for (const post of hand.posts) {
    pay(post.playerId, post.amount, true);
    bets[post.playerId] = post.amount;
  }
  for (const row of antes) pay(row.playerId, row.amount, false);
  // Each payment is the one the engine charges for its verb at that point (engine/hand.js
  // applyAction; the browser replay checks the same, with the turn order): a check owes
  // nothing, a call is exactly what is owed (or the whole stack, when less), a raise is to
  // more than the bet, at least a full raise unless it is the whole stack. Preflop the bet
  // is the level's big blind, even over a short big blind's post (a whole number that may pass
  // 2^53, as every reader takes a level's blinds).
  const bigBlind = Array.isArray(hand.blinds) ? hand.blinds[1] : undefined;
  if (!Number.isInteger(bigBlind) || bigBlind < 1) return false;
  let currentBet = bigBlind;
  let lastRaiseSize = bigBlind;
  const foldedSoFar = new Set();
  const behind = (playerId) => start[playerId] - spent[playerId];
  // Rules 2 and 3: a seat that is the only one left able to put chips in matches no more
  // than the most another seat still in has bet.
  const betToMatch = (playerId) => {
    const open = seats.filter((id) => !foldedSoFar.has(id) && behind(id) > 0);
    if (open.length !== 1 || open[0] !== playerId) return currentBet;
    const others = seats.filter((id) => id !== playerId && !foldedSoFar.has(id)).map((id) => bets[id] ?? 0);
    return others.length ? Math.min(currentBet, Math.max(...others)) : currentBet;
  };
  // A street closes only with every seat still in and able to pay matched (no chips are
  // left owing on it).
  const streetSettled = () => seats.filter((id) => !foldedSoFar.has(id)).length < 2
    || seats.every((id) => foldedSoFar.has(id) || behind(id) === 0 || (bets[id] ?? 0) >= betToMatch(id));
  const STREETS = ['preflop', 'flop', 'turn', 'river'];
  let street = 'preflop';
  for (const action of hand.actions) {
    // Every action is a dealt seat's, named by a string: any other key would charge the
    // same stack as the string it reads as.
    if (!action || typeof action !== 'object' || typeof action.playerId !== 'string' || !Object.hasOwn(spent, action.playerId)) return false;
    if (!['fold', 'check', 'call', 'raise'].includes(action.action)) return false;
    // Only a seat that can still act does: one that has folded, or has nothing left (all
    // in, the ante included), has no turn; and none once every other seat has folded.
    if (foldedSoFar.has(action.playerId) || behind(action.playerId) === 0
      || seats.filter((id) => !foldedSoFar.has(id)).length < 2) return false;
    if (action.potTotal !== undefined && action.potTotal !== paid) return false;
    // The stacks the engine recorded before the action are what each seat brought less
    // what it has paid (the canonical hand carries none).
    if (Object.hasOwn(action, 'stacks') && (!action.stacks || typeof action.stacks !== 'object'
      || seats.some((playerId) => action.stacks[playerId] !== start[playerId] - spent[playerId]))) return false;
    if (action.street !== street) {
      // The next street, after the one before is settled.
      if (STREETS.indexOf(action.street) !== STREETS.indexOf(street) + 1 || !streetSettled()) return false;
      street = action.street;
      bets = {};
      currentBet = 0;
      lastRaiseSize = bigBlind;
    }
    const before = bets[action.playerId] ?? 0;
    const owed = Math.min(Math.max(0, betToMatch(action.playerId) - before), behind(action.playerId));
    if (action.action === 'fold') {
      foldedSoFar.add(action.playerId);
    } else if (action.action === 'check') {
      if (owed > 0) return false;
    } else if (action.action === 'call') {
      if (owed <= 0 || action.amount !== owed) return false;
      pay(action.playerId, owed, true);
      bets[action.playerId] = before + owed;
    } else {
      // A raise is to a chip count; nothing is read from a value that only coerces to one.
      if (!chips(action.amount) || action.amount <= currentBet) return false;
      const added = action.amount - before;
      const most = before + behind(action.playerId);
      if (added > behind(action.playerId)) return false;
      const minTo = currentBet + lastRaiseSize;
      if (minTo > most ? action.amount !== most : action.amount < minTo) return false;
      if (action.amount >= minTo) lastRaiseSize = action.amount - currentBet;
      currentBet = action.amount;
      if (!pay(action.playerId, added, true)) return false;
      bets[action.playerId] = action.amount;
    }
  }
  // The last street is settled too: nothing is left owing when the hand ends.
  if (!streetSettled()) return false;
  const allIn = new Set(hand.allIn);
  // Each all-in seat is a dealt seat named by a string, as every action is.
  if (allIn.size !== hand.allIn.length || [...allIn].some((playerId) => typeof playerId !== 'string' || !Object.hasOwn(start, playerId))
    || seats.some((playerId) => spent[playerId] > start[playerId] || allIn.has(playerId) !== (spent[playerId] === start[playerId]))) {
    return false;
  }
  if (!uncalledReturnsMatch(hand.uncalledReturns, contrib)) return false;
  // The pots are the engine's (engine/sidepots.js buildPots, then addDeadMoney): each level
  // of the live chips left after the return, open to the seats still in that put in that
  // much (a level with the same seats joins the pot before it), the ante added to the
  // first. Together they are every chip paid less the return.
  // The fold list is the seats that folded in the actions, no more and no fewer.
  const folded = new Set(hand.folded);
  const foldedInActions = new Set(hand.actions.filter((action) => action.action === 'fold').map((action) => action.playerId));
  if (folded.size !== hand.folded.length || folded.size !== foldedInActions.size || [...foldedInActions].some((playerId) => !folded.has(playerId))) return false;
  const left = Object.fromEntries(seats.map((playerId) => [playerId, contrib[playerId] - (hand.uncalledReturns?.[playerId] ?? 0)]));
  // A seat still in has live chips in the pot (both blinds post, and every other seat
  // calls, raises or folds), so the first pot is open to every seat that did not fold.
  if (seats.some((playerId) => !folded.has(playerId) && !(left[playerId] > 0))) return false;
  const expected = [];
  let previous = 0;
  for (const level of [...new Set(Object.values(left).filter((chipsLeft) => chipsLeft > 0))].sort((a, b) => a - b)) {
    let amount = 0;
    const eligible = [];
    for (const playerId of seats) {
      amount += Math.max(0, Math.min(left[playerId], level) - previous);
      if (left[playerId] >= level && !folded.has(playerId)) eligible.push(playerId);
    }
    // A higher level is open to a subset of the seats of the one below, so the two are
    // the same seats when every seat of the lower one is in the higher one.
    const last = expected.at(-1);
    if (last && last.eligible.every((playerId) => eligible.includes(playerId))) last.amount += amount;
    else expected.push({ amount, eligible });
    previous = level;
  }
  // Both blinds are paid, so there is always a first level for the ante to join.
  expected[0].amount += antes.reduce((total, row) => total + row.amount, 0);
  const oddOrder = oddChipOrderOf(hand, seats);
  if (!oddOrder) return false;
  // Each recorded pot is that pot, at its own index, shared out to seats it was open to as
  // the engine shares it: the floor to each winner, then the odd chips one each in that order.
  if (hand.pots.length !== expected.length) return false;
  for (const [index, pot] of hand.pots.entries()) {
    const want = expected[index];
    if (pot?.potIndex !== index || pot.amount !== want.amount || !Array.isArray(pot.eligible) || !Array.isArray(pot.winners)
      || pot.eligible.length !== want.eligible.length || want.eligible.some((playerId) => !pot.eligible.includes(playerId))) return false;
    // Each winner once, among the seats the pot was open to (a hole in the list is no winner).
    const winners = Array.from(pot.winners);
    if (winners.length === 0 || new Set(winners.map((winner) => winner?.playerId)).size !== winners.length
      || winners.some((winner) => !want.eligible.includes(winner?.playerId))) return false;
    const ordered = winners.sort((a, b) => oddOrder.indexOf(a.playerId) - oddOrder.indexOf(b.playerId));
    const floor = Math.floor(pot.amount / ordered.length);
    if (ordered.some((winner, at) => winner.share !== floor + (at < pot.amount % ordered.length ? 1 : 0))) return false;
    for (const winner of ordered) won[winner.playerId] += winner.share;
  }
  // A seat not dealt in (out of the tournament) ends with nothing.
  const end = hand.endStacks ?? {};
  return Number.isSafeInteger(paid)
    && seats.every((playerId) => end[playerId] === start[playerId] - spent[playerId] + (hand.uncalledReturns?.[playerId] ?? 0) + won[playerId])
    && Object.keys(end).every((playerId) => Object.hasOwn(start, playerId) || end[playerId] === 0);
}

// The engine's odd-chip order (engine/hand.js oddChipOrder): clockwise from the seat after
// the button. A record and the exporter's canonical hand carry the table (every seat, in
// order) and the button: the order is read from them, and a record's positions must be
// engine/positions.js's labels for that order. A replay projection carries only the
// positions and the button: the labels must be exactly the engine's, the button's first.
// Null when the hand does not give one order for every seat dealt in.
function oddChipOrderOf(hand, seats) {
  const n = seats.length;
  const labels = n === 2 ? ['BTN/SB', 'BB']
    : seats.map((_, i) => (i < 3 ? ['BTN', 'SB', 'BB'][i] : n >= 5 && i === n - 1 ? 'CO' : `UTG${i === 3 ? '' : `+${i - 3}`}`));
  let round;
  if (hand.tableSeats !== undefined) {
    const table = Array.isArray(hand.tableSeats) && new Set(hand.tableSeats).size === hand.tableSeats.length ? hand.tableSeats : [];
    const at = table.indexOf(hand.button);
    round = at < 0 ? [] : [...table.slice(at), ...table.slice(0, at)].filter((playerId) => seats.includes(playerId));
    if (hand.positions !== undefined && round.some((playerId, i) => hand.positions?.[playerId] !== labels[i])) return null;
  } else {
    round = labels.map((label) => seats.find((playerId) => hand.positions?.[playerId] === label));
  }
  // The engine's button is a seat dealt in (startHand moves it to a live seat).
  if (round[0] !== hand.button || !seats.every((playerId) => round.includes(playerId))) return null;
  return [...round.slice(1), round[0]];
}

// Issue 406: the one ante row a v3 hand carries: the big blind's, the configured share of
// the blind it posted (engine/hand.js anteForBlind: max(1, bb x percent / 100 rounded half
// up)), capped by what it had left - or none when the blind took its whole stack.
// Indexed, so a hole in the list is a missing row rather than a skipped one.
export const anteConfigured = (ante) => ante?.format === 'bb' && Number.isInteger(ante.bbPercent) && ante.bbPercent >= 10 && ante.bbPercent <= 100;
// The configured share of a big blind (the nominal ante beside those blinds).
export const anteShareOf = (bb, ante) => Math.max(1, Number((BigInt(bb) * BigInt(ante.bbPercent) + 50n) / 100n));
export function anteRowsMatch(rows, blind, start, ante) {
  const left = start - blind.amount;
  const share = anteShareOf(blind.amount, ante);
  const paid = left === 0 ? 0 : Math.min(left, share);
  const expected = paid === 0 ? [] : [{ playerId: blind.playerId, amount: paid, allIn: paid === left }];
  return Array.isArray(rows) && rows.length === expected.length && expected.every((want, i) => {
    const row = rows[i];
    return row && typeof row === 'object' && Object.keys(row).length === 3 && row.playerId === want.playerId
      && row.amount === want.amount && row.allIn === want.allIn;
  });
}

// Issue 406: a finished hand read as one of a game's was played under its rules: rules 3
// exactly in a game with an ante (its row the configured share of the blind its big blind
// posted), never in a game without. The record's own chips are checked by rulesOfRecord.
// Every reader that pairs an archived hand with its game asks this (the relay, the study
// library, the engine CLI, the exporter). Input: plain JSON values (defined at rulesOfRecord).
export function recordOfGameHolds(config, record) {
  const anteGame = Object.hasOwn(config ?? {}, 'ante');
  if ((record?.rulesVersion === 3) !== anteGame) return false;
  if (!anteGame) return true;
  const blind = Array.isArray(record.posts) && record.posts.length === 2 ? record.posts[1] : null;
  const start = typeof blind?.playerId === 'string' ? record.startStacks?.[blind.playerId] : undefined;
  return anteConfigured(config.ante) && Number.isSafeInteger(blind?.amount) && Number.isSafeInteger(start) && blind.amount <= start
    && anteRowsMatch(record.antes, blind, start, config.ante);
}

// Issue 406: a full ante (one that left the big blind chips) is the engine's share of the
// big blind for some allowed percentage, 10..100: max(1, bb x percent / 100 rounded half
// up). An all-in ante is whatever the blind left, so only a full one is checked.
export function fullAnteAttainable(bigBlind, amount) {
  if (!Number.isSafeInteger(bigBlind) || bigBlind < 1) return false;
  for (let percent = 10; percent <= 100; percent += 1) {
    if (Math.max(1, Number((BigInt(bigBlind) * BigInt(percent) + 50n) / 100n)) === amount) return true;
  }
  return false;
}

// Issue 406: an ante record's two blind rows are the small and big blind seats its
// positions name, each posting the level's blind, or the whole starting stack when that is
// less (all in). The ante is checked against that big blind, so its row is bound too.
// A level's blinds may pass 2^53 (blindsForLevel keeps scaling): they are integers, and
// a post is never more than a starting stack, which is safe.
const SMALL_BLIND_POSITIONS = new Set(['SB', 'BTN/SB']);
function blindRowsOfRecord(record) {
  const blinds = record.blinds;
  if (!Array.isArray(blinds) || blinds.length !== 2 || !blinds.every((blind) => Number.isInteger(blind) && blind >= 1)) return false;
  const [small, big] = record.posts;
  if (!SMALL_BLIND_POSITIONS.has(record.positions?.[small?.playerId]) || record.positions?.[big?.playerId] !== 'BB') return false;
  return [small, big].every((row, index) => {
    const start = record.startStacks?.[row.playerId];
    return Number.isSafeInteger(start) && row.amount === Math.min(start, blinds[index]) && row.allIn === (row.amount === start);
  });
}

// The rules version a record was played under: absent (legacy), 2, or 3 with its
// ante rows. Any other value is refused rather than read as an older version. `live`
// is the caller's word that this is the engine's hand in play (no pots yet): its rows
// are still bound to its big blind, and its payments are not reconciled.
//
// Input: plain JSON values, here and wherever a comment points to this one. That is what
// JSON.parse can make: null, booleans, finite numbers, strings, arrays, and objects whose
// prototype is Object.prototype, with data properties only. A new game's setting that is undefined
// reads as one left out; a stored state or record has no undefined, and a key it has counts as
// present. The checks hold for those values, not for a getter, an array with an iterator of its
// own, or a property that is not enumerable.
export function rulesOfRecord(record, { live = false } = {}) {
  const version = record?.rulesVersion;
  if (version === undefined) {
    if (record && Object.hasOwn(record, 'antes')) throw replayError('antes need rules version 3');
    return { rulesVersion: undefined };
  }
  if (version === 2) {
    if (Object.hasOwn(record, 'antes')) throw replayError('antes need rules version 3');
    return { rulesVersion: 2 };
  }
  if (version === 3) {
    const antes = publicAntes(record.antes, Object.keys(record.startStacks ?? {}));
    // The big blind (the second post) pays the ante from what its blind left: all of
    // it is an all-in, and a blind that took the whole stack leaves no row.
    // Both blind rows name their seats by a string: any other key would look up the same
    // stack as the string it reads as.
    const blind = Array.isArray(record.posts) && record.posts.length === 2
      && record.posts.every((post) => typeof post?.playerId === 'string') ? record.posts[1] : null;
    const start = record.startStacks?.[blind?.playerId];
    const left = Number.isSafeInteger(start) && Number.isSafeInteger(blind?.amount) ? start - blind.amount : Number.NaN;
    if (!(left >= 0)) throw replayError('an ante hand records its two blinds and the big blind\'s starting stack');
    // A hand in play is bound to its level by the engine (assertLiveHandRules).
    if (!live && !blindRowsOfRecord(record)) throw replayError('the blind rows are not the record\'s blinds');
    // The positions name the seats dealt in and nothing else (the ledger binds each label
    // to the table), so every copy of them is public labels only.
    if (!live && (!record.positions || typeof record.positions !== 'object' || Array.isArray(record.positions)
      || Object.keys(record.positions).length !== Object.keys(record.startStacks ?? {}).length
      || Object.keys(record.positions).some((playerId) => !Object.hasOwn(record.startStacks, playerId)))) {
      throw replayError('the positions are not the seats dealt in');
    }
    const row = antes[0];
    // No ante is more than the big blind (10–100% of it): a row means the blind left
    // chips, so its post was the whole big blind.
    if (row ? row.playerId !== blind.playerId || row.amount > left || row.amount > blind.amount
      || row.allIn !== (row.amount === left) || (!row.allIn && !fullAnteAttainable(blind.amount, row.amount)) : left !== 0) {
      throw replayError('the ante row is not the big blind\'s ante from what its blind left');
    }
    if (!live && !anteLedgerHolds(record, antes)) throw replayError('the ante hand\'s payments do not fund its pots, returns and stacks');
    return { rulesVersion: 3, antes };
  }
  throw replayError(`unknown rules version ${JSON.stringify(version)}`);
}

function reasonKindOf(action) {
  if (action.forced === true) return 'forced';
  if (action.policyId != null) return 'policy';
  if (typeof action.reason === 'string') return 'model';
  return 'none';
}

function copyPots(record) {
  return (record.pots ?? []).map((pot) => ({
    potIndex: pot.potIndex,
    amount: pot.amount,
    eligible: [...(pot.eligible ?? [])],
    winners: (pot.winners ?? []).map((winner) => ({ ...winner })),
  }));
}

function copyShowdown(record) {
  if (!record.showdown) return null;
  return {
    reveals: (record.showdown.reveals ?? []).map((reveal) => ({
      playerId: reveal.playerId,
      cards: [...reveal.cards],
      ...(reveal.handName == null ? {} : { handName: reveal.handName }),
    })),
    mucks: [...(record.showdown.mucks ?? [])],
  };
}

export function replayRecord(record, { reveal, humanIds } = {}) {
  const rules = rulesOfRecord(record);
  const mode = reveal === 'all' ? 'all' : 'showdown';
  const humans = humanIds != null ? new Set(humanIds) : null;
  const shown = new Set(['user']);
  if (mode === 'all') {
    if (humans) {
      for (const pid of Object.keys(record.holes ?? {})) {
        if (!humans.has(pid)) shown.add(pid);
      }
    } else {
      for (const pid of Object.keys(record.holes ?? {})) shown.add(pid);
    }
  }
  for (const row of record.showdown?.reveals ?? []) shown.add(row.playerId);

  const holes = {};
  for (const pid of shown) {
    if (record.holes?.[pid]) holes[pid] = [...record.holes[pid]];
  }

  const actions = (record.actions ?? []).map((action) => {
    const row = {};
    for (const key of REPLAY_ACTION_KEYS) {
      if (key === 'forced' || key === 'reasonKind' || key === 'reason' || key === 'note') continue;
      if (key in action) row[key] = structuredClone(action[key]);
    }
    if (action.forced === true) row.forced = true;
    if (action.playerId === 'user') {
      if (typeof action.note === 'string') row.note = action.note;
    } else if (humans?.has(action.playerId)) {
      row.reasonKind = 'human';
    } else {
      const hidden = !shown.has(action.playerId);
      row.reasonKind = hidden ? 'hidden' : reasonKindOf(action);
      if (!hidden && row.reasonKind === 'model' && typeof action.reason === 'string') {
        row.reason = action.reason;
      }
    }
    return row;
  });

  const replay = {
    schemaVersion: HAND_REPLAY_SCHEMA_VERSION,
    reveal: mode,
    handNo: record.handNo,
    level: record.level,
    blinds: Array.isArray(record.blinds) ? [...record.blinds] : record.blinds,
    button: record.button,
    board: [...(record.board ?? [])],
    folded: [...(record.folded ?? [])],
    allIn: [...(record.allIn ?? [])],
    startStacks: structuredClone(record.startStacks ?? {}),
    endStacks: structuredClone(record.endStacks ?? {}),
    posts: structuredClone(record.posts ?? []),
    uncalledReturns: structuredClone(record.uncalledReturns ?? {}),
    holes,
    showdown: copyShowdown(record),
    pots: copyPots(record),
    actions,
    decisions: (record.decisions ?? [])
      .filter((snap) => snap.actorId === 'user')
      .map((snap) => {
        const out = {};
        for (const key of DECISION_KEYS) {
          if (key in snap) out[key] = structuredClone(snap[key]);
        }
        return out;
      }),
  };
  if (record.hintContractVersion === 1) replay.hintContractVersion = 1;
  if (rules.rulesVersion !== undefined) replay.rulesVersion = rules.rulesVersion;
  if (rules.antes) replay.antes = rules.antes;
  Object.assign(replay,dealSelectionFields(record));
  if (record.positions) replay.positions = structuredClone(record.positions);
  return replay;
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value).sort().map((key) => [key, sortKeys(value[key])]),
    );
  }
  return value;
}

export function canonicalHandReplayJson(replay) {
  return JSON.stringify(sortKeys(replay));
}
