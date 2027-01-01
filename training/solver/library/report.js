// The report over the solved flops of one configuration (#577, pure): how often each side bets, with what sizes, how often a check
// is followed by a raise, and what the spot is worth, over a whole set of flops, over those that look alike, and flop by flop.
//
//   weight  A flop counts by what it stands for in its set times how much of the two ranges meets on it (pairMass). The sum over a
//           set comes near the sum over all 22,100 flops; the weight of one flop is not how often that flop is dealt.
//   rate    Every rate is a sum of how often a decision is reached (item.js `reach`) over another: of the decision after an action,
//           over the decision the action is taken at. (The mix of a node is not used: it is missing where a node is seldom reached.)
//           Only an action that always leads to a decision is counted so: a bet, a raise, an all-in that is not a call.
//   value   What a flop is worth to a player is read of the values an item has, which are missing where the range hardly ever takes
//           an action. How each was read, and the weight of the flops that have none, is said with it.
import { cardInt } from '../../../shared/poker-eval.js';
import { pairMass } from '../cfr.js';
import { rangeHands } from '../ranges.js';
import { CONVERGED_SHARE } from '../solution.js';
import { shapeOf } from './flop-pick.js';
import { FLOP_SETS } from './flop-sets.js';
import { UNITS, flopLines } from './item.js';

export const REPORT_LIMITS = Object.freeze({
  // A decision reached in less than this share of the deals has no rate: its millionths are mostly rounding.
  reached: 0.001,
  // The least share of the weight that must have a value for the sum to be said.
  valued: 0.9,
  // Fewer flops than this in a group are too few to say anything of.
  group: 3,
});
/**
 * How far the betting rate of a set was from that of all 1,755 flops, in the two small games in which all were solved (points of a
 * hundred; `usual` the middle one, `worst` the largest): over all flops, picking anew sixteen times from a part of them, and over
 * the flops that look alike, of the set itself. `value`: how far the value to the first player was with the set itself, the larger of
 * the two games, in parts of a hundred of the pot. No other number of a report was measured so.
 */
export const SET_ERRORS = Object.freeze({
  'fs1-25': Object.freeze({ all: Object.freeze({ usual: 3.2, worst: 5.4 }), groups: Object.freeze({ usual: 2.8, worst: 10.1 }), value: 0.28 }),
  'fs1-49': Object.freeze({ all: Object.freeze({ usual: 1.4, worst: 3.5 }), groups: Object.freeze({ usual: 1.8, worst: 6.3 }), value: 0.23 }),
  'fs1-95': Object.freeze({ all: Object.freeze({ usual: 0.7, worst: 1.6 }), groups: Object.freeze({ usual: 1.3, worst: 7.0 }), value: 0.18 }),
});

const SETS = Object.keys(FLOP_SETS); // from small to large, each one the beginning of the next
const AGGRESSIVE = new Set(['bet', 'raise', 'allin']);

/** The largest set whose flops are all there (`has(flop)`), of those with at most `most` flops, or null; and how many of the smallest are missing. */
export function wholeSet(has, most = Infinity) {
  const counts = SETS.map((id) => FLOP_SETS[id].filter(([flop]) => !has(flop)).length);
  const at = counts.findLastIndex((missing, i) => missing === 0 && FLOP_SETS[SETS[i]].length <= most);
  return { set: at < 0 ? null : SETS[at], missing: counts[0] };
}

/** The decisions a report is about, of the lines of a flop: indexes into the nodes of an item. */
function placesOf(lines) {
  const below = lines.map(() => []);
  lines.forEach((line, at) => { if (line.from >= 0 && AGGRESSIVE.has(lines[line.from].actions[line.by].kind)) below[line.from].push(at); });
  // (Whoever is first to act on a flop can check.)
  const checked = lines.findIndex((line) => line.from === 0 && lines[0].actions[line.by].kind === 'check');
  return {
    bets: (at) => below[at],
    opening: 0,
    checked,
    // After a check and a bet: where a raise is among the actions. (Of a bet that is all in there is only a call and a fold.)
    raisable: below[checked].filter((at) => below[at].length > 0),
  };
}

/**
 * How the value of a decision to the one who makes it is read, in thousandths of a big blind: { how: 'mixed' } the mean over the
 * classes of what each gets with its own mix; 'one' the only action that has a value, as if every hand took it, when some class has
 * no value of its own; or null.
 */
export function nodeValue([, , classes]) {
  const total = classes.reduce((sum, [, share]) => sum + share, 0);
  if (total === 0) return null;
  const mean = (of) => classes.reduce((sum, row) => sum + row[1] * of(row), 0) / total;
  if (classes.every(([, , value]) => value !== null)) return { how: 'mixed', value: mean(([, , value]) => value) };
  const actions = classes[0][4].map((_, action) => action).filter((action) => classes.some((row) => row[4][action] !== null));
  if (actions.length !== 1 || classes.some((row) => row[4][actions[0]] === null)) return null;
  return { how: 'one', action: actions[0], value: mean((row) => row[4][actions[0]]) };
}

