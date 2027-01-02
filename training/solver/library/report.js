// The report over the solved flops of one configuration (#577, pure): how often each side bets, with what sizes, how often a check
// is followed by a raise, and what the spot is worth, over a whole set of flops, over those that look alike, and flop by flop.
//
//   weight  A flop counts by what it stands for in its set times how much of the two ranges meets on it (pairMass). The sum over a
//           set comes near the sum over all 22,100 flops; the weight of one flop is not how often that flop is dealt.
//   rate    Every rate is a sum of how often a decision is reached (item.js `reach`) over another: of the decision after an action,
//           over the decision the action is taken at. (The mix of a node is not used: it is missing where a node is seldom reached.)
//           Only an action that always leads to a decision is counted so: a bet, a raise, an all-in that is not a call.
//   value   What a flop is worth to a player is read of the values an item has, which are missing where the range hardly ever takes
//           an action. What of the range took such an action may be wrong by all a hand can be worth: that bound is said with the
//           value, and a value that may be off by more than REPORT_LIMITS.bound of the pot is not said. The bound is of those
//           actions alone: what the stored numbers were rounded by (millionths of a share, thousandths of a value) is not in it.
import { cardInt } from '../../../shared/poker-eval.js';
import { pairMass } from '../cfr.js';
import { icmModel } from '../icm-table.js';
import { rangeHands } from '../ranges.js';
import { CONVERGED_SHARE } from '../solution.js';
import { shapeOf } from './flop-pick.js';
import { FLOP_SETS } from './flop-sets.js';
import { UNITS, flopLines } from './item.js';

