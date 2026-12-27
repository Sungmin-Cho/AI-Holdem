// Preset spots of three players (pure): one raises before the flop, one behind it calls, the big blind calls too, then a
// line through the earlier streets and a board. As with the heads-up presets (presets.js) the ranges are estimates: the v3
// reference chart's range for each player's preflop action, reweighted by the earlier streets' actions with the coach's
// public-action likelihoods (uncalibrated), and the 100bb chart's at every starting stack.
//
// The chart has no range for calling a raise that somebody has called already. The big blind's is the one for calling the
// raise alone, and the context says so (`overcall`).
import { cardInt } from '../../shared/poker-eval.js';
import { isWinnerTakeAll, normalizePayouts } from '../../shared/payouts.js';
import { PREFLOP_ORDERS_V3 } from '../../shared/preflop-key.js';
import { SIZES_V3 } from '../ranges/charts-v3.js';
import { COACH_RANGE_METHOD, reweightRange } from '../ranges/coach-estimate.js';
import { situationKeys } from './preflop.js';
import { ANTE_BB, FLOP_DEPTHS, PRESET_SEATED, STREET_DEPTHS, STREET_LINES, icmStarts, postflopOrder } from './presets.js';
import { rangeFromFrequencies } from './ranges.js';
import { SOLVED_STREETS, SPOT_LIMITS } from './spot.js';
import { THREEWAY_SCHEMA_VERSION } from './threeway-spot.js';
import { THREEWAY_TREES } from './threeway-tree.js';
import { BOARD_CARDS } from './tree.js';

const LAST = 'BB';
// What the context says of the big blind's range (above).
const OVERCALL = 'approximated';
const depthsOf = (street) => (street === 'flop' ? FLOP_DEPTHS : STREET_DEPTHS);
const round4 = (value) => Math.round(value * 10000) / 10000;

// `reason` where the lab says more than "invalid", as in presets.js.
function invalid(what, reason = null) {
  const error = new Error(what);
  error.code = 'SOLVER_SPEC_INVALID';
  if (reason !== null) error.reason = reason;
  return error;
}

/** Every raiser and caller of a table size with whom the big blind makes three: { opener, caller }, in the preflop order. */
export function threewayTrios(seated) {
  const order = PRESET_SEATED.includes(seated) ? PREFLOP_ORDERS_V3[seated].filter((position) => position !== LAST) : [];
  return order.flatMap((opener, k) => order.slice(k + 1).map((caller) => ({ opener, caller })));
}

/** The choices the lab offers for three players. (What of them it solves, the size of the tree says: threeway-limits.js.) */
export function threewayPresetOptions() {
  return {
    seated: [...PRESET_SEATED],
    trios: Object.fromEntries(PRESET_SEATED.map((seated) => [seated, threewayTrios(seated)])),
    third: LAST,
    streets: [...SOLVED_STREETS],
    lines: Object.keys(STREET_LINES),
    // The sizes of a tree by how many are still in when a player acts.
    trees: Object.fromEntries(Object.entries(THREEWAY_TREES).map(([name, byCount]) => [name, Object.fromEntries(Object.entries(byCount)
      .map(([count, { bet, raise, maxRaises }]) => [count, { bet: [...bet], raise: [...raise], maxRaises }]))])),
    depths: Object.fromEntries(SOLVED_STREETS.map((street) => [street, [...depthsOf(street)]])),
  };
}

/** The chart keys a preset of three reads: the raise, the call behind it, the big blind's call. Lets a caller gate on them first. */
export function threewayPresetKeys({ seated, opener, caller }) {
  if (!threewayTrios(seated).some((trio) => trio.opener === opener && trio.caller === caller)) throw invalid('no such three players', 'threeway-line');
  const [open, call] = situationKeys({ seated, potType: 'srp', opener, defender: caller });
  return [open, call, situationKeys({ seated, potType: 'srp', opener, defender: LAST })[1]];
}

/**
 * The spot of a preset.
 *   { players: 3, seated, opener, caller, street, flopLine, turnLine, board, tree, depth, ante, icm }
 * `opener` raised, `caller` called behind it and the big blind called; `flopLine` is read for a turn or river spot, `turnLine`
 * for a river spot: nobody bets, or the opener bets and both call. `board` is card strings in deal order, `tree` a name of
 * THREEWAY_TREES, `depth` the stack all three started the hand with. `ante: 'bb'` and `icm: { stacks, payouts }` as in
 * presets.js presetSpot; with `icm`, `depth` is the smallest stack of the three. There are no defaults: a request says what
 * it wants. Returns { spec (as threeway-spot.js takes it), context, spotKeys }.
 */
