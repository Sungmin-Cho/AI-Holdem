// What the ends of a three-handed subgame are worth to its players (pure): chips, or the prize money the chips are worth
// (ICM) in a tournament of three to nine seats.
//
// What is won at an end is said by `settle`, here and nowhere else: the main pot, which everyone still in contends for; the side pot,
// what the two who have put in more than the third contend for between themselves; and what is one player's for sure. An end is
// decided by the set W of the players who take the main pot, and where there is a side pot by the set V of those who take that one.
//
// A value is counted from the state in which the players who are in at the start share the starting pot equally, in big blinds:
//   chips   -P/3 - c_p, and what p wins, where P is the starting pot and c_p what p has put in: the three values of an end add up to 0
//   ICM     the change of p's prize money, times all the chips in play over the prize pool: the unit of icm-table.js, in which
//           winner-take-all is worth the chips. (The values of an end do not add up to 0 over the three: seats out of the hand
//           gain and lose prize money too.)
// Prize money is that of training/pushfold/icm-value.js: the seats with chips by Malmuth-Harville, and the seats a hand busts
// by the stacks they began the hand with, larger first. Those stacks are not the ones behind now plus a share of the pot, hence
// `starts` in the spot.
import { SCALE, handValues } from '../pushfold/icm-value.js';
import { ICM_UNIT } from './icm-table.js';
import { NODE } from './kernel-base.js';
import { playersIn } from './threeway-tree.js';

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// Big blinds as whole units: a value that is not one (to rounding) is a defect of whoever made it.
function units(bb) {
  const scaled = bb * ICM_UNIT;
  const whole = Math.round(scaled);
  if (!Number.isSafeInteger(whole) || !(Math.abs(scaled - whole) <= 1e-3)) throw coded('SOLVER_INTERNAL', 'an amount that is not a whole chip unit');
  return whole;
}

/**
 * Who contends for what at an end, `commit` being what each has put in on top of the starting pot, and `alive` who is still in (bits):
 *   main    contended for by everyone still in: the starting pot, and of each player what it has put in up to the least that one still
 *           in has. (One who was all in from the start has put in nothing, and contends for the starting pot.)
 *   side    contended for by the two of `deep` (bits) alone: what is above that. 0: there is none, and `deep` is 0
 *   sure    goes to player `sureTo` whatever the hands: everything after the folds; what one player has put in above what anybody still
 *           in has, and what a player who folded has left there. 0: nothing, and `sureTo` is -1
 * There is never more than one side pot: the two deepest of three can put in the same. Amounts are in the unit that is given.
 */
export function settle(pot, commit, alive) {
  const all = pot + commit[0] + commit[1] + commit[2];
  const inHand = [0, 1, 2].filter((p) => (alive >> p) & 1);
  if (inHand.length === 0) throw coded('SOLVER_INTERNAL', 'an end without a player');
  if (inHand.length === 1) return { main: 0, side: 0, deep: 0, sure: all, sureTo: inHand[0] };
  const low = Math.min(...inHand.map((p) => commit[p]));
  const above = inHand.filter((p) => commit[p] > low);
  if (Math.max(...commit) > Math.max(...inHand.map((p) => commit[p]))) throw coded('SOLVER_INTERNAL', 'a player folded who had put in the most');
  if (above.length === 0) return { main: all, side: 0, deep: 0, sure: 0, sureTo: -1 };
  const main = commit.reduce((sum, put) => sum + Math.min(put, low), pot);
  const rest = commit.reduce((sum, put) => sum + Math.max(put - low, 0), 0);
  if (above.length === 1) return { main, side: 0, deep: 0, sure: rest, sureTo: above[0] };
  if (commit[above[0]] !== commit[above[1]]) throw coded('SOLVER_INTERNAL', 'more than one side pot');
  return { main, side: rest, deep: (1 << above[0]) | (1 << above[1]), sure: 0, sureTo: -1 };
}

/** The most that can be put in, player by player: no more than somebody else has, as the rest would come back. */
export const playable = (stacks) => { const [, second] = [...stacks].sort((a, b) => b - a); return stacks.map((stack) => Math.min(stack, second)); };

/**
 * The values of a spot's ends, without its templates. `utility` is that of a normalized three-player spot (threeway-spot.js)
 * or null (chips), `stacks` what each player can put in and `alive` who is in at the start.
 *   value(p, commit, alive, W, V)  what p has at an end that W (bits) win, each having put in commit[...] and those of `alive` being
 *                        still in. V: who wins the side pot; it is needed where there is one
 *   potValue(p)          what the starting pot is worth to p: its value with the pot less its value with the others having it
 *   bound                no value is larger than this
 */