/** What a flop is worth to the two players, each { how, value } in big blinds or null. */
function flopValues(nodes, lines, spot) {
  const said = (found, value) => ({ how: found.how, value });
  const first = nodeValue(nodes[0]);
  const oop = first === null ? null : said(first, first.value / UNITS.value);
  if (spot.utility === undefined) return [oop, first === null ? null : said(first, spot.pot - first.value / UNITS.value)];
  // In a tournament the two do not sum to the pot: the second player's is what the decisions after the first action are worth.
  const after = lines.flatMap((line, at) => (line.from === 0 && nodes[at][0] > 0 ? [at] : []));
  const found = after.map((at) => nodeValue(nodes[at]));
  if (found.length === 0 || found.includes(null)) return [oop, null];
  const reach = after.reduce((sum, at) => sum + nodes[at][0], 0);
  return [oop, { how: found.every(({ how }) => how === 'mixed') ? 'mixed' : 'one', value: after.reduce((sum, at, i) => sum + nodes[at][0] * found[i].value, 0) / reach / UNITS.value }];
}

/** The two values summed over `flops`: { value (or null), mixed, one, none } the last three the shares of the weight. */
function sumValue(flops, player) {
  const weight = { mixed: 0, one: 0, none: 0 };
  let sum = 0;
  for (const { mass, values } of flops) {
    const found = values[player];
    weight[found?.how ?? 'none'] += mass;
    if (found !== null) sum += mass * found.value;
  }
  const all = weight.mixed + weight.one + weight.none;
  const valued = weight.mixed + weight.one;
  return { value: valued >= REPORT_LIMITS.valued * all ? sum / valued : null, mixed: weight.mixed / all, one: weight.one / all, none: weight.none / all };
}

/** The rates and values of some flops together. */
function summed(flops, lines, places) {
  const whole = flops.reduce((sum, { mass }) => sum + mass, 0);
  const reached = (list) => flops.reduce((sum, { mass, nodes }) => sum + mass * list.reduce((all, at) => all + nodes[at][0], 0) / UNITS.share, 0);
  // (Every reach was rounded by itself, so that those after a decision may come to a little more than its own, and than all there is.)
  // (One reached in just that share of the deals has a rate, whichever way the sum was rounded: the next below it is a millionth less.)
  const least = REPORT_LIMITS.reached * whole * (1 - 1e-9);
  const rate = (to, of) => { const under = reached(of); return { rate: under < least || under === 0 ? null : Math.min(1, reached(to) / under), reached: Math.min(1, under / whole) }; };
  const betting = (at) => {
    const bets = places.bets(at);
    return { ...rate(bets, [at]), sizes: bets.map((to) => ({ ...lines[at].actions[lines[to].by], ...rate([to], bets) })) };
  };
  return {
    first: betting(places.opening),
    checked: betting(places.checked),
    // null: no bet after a check can be raised.
    checkRaise: places.raisable.length === 0 ? null : rate(places.raisable.flatMap(places.bets), places.raisable),
    ev: [sumValue(flops, 0), sumValue(flops, 1)],
  };
}

const highOf = (rank) => (rank === 12 ? 'A' : rank === 11 ? 'K' : rank === 10 ? 'Q' : rank >= 8 ? 'JT' : 'low');
/** What the flops are grouped by; a flop is in one group of each. */
const GROUPS = Object.freeze({
  suit: ({ suit }) => suit,
  pair: ({ pair }) => (pair === 'none' ? 'none' : 'paired'),
  high: ({ ranks }) => highOf(ranks[0]),
  straights: ({ made }) => (made === 0 ? 'none' : made <= 2 ? 'some' : 'many'),
});
export const GROUP_KEYS = Object.freeze({ suit: ['rainbow', 'two', 'mono'], pair: ['none', 'paired'], high: ['A', 'K', 'Q', 'JT', 'low'], straights: ['none', 'some', 'many'] });

/**
 * The report of a configuration over a whole set: `contents` the content of every flop of it (item.js), as Map flop -> content.
 *   { set, flops, all, groups: [{ by, key, flops, ...(as `all`) or few: true }], rows: [{ flop, share, gapShare, iterations, ...(as `all`) }],
 *     accuracy: { most, mean, unconverged }, errors }
 * `all`: { first, checked: { rate, reached, sizes: [{ kind, to, rate, reached }] }, checkRaise: { rate, reached } or null, ev: [first to act, last] }.
 */
export function libraryReport(set, contents) {
  const spots = FLOP_SETS[set].map(([flop, share]) => ({ flop, share, content: contents.get(flop) }));
  const lines = flopLines(spots[0].content.spec.spot);
  const places = placesOf(lines);
  const flops = spots.map(({ flop, share, content }) => {
    const { spot } = content.spec;
    const board = spot.board.map((card) => cardInt(card));
    return { flop, nodes: content.nodes, end: content.end, shape: shapeOf({ cards: spot.board }), mass: share * pairMass(spot.ranges.map((range) => rangeHands(range, board))), values: flopValues(content.nodes, lines, spot) };
  });
  const whole = flops.reduce((sum, { mass }) => sum + mass, 0);
  const gaps = flops.map(({ end }) => end.gapShare / UNITS.share);
  return {
    set, flops: flops.length, errors: SET_ERRORS[set],
    all: summed(flops, lines, places),
    groups: Object.entries(GROUP_KEYS).flatMap(([by, keys]) => keys.map((key) => {
      const those = flops.filter(({ shape }) => GROUPS[by](shape) === key);
      return those.length < REPORT_LIMITS.group ? { by, key, flops: those.length, few: true } : { by, key, flops: those.length, ...summed(those, lines, places) };
    })),
    rows: flops.map((one) => ({ flop: one.flop, share: one.mass / whole, gapShare: one.end.gapShare / UNITS.share, iterations: one.end.iterations, ...summed([one], lines, places) })),
    accuracy: { most: Math.max(...gaps), mean: gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length, unconverged: gaps.filter((gap) => gap > CONVERGED_SHARE).length },
  };
}
