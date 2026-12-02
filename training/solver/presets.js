// Preset spots of the solver lab (pure): a preflop situation from the v3
// reference chart, a line through the earlier streets, and a board. The
// ranges are estimates: the chart's range for each player's preflop action,
// reweighted by the earlier-street actions with the coach's public-action
// likelihoods (uncalibrated). The flop itself is not solved.
import { PREFLOP_ORDERS_V3 } from '../../shared/preflop-key.js';
import { cardInt } from '../../shared/poker-eval.js';
import { SIZES_V3 } from '../ranges/charts-v3.js';
import { COACH_RANGE_METHOD, reweightRange } from '../ranges/coach-estimate.js';
import { BOARD_CARDS } from './tree.js';
import { SOLVED_STREETS, SPOT_SCHEMA_VERSION } from './spot.js';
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
const round4 = (value) => Math.round(value * 10000) / 10000;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** A copy of a tree preset as a tree config. */
export function treePreset(name) {
  if (!Object.hasOwn(TREE_PRESETS, name)) throw coded('SOLVER_SPEC_INVALID', 'tree preset');
  const preset = TREE_PRESETS[name];
  return { bet: [...preset.bet], raise: [...preset.raise], maxRaises: preset.maxRaises };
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
  };
}

/** The chart keys a preset reads, or SOLVER_SPEC_INVALID. Lets a caller gate on them before any range is built. */
export function presetKeys(input) {
  const keys = input && PRESET_SEATED.includes(input.seated) ? situationKeys(input) : null;
  if (!keys) throw coded('SOLVER_SPEC_INVALID', 'the chart does not cover this preflop situation');
  return keys;
}

/**
 * The spot of a preset.
 *   { seated, potType, opener, defender, street, flopLine, turnLine, board, tree }
 * `board` is card strings in deal order; `turnLine` is read for a river spot
 * only; `tree` is a TREE_PRESETS name. `chartOf` supplies the chart cells
 * (see preflop.js). Returns { spec, context, spotKeys }.
 */
export function presetSpot(input, chartOf) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw coded('SOLVER_SPEC_INVALID', 'preset');
  const { seated, potType, opener, defender, street, flopLine, board } = input;
  const turnLine = street === 'river' ? input.turnLine : null;
  const treeName = input.tree ?? 'standard';
  if (!SOLVED_STREETS.includes(street)) throw coded('SOLVER_SPEC_INVALID', 'street');
  if (!Object.hasOwn(STREET_LINES, flopLine) || (street === 'river' && !Object.hasOwn(STREET_LINES, turnLine))) throw coded('SOLVER_SPEC_INVALID', 'line');
  const tree = treePreset(treeName);
  presetKeys(input);
  const situation = preflopSituation({ seated, potType, opener, defender }, chartOf);
  if (!situation) throw coded('SOLVER_SPEC_INVALID', 'the chart does not cover this preflop situation');
  if (!Array.isArray(board) || board.length !== BOARD_CARDS[street]) throw coded('SOLVER_SPEC_INVALID', 'board');
  const cards = board.map((card) => cardInt(card));
  if (cards.some((card) => card < 0) || new Set(cards).size !== cards.length) throw coded('SOLVER_SPEC_INVALID', 'board');

  const order = postflopOrder(seated);
  const openerSide = order.indexOf(opener) < order.indexOf(defender) ? 0 : 1;
  const sides = openerSide === 0 ? [opener, defender] : [defender, opener];
  const aggressor = potType === 'srp' ? openerSide : 1 - openerSide;
  const committed = potType === 'srp' ? SIZES_V3.openBb : SIZES_V3.threeBetBb;
  // Blinds posted by players who are no longer in the hand stay in the pot.
  const dead = (sides.includes('SB') ? 0 : 0.5) + (sides.includes('BB') ? 0 : 1);
  let pot = 2 * committed + dead;
  let stack = PRESET_STACK_BB - committed;
  const bySide = openerSide === 0 ? [situation.ranges.opener, situation.ranges.defender] : [situation.ranges.defender, situation.ranges.opener];
  const seen = [[], []];
  const lines = [];
  for (const [name, count] of [[flopLine, 3], ...(street === 'river' ? [[turnLine, 4]] : [])]) {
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
    if (!(bet < stack)) throw coded('SOLVER_SPEC_INVALID', 'the line leaves no stack behind');
    if (aggressor === 1) seen[0].push({ action: 'check', board: shown });
    seen[aggressor].push({ action: 'raise', board: shown, share: fraction, callAmount: 0 });
    seen[1 - aggressor].push({ action: 'call', board: shown, potTotal: pot + exact, callAmount: exact, amount: exact });
    lines.push({ street: count === 3 ? 'flop' : 'turn', line: name, bet });
    pot = round4(pot + 2 * bet);
    stack = round4(stack - bet);
  }
  const narrowed = bySide.map((range, side) => reweightRange(range, seen[side], { memo: true }));
  if (narrowed.some((range) => range === null)) throw coded('SOLVER_RANGE_EMPTY', 'a range has no hand left after the line');
  const spec = { schemaVersion: SPOT_SCHEMA_VERSION, street, board: [...board], pot: round4(pot), stack: round4(stack), ranges: narrowed,
    tree, line: null, observed: null };
  const context = { origin: 'preset', seated, potType, positions: sides, opener, defender, aggressor, lines, tree: treeName,
    ranges: { source: 'local-preflop-baseline@3.0.0', method: COACH_RANGE_METHOD.id, calibrated: false, projected: false, projection: [], heroOutside: false } };
  return { spec, context, spotKeys: situation.spotKeys };
}