export function threewayModel({ pot, stacks, utility = null, alive: start = 7 }) {
  const model = (value, bound) => Object.freeze({
    value, bound,
    potValue: (p) => value(p, [0, 0, 0], start, 1 << p) - value(p, [0, 0, 0], start, start & ~(1 << p)),
  });
  // What p wins at an end, in the unit of the amounts times `scale` (so that whole units stay whole when two or three share them).
  const won = ({ main, side, sure, sureTo }, p, W, V, scale) => {
    if (side > 0 && !(V > 0)) throw coded('SOLVER_INTERNAL', 'a side pot without a winner');
    let amount = (W >> p) & 1 && main > 0 ? (main * scale) / playersIn(W) : 0;
    if (side > 0 && (V >> p) & 1) amount += (side * scale) / playersIn(V);
    if (sureTo === p) amount += sure * scale;
    return amount;
  };
  if (utility === null) {
    const base = pot / playersIn(start);
    // (The empty seat of an oracle game has nothing.)
    return model((p, commit, alive, W, V = 0) => (!((start >> p) & 1) ? 0 : -base - commit[p] + won(settle(pot, commit, alive), p, W, V, 1)), pot + stacks[0] + stacks[1] + stacks[2]);
  }
  const S = utility.stacks.map(units);
  const starts = utility.starts.map(units);
  const payouts = [...utility.payouts];
  const seats = [...utility.seats];
  const P = units(pot);
  const chips = starts.reduce((a, b) => a + b, 0);
  const pool = payouts.reduce((a, b) => a + b, 0);
  // Prize money at an end, for the three players. (SCALE, 2520, is a multiple of 2 and 3.)
  const worth = (commit, alive, W, V) => {
    const end = S.map((stack) => stack * SCALE);
    const shares = settle(P, commit, alive);
    seats.forEach((seat, p) => { end[seat] += -commit[p] * SCALE + won(shares, p, W, V, SCALE); });
    const out = handValues(starts, end, payouts);
    return seats.map((seat) => out[seat]);
  };
  const now = worth([0, 0, 0], start, start, 0);
  const memo = new Map();
  return model((p, commit, alive, W, V = 0) => {
    const put = commit.map(units);
    const key = `${put.join(' ')} ${alive} ${W} ${V}`;
    if (!memo.has(key)) memo.set(key, worth(put, alive, W, V).map((value, k) => ((value - now[k]) * chips) / pool / ICM_UNIT));
    return memo.get(key)[p];
  }, chips / ICM_UNIT);
}

/** How the values of an end with a side pot are kept: this many for each player (sideOrders). */
export const SIDE_VALUES = 11;
// What an order of three hands is worth where there is a side pot, by the strengths of h, a and b: threeway-terminals.js outcomes
// takes the first nine in this order (a is its q and b its r), and splits the seventh in three where a is the one with less.
const SIDE_ORDERS = Object.freeze([[2, 0, 1], [1, 0, 0], [2, 1, 0], [1, 1, 0], [1, 0, 1], [0, 0, 0], [1, 2, 0], [0, 1, 2], [0, 1, 1], [0, 1, 0], [0, 2, 1]]);
/**
 * The values to p of an end with a side pot, SIDE_VALUES of them. `a` and `b` are the two others: p + 1 and p + 2 for the player who has put in
 * less, for whom the first nine orders say who wins the side pot too; for one of the two who contend for it, `a` is the one who has put in
 * less, and where that one has the best hand it takes the order of the other two to say it.
 */
function sideOrders(model, p, commit, deep) {
  const mine = (deep >> p) & 1;
  const next = (p + 1) % 3;
  const a = mine && ((deep >> next) & 1) ? (p + 2) % 3 : next;
  const seats = [p, a, 3 - p - a];
  return SIDE_ORDERS.map((strengths) => {
    const best = (among) => { const top = Math.max(...among.map((k) => strengths[k])); return among.filter((k) => strengths[k] === top).reduce((set, k) => set | (1 << seats[k]), 0); };
    return model.value(p, commit, 7, best([0, 1, 2]), best([0, 1, 2].filter((k) => (deep >> seats[k]) & 1)));
  });
}

