// Preset spots of the solver lab (pure): a preflop situation from the v3
// reference chart, a line through the earlier streets, and a board. The
// ranges are estimates: the chart's range for each player's preflop action,
// reweighted by the earlier-street actions with the coach's public-action
// likelihoods (uncalibrated). A flop spot starts at the flop: no earlier line,
// and the players may have started with less than 100 big blinds, although
// their ranges stay the 100bb chart's.
import { PREFLOP_ORDERS_V3 } from '../../shared/preflop-key.js';
import { cardInt } from '../../shared/poker-eval.js';
import { normalizePayouts, isWinnerTakeAll } from '../../shared/payouts.js';
import { SIZES_V3 } from '../ranges/charts-v3.js';
import { COACH_RANGE_METHOD, reweightRange } from '../ranges/coach-estimate.js';
import { BOARD_CARDS, TREE_LIMITS } from './tree.js';
import { SOLVED_STREETS, SPOT_LIMITS, SPOT_SCHEMA_VERSION } from './spot.js';
import { POT_TYPES, preflopSituation, situationKeys } from './preflop.js';

export const PRESET_STACK_BB = 100;
// Heads-up tables are left out: the two-handed chart was built with the big
// blind in position, and on this table the big blind acts first after the flop.
export const PRESET_SEATED = Object.freeze([3, 4, 5, 6, 7, 8, 9]);
// Earlier-street lines: nobody bets, or the preflop aggressor bets and is called.
export const STREET_LINES = Object.freeze({ xx: null, 'bet33-call': 0.33, 'bet75-call': 0.75 });
export const TREE_PRESETS = Object.freeze({
  light: Object.freeze({ bet: Object.freeze([0.5]), raise: Object.freeze([0.6]), maxRaises: 1 }),
  standard: Object.freeze({ bet: Object.freeze([0.33, 0.75]), raise: Object.freeze([0.6]), maxRaises: 2 }),
  big: Object.freeze({ bet: Object.freeze([0.33, 0.75, 1.25]), raise: Object.freeze([0.6]), maxRaises: 1 }),
});
// The flop has one more, the smallest. The turn and the river do not get it: the trainer record knows a tree by its name
// in TREE_PRESETS (tools/lab-trainer-log.js), and an older service could not read a row that names another.
export const FLOP_TREE_PRESETS = Object.freeze({
  minimal: Object.freeze({ bet: Object.freeze([0.5]), raise: Object.freeze([]), maxRaises: 0 }),
  ...TREE_PRESETS,
});
const treesOf = (street) => (street === 'flop' ? FLOP_TREE_PRESETS : TREE_PRESETS);
// The stacks a flop spot may start the hand with, in big blinds (what was put in before the flop comes off them).
export const FLOP_DEPTHS = Object.freeze([5, 10, 20, 40, 60, 100]);
// Those of a turn or river spot (its tree is smaller: deeper stacks are solved too).
export const STREET_DEPTHS = Object.freeze([5, 10, 20, 40, 60, 100, 150, 200]);
const depthsOf = (street) => (street === 'flop' ? FLOP_DEPTHS : STREET_DEPTHS);
// A big-blind ante, as the tournaments of the app play it: 1 big blind of dead money the big blind pays from what it has
// left once its blind is in (the app's default share, 100%).
export const ANTE_BB = 1;
const round4 = (value) => Math.round(value * 10000) / 10000;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
// What only a flop spot takes, asked of another street.
const flopOption = (message) => Object.assign(coded('SOLVER_SPEC_INVALID', message), { reason: 'flop-option' });
// A refusal of a tournament input, by the rule it breaks (the lab service passes the reason on).
const refused = (reason, message = reason) => Object.assign(coded('SOLVER_SPEC_INVALID', message), { reason });

