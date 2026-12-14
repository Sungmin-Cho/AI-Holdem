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
  return Array.from(rows, (row) => {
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

// The chips an ante hand's record says were paid - the blinds, the ante, then each call
// (the chips added) and raise (to an amount; bets start again each street) - fund exactly
// its pots and uncalled returns. The ante is dead money that no action names, so this is
// the record's own evidence for its amount; each action's pot before it and the uncalled
// return (the live chips only) are bound to the same running total.
function paymentsFundPots(record, antes) {
  if (!Array.isArray(record.actions) || !Array.isArray(record.pots)) return false;
  const chips = (value) => Number.isSafeInteger(value) && value >= 0;
  let paid = 0;
  let bets = {};
  const contrib = Object.fromEntries(Object.keys(record.startStacks ?? {}).map((playerId) => [playerId, 0]));
  for (const post of record.posts) {
    if (!chips(post?.amount)) return false;
    paid += post.amount;
    bets[post.playerId] = post.amount;
    contrib[post.playerId] = (contrib[post.playerId] ?? 0) + post.amount;
  }
  for (const row of antes) paid += row.amount;
  let street = 'preflop';
  for (const action of record.actions) {
    if (!action || typeof action !== 'object') return false;
    if (action.potTotal !== undefined && action.potTotal !== paid) return false;
    if (action.street !== street) {
      street = action.street;
      bets = {};
    }
    const before = bets[action.playerId] ?? 0;
    if (action.action === 'call' || action.action === 'raise') {
      if (!chips(action.amount)) return false;
      const added = action.action === 'call' ? action.amount : action.amount - before;
      if (added < 0) return false;
      paid += added;
      bets[action.playerId] = before + added;
      contrib[action.playerId] = (contrib[action.playerId] ?? 0) + added;
    }
  }
  if (!uncalledReturnsMatch(record.uncalledReturns, contrib)) return false;
  let funded = 0;
  for (const pot of record.pots) {
    if (!chips(pot?.amount)) return false;
    funded += pot.amount;
  }
  for (const amount of Object.values(record.uncalledReturns ?? {})) {
    if (!chips(amount)) return false;
    funded += amount;
  }
  return Number.isSafeInteger(paid) && paid === funded;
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
    const blind = Array.isArray(record.posts) && record.posts.length === 2 ? record.posts[1] : null;
    const start = record.startStacks?.[blind?.playerId];
    const left = Number.isSafeInteger(start) && Number.isSafeInteger(blind?.amount) ? start - blind.amount : Number.NaN;
    if (!(left >= 0)) throw replayError('an ante hand records its two blinds and the big blind\'s starting stack');
    // A hand in play is bound to its level by the engine (assertLiveHandRules).
    if (!live && !blindRowsOfRecord(record)) throw replayError('the blind rows are not the record\'s blinds');
    const row = antes[0];
    // No ante is more than the big blind (10–100% of it): a row means the blind left
    // chips, so its post was the whole big blind.
    if (row ? row.playerId !== blind.playerId || row.amount > left || row.amount > blind.amount
      || row.allIn !== (row.amount === left) || (!row.allIn && !fullAnteAttainable(blind.amount, row.amount)) : left !== 0) {
      throw replayError('the ante row is not the big blind\'s ante from what its blind left');
    }
    if (!live && !paymentsFundPots(record, antes)) throw replayError('the ante hand\'s payments do not fund its pots and returns');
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