/** Whether some end of a spot has a side pot. */
export function hasSidePot({ pot, templateSet }) {
  return templateSet.templates.some((T) => T.kind.some((kind, node) => kind === NODE.SHOWDOWN && settle(pot, T.commitAt.subarray(3 * node, 3 * node + 3), T.aliveAt[node]).side > 0));
}

/**
 * The values of a spot's ends for the kernel, one table per template: { general, bound, sided (hasSidePot), chips, tables, sides }.
 *   chips    in chips, else null. Five numbers a node: for each player what it has when the pots it contends for are shared equally, or 0
 *            when all three are in (each has put in the same for each part of the pot, so that is what it began with); the main pot; the side pot
 *   tables   under any other utility, else null: the value of player p when W wins at `node` = [24 x node + 3 x W + p]
 *   sides    with it, for the templates that have an end with a side pot, else null: { at (by node: where its values start, or -1), values }
 * `general` asks for the tables of a chip spot too, which must solve to the same numbers.
 */
export function threewayTables(spot, { general: asked = false } = {}) {
  const general = asked || spot.utility !== null;
  const model = threewayModel(spot);
  const { bound } = model;
  const { templates } = spot.templateSet;
  const checked = (value) => { if (!(Math.abs(value) <= bound * (1 + 1e-9))) throw coded('SOLVER_INTERNAL', 'an end is worth more than all the chips'); return value; };
  // Every end of a template: what was put in, who is still in and who contends for what.
  const endsOf = function* (T) {
    for (let node = 0; node < T.size; node += 1) {
      if (T.kind[node] !== NODE.FOLD && T.kind[node] !== NODE.SHOWDOWN) continue;
      const commit = Array.from(T.commitAt.subarray(3 * node, 3 * node + 3));
      const alive = T.aliveAt[node];
      yield { node, commit, alive, shares: settle(spot.pot, commit, alive) };
    }
  };
  const sided = hasSidePot(spot);
  if (!general) {
    const base = spot.pot / playersIn(spot.alive);
    const chips = templates.map((T) => {
      const table = new Float64Array(5 * T.size);
      for (const { node, commit, alive, shares: { main, side, sure, sureTo } } of endsOf(T)) {
        table[5 * node + 3] = main;
        table[5 * node + 4] = side;
        if (alive === 7) continue;
        for (let p = 0; p < 3; p += 1) {
          if (!((spot.alive >> p) & 1)) continue; // (The empty seat of an oracle game has nothing.)
          let even = -base - commit[p];
          if (sureTo === p) even += sure;
          if ((alive >> p) & 1 && main > 0) even += main / 2;
          table[5 * node + p] = even;
        }
      }
      return table;
    });
    return { general, bound, sided, chips, tables: null, sides: null };
  }
  const tables = templates.map((T) => {
    const table = new Float64Array(24 * T.size);
    for (const { node, commit, alive, shares } of endsOf(T)) {
      if (shares.side > 0) continue;
      for (let W = 1; W < 8; W += 1) {
        if ((W & ~alive) !== 0 || (T.kind[node] === NODE.FOLD && W !== alive)) continue;
        for (let p = 0; p < 3; p += 1) table[24 * node + 3 * W + p] = checked(model.value(p, commit, alive, W));
      }
    }
    return table;
  });
  const sides = templates.map((T) => {
    const found = [...endsOf(T)].filter(({ shares }) => shares.side > 0);
    if (found.length === 0) return null;
    const at = new Int32Array(T.size).fill(-1);
    const values = new Float64Array(3 * SIDE_VALUES * found.length);
    found.forEach(({ node, commit, shares: { deep } }, k) => {
      at[node] = 3 * SIDE_VALUES * k;
      for (let p = 0; p < 3; p += 1) values.set(sideOrders(model, p, commit, deep).map(checked), at[node] + p * SIDE_VALUES);
    });
    return { at, values };
  });
  return { general, bound, sided, chips: null, tables, sides };
}

/** Bytes of the arrays threewayTables makes. */
export function tablesBytes(spot) {
  if (spot.utility === null) return 8 * 5 * spot.templateSet.templates.reduce((sum, T) => sum + T.size, 0);
  return spot.templateSet.templates.reduce((sum, T) => {
    let count = 0;
    for (let node = 0; node < T.size; node += 1) if (T.kind[node] === NODE.SHOWDOWN && settle(spot.pot, T.commitAt.subarray(3 * node, 3 * node + 3), T.aliveAt[node]).side > 0) count += 1;
    return sum + 8 * 24 * T.size + (count > 0 ? 4 * T.size + 8 * 3 * SIDE_VALUES * count : 0);
  }, 0);
}