export function threewayPresetSpot(input, chartOf) {
  if (input === null || typeof input !== 'object' || Array.isArray(input) || input.players !== 3) throw invalid('preset');
  const { seated, opener, caller, street, board, tree, depth, ante = null, icm = null } = input;
  if (!SOLVED_STREETS.includes(street)) throw invalid('street');
  if (!depthsOf(street).includes(depth)) throw invalid('depth');
  if (ante !== null && ante !== 'bb') throw invalid('ante');
  if (typeof tree !== 'string' || !Object.hasOwn(THREEWAY_TREES, tree)) throw invalid('tree');
  // The streets before this one: [name of the line, cards on the board then].
  const played = [[input.flopLine, 3], [input.turnLine, 4]].filter(([, count]) => count < BOARD_CARDS[street]);
  if (played.some(([name]) => typeof name !== 'string' || !Object.hasOwn(STREET_LINES, name))) throw invalid('line', 'threeway-line');
  if (input.potType !== undefined && input.potType !== 'srp') throw invalid('pot type', 'threeway-line');
  const spotKeys = threewayPresetKeys(input);
  if (!Array.isArray(board) || board.length !== BOARD_CARDS[street]) throw invalid('board');
  const cards = board.map((card) => cardInt(card));
  if (cards.some((card) => card < 0) || new Set(cards).size !== cards.length) throw invalid('board');

  const charts = spotKeys.map((key) => chartOf(key));
  if (charts.some((chart) => !chart || !chart.raise || !chart.call)) throw invalid('the chart does not cover this preflop situation');
  const preflop = { [opener]: rangeFromFrequencies(charts[0].raise), [caller]: rangeFromFrequencies(charts[1].call), [LAST]: rangeFromFrequencies(charts[2].call) };
  const positions = postflopOrder(seated).filter((position) => Object.hasOwn(preflop, position));
  const aggressor = positions.indexOf(opener);

  // What each seat has at the start of the hand and puts in before the flop, in the preflop order: the three a call of the
  // raise (their blinds in it), a small blind that folded its half, the big blind the ante besides. (The least depth there is
  // leaves each of the three something behind.)
  const seats = PREFLOP_ORDERS_V3[seated];
  const players = positions.map((position) => seats.indexOf(position));
  const starts = icm === null ? seats.map(() => depth) : icmStarts(icm, seats);
  if (icm !== null && Math.min(...players.map((seat) => starts[seat])) !== depth) throw invalid('the smallest stack of the three is the depth', 'icm-stacks');
  const posted = seats.map((position) => (positions.includes(position) ? SIZES_V3.openBb : position === 'SB' ? 0.5 : 0) + (position === LAST && ante === 'bb' ? ANTE_BB : 0));
  const behind = seats.map((_, seat) => round4(starts[seat] - posted[seat]));
  if (icm !== null && seats.some((_, seat) => !players.includes(seat) && !(behind[seat] >= SPOT_LIMITS.minStackBb))) throw invalid('a seat cannot pay its blind', 'icm-stacks');
  const least = () => Math.min(...players.map((seat) => behind[seat]));
  let pot = round4(posted.reduce((sum, chips) => sum + chips, 0));

  const seen = [[], [], []];
  const lines = [];
  for (const [name, count] of played) {
    const shown = cards.slice(0, count);
    const fraction = STREET_LINES[name];
    // The likelihoods read the bet as a share of the pot: they get the share itself, the chips are rounded (presets.js).
    const exact = fraction === null ? 0 : fraction * pot;
    const bet = round4(exact);
    for (let p = 0; p < (fraction === null ? 3 : aggressor); p += 1) seen[p].push({ action: 'check', board: shown });
    if (fraction !== null) {
      if (!(round4(least() - bet) >= SPOT_LIMITS.minStackBb)) throw invalid('the line leaves no stack behind', 'depth');
      seen[aggressor].push({ action: 'raise', board: shown, share: fraction, callAmount: 0 });
      // The two call one after the other, and the second sees the first one's call in the pot.
      for (const called of [1, 2]) seen[(aggressor + called) % 3].push({ action: 'call', board: shown, potTotal: pot + called * exact, callAmount: exact });
      pot = round4(pot + 3 * bet);
      for (const seat of players) behind[seat] = round4(behind[seat] - bet);
    }
    lines.push({ street: count === 3 ? 'flop' : 'turn', line: name, bet: fraction === null ? null : bet });
  }
  const ranges = positions.map((position, p) => reweightRange(preflop[position], seen[p], { memo: true }));
  if (ranges.some((range) => range === null)) throw Object.assign(invalid('a range has no hand left after the line'), { code: 'SOLVER_RANGE_EMPTY' });

  let payouts = null;
  if (icm !== null) {
    try { payouts = normalizePayouts(icm.payouts, { seats: seated }); } catch { throw invalid('payouts', 'icm-payouts'); }
    if (isWinnerTakeAll(payouts)) throw invalid('winner-take-all is chip EV', 'icm-chip');
  }
  const spec = { schemaVersion: THREEWAY_SCHEMA_VERSION, kind: 'threeway', street, board: [...board], pot, stacks: players.map((seat) => behind[seat]), ranges, tree,
    line: null, observed: null, ...(icm === null ? {} : { utility: { kind: 'icm', stacks: behind, starts, payouts: [...payouts.shares], seats: players } }) };
  const context = { origin: 'preset', players: 3, seated, potType: 'srp', positions, opener, caller, aggressor, lines, tree, depth, ...(ante === null ? {} : { ante }),
    ...(icm === null ? {} : { icm: { stacks: [...starts], payouts: { presetId: payouts.presetId, shares: [...payouts.shares] }, positions: [...seats] } }),
    ranges: { source: 'local-preflop-baseline@3.0.0', method: COACH_RANGE_METHOD.id, calibrated: false, projected: false, projection: [], heroOutside: false,
      actions: positions.map((position) => (position === opener ? 'raise' : position === caller ? 'call' : 'overcall')), overcall: OVERCALL } };
  return { spec, context, spotKeys };
}

/**
 * The context of a preset spot of three whose ranges were edited: `edited` says of each player whether its range is another
 * than the preset's. A range somebody set is not the chart's, so the big blind's is not said to be approximated then.
 */
export function editedThreewayContext(context, edited) {
  // (The context may be of an edited spot, which said nothing of a range that is the preset's again.)
  const { overcall: _said, ...ranges } = context.ranges;
  return { ...context, ranges: edited[context.positions.indexOf(LAST)] ? ranges : { ...ranges, overcall: OVERCALL }, edited: [...edited] };
}