export const REPORT_LIMITS = Object.freeze({
  // A decision reached in less than this share of the deals has no rate: its millionths are mostly rounding.
  reached: 0.001,
  // A value is said when it can be off by no more than this share of the starting pot.
  bound: 0.03,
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

/** How far apart two things a hand of each player can be worth are, at any decision of a flop: in big blinds (prize-equivalent in a tournament). */
export function valueWidths({ pot, stack, utility }) {
  // In chips a hand loses at most its stack and wins at most the pot and the other's.
  if (utility === undefined) return [pot + 2 * stack, pot + 2 * stack];
  const { win, lose } = icmModel({ pot, utility }).terminal('showdown', null, pot / 2 + stack);
  return [win[0] - lose[0], win[1] - lose[1]];
}

/**
 * Parts of a whole, each { weight, value, missing, unread }, as one: `value` the mean of what was read (null when nothing was),
 * `missing` the share of the weight that may be off by all a hand can be worth, `unread` that of which nothing was read (a part of
 * `missing`). Each part counts in the mean by what was read of it: then the whole is off by at most `missing` of that width.
 */
function together(parts) {
  let weight = 0, read = 0, sum = 0, missing = 0, unread = 0;
  for (const part of parts) {
    weight += part.weight;
    missing += part.weight * part.missing;
    unread += part.weight * part.unread;
    if (part.value === null) continue;
    read += part.weight * (1 - part.unread);
    sum += part.weight * (1 - part.unread) * part.value;
  }
  return weight === 0 ? { value: null, missing: 1, unread: 1 } : { value: read > 0 ? sum / read : null, missing: missing / weight, unread: unread / weight };
}
const NOTHING = Object.freeze({ value: null, missing: 1, unread: 1 });

/**
 * What a decision is worth to the one who makes it: { value (thousandths of a big blind, or null), missing, unread } as `together`,
 * or null when no hand is there. A class counts with the value of its own mix; one that has none with the largest value of an
 * action that has one (`byBest`, or when one action alone has a value), its share of the actions without one being what is missing.
 */
export function nodeValue([, , classes], byBest) {
  if (classes.reduce((sum, [, share]) => sum + share, 0) === 0) return null;
  const valued = classes[0][4].filter((_, action) => classes.some((row) => row[4][action] !== null)).length;
  return together(classes.map(([, share, value, freq, ev]) => {
    if (value !== null) return { weight: share, value, missing: 0, unread: 0 };
    // Facing a bet the hands of one class part ways (some call, some fold): the mean of an action over them says nothing of what they get.
    const known = byBest || valued === 1 ? ev.filter((x) => x !== null) : [];
    if (known.length === 0) return { weight: share, ...NOTHING };
    // (Each frequency was rounded: half a ten-thousandth more for each.)
    const missing = ev.reduce((sum, x, action) => (x === null ? sum + (freq[action] + 0.5) / UNITS.freq : sum), 0);
    return { weight: share, value: Math.max(...known), missing: Math.min(1, missing), unread: 0 };
  }));
}

/** What a flop is worth to the two players, each { value (big blinds, or null), missing, unread, width }. */
function flopValues(nodes, lines, spot) {
  const widths = valueWidths(spot);
  const first = nodeValue(nodes[0], true) ?? NOTHING;
  let second;
  if (spot.utility === undefined) second = { ...first, value: first.value === null ? null : spot.pot * UNITS.value - first.value };
  // In a tournament the two do not sum to the pot: the second player's is what the decisions after the first action are worth.
  else {
    second = together(lines.flatMap((line, at) => (line.from === 0 && nodes[at][0] > 0
      ? [{ weight: nodes[at][0], ...(nodeValue(nodes[at], line.toCall === 0) ?? NOTHING) }] : [])));
  }
  return [first, second].map(({ value, missing, unread }, player) => ({ value: value === null ? null : value / UNITS.value, missing, unread, width: widths[player] }));
}

/** A value and what it may be off by, as it is said: { value (null when `bound`, in big blinds, is too large), bound, missing, unread }. */
export function saidValue({ value, missing, unread }, width, pot) {
  const bound = missing * width;
  // (`missing` is a mean of floats: one that comes to just the limit may land a hair above it.)
  return { value: value !== null && bound <= REPORT_LIMITS.bound * pot * (1 + 1e-9) ? value : null, bound, missing, unread };
}

/** The two values summed over `flops`, as `saidValue`. */
function sumValue(flops, player, pot) {
  const sum = together(flops.map(({ mass, values }) => ({ weight: mass, ...values[player] })));
  // (The width is the same on every flop of a configuration: the pot, the stacks and the prizes are its.)
  return saidValue(sum, flops[0].values[player].width, pot);
}

/** The rates and values of some flops together. */
function summed(flops, lines, places, pot) {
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
    ev: [sumValue(flops, 0, pot), sumValue(flops, 1, pot)],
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
 * `all`: { first, checked: { rate, reached, sizes: [{ kind, to, rate, reached }] }, checkRaise: { rate, reached } or null,
 * ev: [first to act, last] } each of `ev` as `saidValue`.
 */
export function libraryReport(set, contents) {
  const spots = FLOP_SETS[set].map(([flop, share]) => ({ flop, share, content: contents.get(flop) }));
  const lines = flopLines(spots[0].content.spec.spot);
  const { pot } = spots[0].content.spec.spot;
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
    all: summed(flops, lines, places, pot),
    groups: Object.entries(GROUP_KEYS).flatMap(([by, keys]) => keys.map((key) => {
      const those = flops.filter(({ shape }) => GROUPS[by](shape) === key);
      return those.length < REPORT_LIMITS.group ? { by, key, flops: those.length, few: true } : { by, key, flops: those.length, ...summed(those, lines, places, pot) };
    })),
    rows: flops.map((one) => ({ flop: one.flop, share: one.mass / whole, gapShare: one.end.gapShare / UNITS.share, iterations: one.end.iterations, ...summed([one], lines, places, pot) })),
    accuracy: { most: Math.max(...gaps), mean: gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length, unconverged: gaps.filter((gap) => gap > CONVERGED_SHARE).length },
  };
}