/** A copy of a tree preset of a street as a tree config. */
export function treePreset(name, street = null) {
  const trees = treesOf(street);
  if (!Object.hasOwn(trees, name)) throw coded('SOLVER_SPEC_INVALID', 'tree preset');
  const preset = trees[name];
  return { bet: [...preset.bet], raise: [...preset.raise], maxRaises: preset.maxRaises };
}
/** The tree config of sizes given by hand, `{ bet, raise, maxRaises }`; what they may be, normalizeTreeConfig says. */
function customTree(tree) {
  const keys = Object.keys(tree);
  if (keys.length !== 3 || !['bet', 'raise', 'maxRaises'].every((key) => keys.includes(key)) || !Array.isArray(tree.bet) || !Array.isArray(tree.raise)) throw coded('SOLVER_SPEC_INVALID', 'custom tree');
  return { bet: [...tree.bet], raise: [...tree.raise], maxRaises: tree.maxRaises };
}

/** Who acts first after the flop: the blinds, then the preflop order. Heads-up the big blind is first. */
export function postflopOrder(seated) {
  const order = PREFLOP_ORDERS_V3[seated];
  if (!order) return null;
  if (seated === 2) return ['BB', 'SB'];
  return ['SB', 'BB', ...order.filter((position) => position !== 'SB' && position !== 'BB')];
}

/** Every opener/defender pair of a table size; the same pairs serve both pot types. */
export function positionPairs(seated) {
  const order = PRESET_SEATED.includes(seated) ? PREFLOP_ORDERS_V3[seated] : [];
  const pairs = [];
  for (const opener of order) {
    for (const defender of order) if (situationKeys({ seated, potType: 'srp', opener, defender })) pairs.push({ opener, defender });
  }
  return pairs;
}

/** The choices the lab offers. */
export function presetOptions() {
  return {
    seated: [...PRESET_SEATED],
    pairs: Object.fromEntries(PRESET_SEATED.map((seated) => [seated, positionPairs(seated)])),
    potTypes: [...POT_TYPES],
    streets: [...SOLVED_STREETS],
    lines: Object.keys(STREET_LINES),
    trees: Object.fromEntries(Object.keys(TREE_PRESETS).map((name) => [name, treePreset(name)])),
    stackBb: PRESET_STACK_BB,
    // The flop's own choices: its trees by name, the starting stacks, and what sizes given by hand may be.
    streetTrees: Object.fromEntries(SOLVED_STREETS.map((street) => [street, Object.keys(treesOf(street))])),
    flopTrees: Object.fromEntries(Object.keys(FLOP_TREE_PRESETS).map((name) => [name, treePreset(name, 'flop')])),
    flopDepths: [...FLOP_DEPTHS],
    // The turn's and the river's starting stacks, and the seats of each table size in the order an ICM spot lists its
    // stacks (the preflop order: UTG first, the big blind last).
    streetDepths: [...STREET_DEPTHS],
    positions: Object.fromEntries(PRESET_SEATED.map((seated) => [seated, [...PREFLOP_ORDERS_V3[seated]]])),
    custom: { maxSizes: TREE_LIMITS.maxSizesPerSpot, minSize: TREE_LIMITS.minSizeFraction, maxSize: TREE_LIMITS.maxSizeFraction, maxRaises: TREE_LIMITS.maxRaisesPerStreet },
  };
}

/** The chart keys a preset reads, or SOLVER_SPEC_INVALID. Lets a caller gate on them before any range is built. */
export function presetKeys(input) {
  const keys = input && PRESET_SEATED.includes(input.seated) ? situationKeys(input) : null;
  if (!keys) throw coded('SOLVER_SPEC_INVALID', 'the chart does not cover this preflop situation');
  return keys;
}

