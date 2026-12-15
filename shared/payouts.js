// Tournament payout structures. A structure is a share of the prize pool for each
// paid place, in integer parts of PAYOUT_SCALE (10000 = 100%), non-increasing from
// first place. The app has no buy-in: prizes are shares, never money. Pure, no imports.

export const PAYOUT_SCALE = 10000;

// 'mtt-ft-9' is this project's example final-table split (about 28% to first), not
// any real event's table.
export const PAYOUT_PRESETS = Object.freeze({
  'winner-take-all': Object.freeze([10000]),
  'sng-50-30-20': Object.freeze([5000, 3000, 2000]),
  'mtt-ft-9': Object.freeze([2800, 1850, 1350, 1050, 850, 700, 580, 450, 370]),
});

// The fewest seats a preset fits; a custom list needs one seat per paid place.
const PRESET_MIN_SEATS = Object.freeze({ 'winner-take-all': 2, 'sng-50-30-20': 3, 'mtt-ft-9': 9 });
const WINNER_TAKE_ALL = 'winner-take-all';

function invalid(message) {
  const error = new Error(`PAYOUTS_INVALID: ${message}`);
  error.code = 'PAYOUTS_INVALID';
  return error;
}

function checkSeats(seats) {
  if (!Number.isInteger(seats) || seats < 2 || seats > 9) throw invalid('seats must be 2 to 9');
}

function checkShares(shares, seats) {
  if (!Array.isArray(shares) || shares.length < 1 || shares.length > seats) throw invalid('one share per paid place, at most one per seat');
  let total = 0;
  for (let i = 0; i < shares.length; i += 1) {
    const share = shares[i];
    if (!Number.isSafeInteger(share) || share <= 0) throw invalid('shares must be positive integers');
    if (i > 0 && share > shares[i - 1]) throw invalid('a lower place cannot pay more than a higher one');
    total += share;
  }
  if (total !== PAYOUT_SCALE) throw invalid(`shares must add up to ${PAYOUT_SCALE}`);
}

function preset(presetId, seats) {
  if (!Object.hasOwn(PAYOUT_PRESETS, presetId)) throw invalid(`unknown preset ${String(presetId)}`);
  if (seats < PRESET_MIN_SEATS[presetId]) throw invalid(`${presetId} needs at least ${PRESET_MIN_SEATS[presetId]} seats`);
  return { presetId, shares: [...PAYOUT_PRESETS[presetId]] };
}

// A custom list equal to a preset is that preset, so one structure has one record
// ([10000] is winner-take-all).
function custom(shares, seats) {
  for (const presetId of Object.keys(PAYOUT_PRESETS)) {
    const named = PAYOUT_PRESETS[presetId];
    if (named.length === shares.length && named.every((share, i) => share === shares[i])) return preset(presetId, seats);
  }
  return { presetId: 'custom', shares: [...shares] };
}

// Each value is read once and the copy is what is checked and stored, so a value that reads
// differently a second time (a getter, an accessor element) cannot pass as one thing and be
// stored as another.
// A list is copied by index, its length read once (never through its own iterator, which could
// give other values than its elements); a read that throws is an invalid list. Every entry point
// that keeps or forwards a share list (setup, the launchers, init) takes this copy first.
export function snapshotShares(shares) {
  if (!Array.isArray(shares)) return shares;
  let length;
  try { length = shares.length; } catch { throw invalid('a share list that cannot be read'); }
  if (!Number.isSafeInteger(length) || length < 1 || length > 9) throw invalid('one share per paid place, at most one per seat');
  const copy = [];
  for (let i = 0; i < length; i += 1) {
    try { copy.push(shares[i]); } catch { throw invalid('a share list that cannot be read'); }
  }
  return copy;
}