// What every preset reads of the street, the board and the tree, whatever its ranges come from: { street, flop, tree, treeName, cards, names } or
// SOLVER_SPEC_INVALID. `names`: the lines through the earlier streets, [name, how many cards were out]. The board is read last (`readBoard`): a
// preset of the chart is refused for its situation before its board.
function presetShape(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw coded('SOLVER_SPEC_INVALID', 'preset');
  const { street, flopLine } = input;
  const turnLine = street === 'river' ? input.turnLine : null;
  if (!SOLVED_STREETS.includes(street)) throw coded('SOLVER_SPEC_INVALID', 'street');
  const flop = street === 'flop';
  const custom = input.tree !== null && typeof input.tree === 'object';
  if (!flop && custom) throw flopOption('custom tree');
  return { street, flop, custom, turnLine, names: [...(flop ? [] : [[flopLine, 3]]), ...(street === 'river' ? [[turnLine, 4]] : [])] };
}
function presetTree(input, { street, flop, custom, turnLine }) {
  if (!flop && (!Object.hasOwn(STREET_LINES, input.flopLine) || (street === 'river' && !Object.hasOwn(STREET_LINES, turnLine)))) throw coded('SOLVER_SPEC_INVALID', 'line');
  const treeName = custom ? 'custom' : input.tree ?? 'standard';
  return { treeName, tree: custom ? customTree(input.tree) : treePreset(treeName, street) };
}
function readBoard(board, street) {
  if (!Array.isArray(board) || board.length !== BOARD_CARDS[street]) throw coded('SOLVER_SPEC_INVALID', 'board');
  const cards = board.map((card) => cardInt(card));
  if (cards.some((card) => card < 0) || new Set(cards).size !== cards.length) throw coded('SOLVER_SPEC_INVALID', 'board');
  return cards;
}
/**
 * Plays the lines of the earlier streets: what each player did there (`seen`, for the likelihoods), the lines as they are told, and the pot and the
 * smaller stack they leave. `behind` (what each seat has) is brought down for the two `players` as they bet. `aggressor`: the side that bets a line
 * with a bet.
 */
function playLines(names, { cards, aggressor, players, behind, pot: before, stack: least }) {
  let pot = before;
  let stack = least;
  const seen = [[], []];
  const lines = [];
  for (const [name, count] of names) {
    const shown = cards.slice(0, count);
    const fraction = STREET_LINES[name];
    if (fraction === null) {
      for (const side of [0, 1]) seen[side].push({ action: 'check', board: shown });
      lines.push({ street: count === 3 ? 'flop' : 'turn', line: name, bet: null });
      continue;
    }
    // The likelihoods read the bet as a share of the pot: they get the preset's share itself, the chips are rounded.
    const exact = fraction * pot;
    const bet = round4(exact);
    if (!(round4(stack - bet) >= SPOT_LIMITS.minStackBb)) throw refused('depth', 'the line leaves no stack behind');
    if (aggressor === 1) seen[0].push({ action: 'check', board: shown });
    seen[aggressor].push({ action: 'raise', board: shown, share: fraction, callAmount: 0 });
    seen[1 - aggressor].push({ action: 'call', board: shown, potTotal: pot + exact, callAmount: exact, amount: exact });
    lines.push({ street: count === 3 ? 'flop' : 'turn', line: name, bet });
    pot = round4(pot + 2 * bet);
    stack = round4(stack - bet);
    for (const seat of players) behind[seat] = round4(behind[seat] - bet);
  }
  return { seen, lines, pot, stack };
}

/**
 * The spot of a preset.
 *   { seated, potType, opener, defender, street, flopLine, turnLine, board, tree, depth, ante, icm }
 * `board` is card strings in deal order; `flopLine` is read for a turn or river
 * spot, `turnLine` for a river spot; `tree` is a name of the street's presets.
 * `depth` is the stack both players started the hand with: one of FLOP_DEPTHS
 * for a flop spot, of STREET_DEPTHS for a turn or river spot (100 when omitted).
 * A flop spot also takes a `tree` of its own sizes, { bet, raise, maxRaises }.
 * `ante: 'bb'` puts a big-blind ante in the pot. `icm: { stacks, payouts }` makes it
 * a tournament spot: every seat's stack at the start of the hand (in the order of
 * presetOptions().positions; the smaller of the two players' is `depth`) and the
 * payouts (shared/payouts.js normalizePayouts). `chartOf` supplies the chart
 * cells (see preflop.js). Returns { spec, context, spotKeys }.
 */