// Accepts a preset id, a custom share list, or a stored { presetId, shares } record
// (whose shares must equal the preset's when the id names one).
// Input: plain JSON values (defined at rulesOfRecord, shared/hand-replay.js).
export function normalizePayouts(input, { seats } = {}) {
  checkSeats(seats);
  if (typeof input === 'string') return preset(input, seats);
  if (Array.isArray(input)) {
    const shares = snapshotShares(input);
    checkShares(shares, seats);
    return custom(shares, seats);
  }
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    const keys = Object.keys(input);
    if (keys.length !== 2 || !keys.includes('presetId') || !keys.includes('shares')) throw invalid('a record has exactly presetId and shares');
    const presetId = input.presetId;
    const shares = snapshotShares(input.shares);
    // A preset id is a string: an array holding the id would pass the lookup below
    // (property keys are strings) and be stored as given.
    if (typeof presetId !== 'string') throw invalid('a preset id is a string');
    checkShares(shares, seats);
    if (presetId === 'custom') return custom(shares, seats);
    const named = preset(presetId, seats);
    if (named.shares.length !== shares.length || named.shares.some((share, i) => share !== shares[i])) {
      throw invalid(`shares do not match ${presetId}`);
    }
    return named;
  }
  throw invalid('payouts must be a preset id, a share list or a record');
}

export function isWinnerTakeAll(payouts) {
  return payouts.shares.length === 1;
}

// A game with no config.payouts is winner-take-all: games from before payout
// structures, and new games that chose it (the engine stores only other structures).
export function payoutsOf(config) {
  const payouts = config?.payouts;
  if (payouts === undefined) return { presetId: WINNER_TAKE_ALL, shares: [...PAYOUT_PRESETS[WINNER_TAKE_ALL]] };
  return { presetId: payouts.presetId, shares: [...payouts.shares] };
}

// The share for a finishing place; a shared place (place..placeTo) splits the shares of
// the places it covers equally, so the result can be fractional.
export function prizeForPlace(payouts, place, placeTo = place) {
  if (!Number.isInteger(place) || !Number.isInteger(placeTo) || place < 1 || placeTo < place || placeTo > 9) {
    throw invalid('places run from 1 to 9, place <= placeTo');
  }
  let total = 0;
  for (let k = place; k <= placeTo; k += 1) total += payouts.shares[k - 1] ?? 0;
  return total / (placeTo - place + 1);
}

// What the `alive` players still in play compete for: places 1..alive.
export function remainingPrizes(payouts, alive) {
  if (!Number.isInteger(alive) || alive < 1 || alive > 9) throw invalid('alive must be 1 to 9');
  return Array.from({ length: alive }, (_, k) => payouts.shares[k] ?? 0);
}

// How many places a game pays (1 for winner-take-all).
export function paidPlacesOf(config) {
  return payoutsOf(config).shares.length;
}

// Placements for one hand. `busted` are the players this hand eliminated and
// `survivors` the players left with chips, each { playerId, startStack } where
// startStack is the stack before the blinds and the ante. Of the R players alive
// before the hand, the k busted take places R down to R - k + 1: a larger starting
// stack finishes higher, and equal starting stacks share the places they cover
// (place..placeTo; APL Rule Book 2025). A lone survivor takes first place. Rows come
// worst place first; several survivors stay unplaced.
export function placeBusts({ busted, survivors }) {
  if (!Array.isArray(busted) || !Array.isArray(survivors)) throw invalid('busted and survivors must be lists');
  for (const row of [...busted, ...survivors]) {
    if (!row || typeof row.playerId !== 'string' || !Number.isSafeInteger(row.startStack) || row.startStack < 0) {
      throw invalid('each player needs a playerId and a starting stack in chips');
    }
  }
  const rows = [];
  const order = [...busted].sort((a, b) => a.startStack - b.startStack);
  let worst = survivors.length + order.length;
  for (let i = 0; i < order.length;) {
    let j = i + 1;
    while (j < order.length && order[j].startStack === order[i].startStack) j += 1;
    const best = worst - (j - i) + 1;
    for (let k = i; k < j; k += 1) {
      rows.push({ playerId: order[k].playerId, place: best, placeTo: worst, startStack: order[k].startStack });
    }
    worst = best - 1;
    i = j;
  }
  if (survivors.length === 1) {
    rows.push({ playerId: survivors[0].playerId, place: 1, placeTo: 1, startStack: survivors[0].startStack });
  }
  return rows;
}