export function presetSpot(input, chartOf) {
  const shape = presetShape(input);
  const { street, flop } = shape;
  const { seated, potType, opener, defender, board } = input;
  const depth = input.depth ?? PRESET_STACK_BB;
  if (!depthsOf(street).includes(depth)) throw coded('SOLVER_SPEC_INVALID', 'depth');
  const ante = input.ante ?? null;
  if (ante !== null && ante !== 'bb') throw coded('SOLVER_SPEC_INVALID', 'ante');
  const icm = input.icm ?? null;
  const { treeName, tree } = presetTree(input, shape);
  presetKeys(input);
  const situation = preflopSituation({ seated, potType, opener, defender }, chartOf);
  if (!situation) throw coded('SOLVER_SPEC_INVALID', 'the chart does not cover this preflop situation');
  const cards = readBoard(board, street);

  const order = postflopOrder(seated);
  const openerSide = order.indexOf(opener) < order.indexOf(defender) ? 0 : 1;
  const sides = openerSide === 0 ? [opener, defender] : [defender, opener];
  const aggressor = potType === 'srp' ? openerSide : 1 - openerSide;
  const committed = potType === 'srp' ? SIZES_V3.openBb : SIZES_V3.threeBetBb;
  const anteBb = ante === 'bb' ? ANTE_BB : 0;
  // Blinds posted by players who are no longer in the hand stay in the pot, and so does an ante.
  const dead = (sides.includes('SB') ? 0 : 0.5) + (sides.includes('BB') ? 0 : 1) + anteBb;
  const opened = 2 * committed + dead;
  // What each seat has at the start of the hand, in the preflop order (every seat `depth` without ICM), and what each
  // puts in before the flop: a player its raise or call (its blind in it), a seat that folded its blind; the big blind
  // the ante besides.
  const seats = PREFLOP_ORDERS_V3[seated];
  const starts = icm === null ? seats.map(() => depth) : icmStarts(icm, seats);
  if (icm !== null && Math.min(...sides.map((position) => starts[seats.indexOf(position)])) !== depth) {
    throw refused('icm-stacks', 'the smaller of the two players\' stacks is the depth');
  }
  const posted = seats.map((position) => (sides.includes(position) ? committed : position === 'SB' ? 0.5 : position === 'BB' ? 1 : 0)
    + (position === 'BB' ? anteBb : 0));
  const behind = seats.map((position, seat) => round4(starts[seat] - posted[seat]));
  if (icm !== null && seats.some((position, seat) => !sides.includes(position) && !(behind[seat] >= SPOT_LIMITS.minStackBb))) {
    throw refused('icm-stacks', 'a seat cannot pay its blind and ante');
  }
  const players = sides.map((position) => seats.indexOf(position));
  const least = Math.min(behind[players[0]], behind[players[1]]);
  if (!(least >= SPOT_LIMITS.minStackBb)) throw refused('depth', 'the preflop action leaves no stack behind');
  const bySide = openerSide === 0 ? [situation.ranges.opener, situation.ranges.defender] : [situation.ranges.defender, situation.ranges.opener];
  const { seen, lines, pot, stack } = playLines(shape.names, { cards, aggressor, players, behind, pot: opened, stack: least });
  const narrowed = bySide.map((range, side) => reweightRange(range, seen[side], { memo: true }));
  if (narrowed.some((range) => range === null)) throw coded('SOLVER_RANGE_EMPTY', 'a range has no hand left after the line');
  let payouts = null;
  if (icm !== null) {
    try { payouts = normalizePayouts(icm.payouts, { seats: seated }); } catch { throw refused('icm-payouts', 'payouts'); }
    // Winner-take-all is chip EV: the same game, solved as one (training/solver/spot.js).
    if (isWinnerTakeAll(payouts)) throw refused('icm-chip', 'winner-take-all is chip EV');
  }
  const spec = { schemaVersion: SPOT_SCHEMA_VERSION, street, board: [...board], pot: round4(pot), stack: round4(stack), ranges: narrowed,
    tree, line: null, observed: null,
    ...(icm === null ? {} : { utility: { kind: 'icm', stacks: behind, payouts: [...payouts.shares], seats: players } }) };
  // A turn or river spot of 100 big blinds, no ante and chip EV says what it said before tournaments, key for key.
  const context = { origin: 'preset', seated, potType, positions: sides, opener, defender, aggressor, lines, tree: treeName,
    ...(flop || depth !== PRESET_STACK_BB ? { depth } : {}), ...(ante === null ? {} : { ante }),
    ...(icm === null ? {} : { icm: { stacks: [...starts], payouts: { presetId: payouts.presetId, shares: [...payouts.shares] }, positions: [...seats] } }),
    ranges: { source: 'local-preflop-baseline@3.0.0', method: COACH_RANGE_METHOD.id, calibrated: false, projected: false, projection: [], heroOutside: false } };
  return { spec, context, spotKeys: situation.spotKeys };
}

/**
 * The spot of a preset whose two starting ranges come from a finished preflop solve (#498 PR-C3, DESIGN §14.4.4).
 *   `input`   { street, flopLine, turnLine, board, tree }, as presetSpot reads them
 *   `source`  the end of the solve the hand is at: { ranges: [first to act, second] ({ class: weight }, each class's reach by its own actions), pot,
 *             behind: [big blinds each has], aggressor (the side that raised last, null in a limped pot), positions, seated, potType, depth (the smaller
 *             of the two starting stacks), origin (what the spot says of where its ranges come from) }
 * On the flop the ranges are the solve's own, as they are: nothing has been seen since, and how much of a class is left is what its weight says. After
 * an earlier street they are reweighted by the public-action likelihoods as the chart's are. Returns { spec, context, spotKeys } — no chart is read.
 */
export function solvedPresetSpot(input, source) {
  const shape = presetShape(input);
  const { street, flop } = shape;
  const { treeName, tree } = presetTree(input, shape);
  const { board } = input;
  const cards = readBoard(board, street);
  const { ranges, aggressor, positions, seated, potType, depth, origin } = source;
  // Nobody raised before the flop: nothing says who of the two bets first.
  if (aggressor === null && shape.names.some(([name]) => STREET_LINES[name] !== null)) throw refused('preflop-line', 'a limped pot has no line with a bet');
  const behind = [...source.behind];
  const least = Math.min(...behind);
  if (!(least >= SPOT_LIMITS.minStackBb)) throw refused('depth', 'the preflop action leaves no stack behind');
  const { seen, lines, pot, stack } = playLines(shape.names, { cards, aggressor, players: [0, 1], behind, pot: source.pot, stack: least });
  const narrowed = ranges.map((range, side) => (seen[side].length === 0 ? range : reweightRange(range, seen[side], { memo: true })));
  if (narrowed.some((range) => range === null || Object.keys(range).length === 0)) throw coded('SOLVER_RANGE_EMPTY', 'a range has no hand left');
  const spec = { schemaVersion: SPOT_SCHEMA_VERSION, street, board: [...board], pot: round4(pot), stack: round4(stack), ranges: narrowed, tree, line: null, observed: null };
  const context = { origin: 'solved', seated, potType, positions: [...positions], aggressor, lines, tree: treeName, depth,
    ranges: { source: 'preflop-solver', ...(flop ? {} : { method: COACH_RANGE_METHOD.id }), ...origin } };
  return { spec, context, spotKeys: [] };
}

// The stacks every seat starts the hand with in a tournament spot, in the preflop order: one number of big blinds per
// seat, to the fourth decimal. (Whose the smallest is, the caller checks: it is the spot's `depth`.)
export function icmStarts(icm, seats) {
  if (icm === null || typeof icm !== 'object' || Array.isArray(icm) || Object.keys(icm).some((key) => key !== 'stacks' && key !== 'payouts')) {
    throw refused('icm-stacks', 'icm');
  }
  const { stacks } = icm;
  if (!Array.isArray(stacks) || stacks.length !== seats.length) throw refused('icm-stacks', 'one stack per seat');
  const starts = Array.from({ length: stacks.length }, (_, seat) => stacks[seat]);
  // The bound is of what a seat starts the hand with (what it has behind is never more): a request is refused by what
  // it says, before anything is taken off.
  if (!starts.every((value) => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= SPOT_LIMITS.maxStackBb)) {
    throw refused('icm-stacks', 'a stack');
  }
  return starts.map(round4);
}
