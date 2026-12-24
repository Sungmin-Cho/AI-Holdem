// Terminal utilities of the solver kernel (pure).
//
// A utility gives each player a value at every terminal: at a fold u[p], at a showdown win[p], lose[p] and tie[p]
// (what p gets for winning, losing and splitting it). Chip EV, the default, is the zero-sum utility of cfr.js. A
// general table (ICM equity, epic #404 P2) is given per template, terminal by terminal in preorder (kernel-tree.js
// terminalsOf lists them with what each player has in): a terminal's resulting stacks depend only on its
// commitments, which the template fixes, so the table does not grow with the tree.
//
// Inside the kernel a utility is { general, bound, tables }: per template a Float64Array of 6 per node, player p's
// values of node i at 6i + 3p (a fold uses the first of its three).
import { NODE, isObject, listOf, plainTyped } from './kernel-base.js';
import { icmTable, spotIcm } from './icm-table.js';

const { FOLD, SHOWDOWN } = NODE;
// No utility value may exceed this in magnitude: a finite value can still overflow the f32 storage (1e39 turns a
// regret into Infinity and a strategy sum into NaN after one traversal), and 1e6 times any iteration count and hand
// mass stays far inside it.
export const UTILITY_LIMIT = 1e6;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** Chip EV: a fold costs the folder what it put in and pays the other the same; a showdown is +amount or -amount, a tie 0. */
export function chipUtility(spot) {
  const tables = spot.templateSet.templates.map((T) => {
    const table = new Float64Array(6 * T.size);
    for (let node = 0; node < T.size; node += 1) {
      const amount = T.amount[node];
      for (let p = 0; p < 2; p += 1) {
        const at = 6 * node + 3 * p;
        if (T.kind[node] === FOLD) table[at] = T.player[node] === p ? -amount : amount;
        else { table[at] = amount; table[at + 1] = -amount; } // a showdown (any other node's amount is 0 and never read)
      }
    }
    return table;
  });
  // Every amount is at most half the pot plus a stack, so every value a traversal returns is at most this per hand.
  return { general: false, bound: spot.pot + 2 * spot.stack, tables };
}

// Both values of a pair, or null unless both are finite numbers of magnitude at most UTILITY_LIMIT.
const pairOf = (value) => {
  const pair = listOf(value, 2);
  return pair?.every((x) => typeof x === 'number' && Math.abs(x) <= UTILITY_LIMIT) ? pair : null;
};

/**
 * A general utility from a table: `templates[t]` lists the terminals of template t in preorder, a fold as
 * { u: [u0, u1] } and a showdown as { win: [w0, w1], lose: [l0, l1], tie: [t0, t1] }. SOLVER_SPEC_INVALID unless the
 * table has exactly the spot's terminals and every value is a finite number of magnitude at most UTILITY_LIMIT. Every
 * part of the table is read once: what was checked is what is compiled.
 */
export function generalUtility(spot, table) {
  const { templates } = spot.templateSet;
  const bad = (what) => coded('SOLVER_SPEC_INVALID', what);
  const lists = isObject(table) ? listOf(table.templates, templates.length) : null;
  if (lists === null) throw bad('utility table');
  const tables = templates.map((T, t) => {
    const ends = [...T.kind.keys()].filter((node) => T.kind[node] === FOLD || T.kind[node] === SHOWDOWN);
    const rows = listOf(lists[t], ends.length);
    if (rows === null) throw bad('utility table');
    const out = new Float64Array(6 * T.size);
    ends.forEach((node, row) => {
      const entry = rows[row];
      const keys = isObject(entry) ? Object.keys(entry).sort().join(',') : '';
      if (T.kind[node] === FOLD) {
        const u = keys === 'u' ? pairOf(entry.u) : null;
        if (!u) throw bad('utility of a fold');
        out[6 * node] = u[0];
        out[6 * node + 3] = u[1];
        return;
      }
      const values = keys === 'lose,tie,win' ? [pairOf(entry.win), pairOf(entry.lose), pairOf(entry.tie)] : [null];
      if (values.includes(null)) throw bad('utility of a showdown');
      values.forEach((pair, k) => { out[6 * node + k] = pair[0]; out[6 * node + 3 + k] = pair[1]; });
    });
    return out;
  });
  return { general: true, bound: UTILITY_LIMIT, tables };
}

/**
 * The utility a spot is solved with: its description says which game it is. A tournament spot's is its own ICM table
 * (icm-table.js), and no table may be given for it (SOLVER_SPEC_INVALID): nothing but the description decides what its
 * terminals are worth. Any other spot's is chip EV, or the general `table` given (tests, and what comes after). A
 * tournament spot's names its spot (`description`): a part takes no other (utilityOfPart).
 */
export function spotUtility(spot, table = null) {
  if (spotIcm(spot) !== null) {
    if (table !== null) throw coded('SOLVER_SPEC_INVALID', 'a tournament spot is solved with its own utility');
    return { ...generalUtility(spot, icmTable(spot)), description: spot.description };
  }
  return table === null ? chipUtility(spot) : generalUtility(spot, table);
}

/**
 * The kernel's own check of an internal utility (a worker receives it in a message, a local solve from its caller):
 * shape, the bound its kind has (chip EV: the pot and both stacks; a general table: UTILITY_LIMIT; a bound of its own
 * would let a value past every range check), and every value within it. Chip EV is the spot's own table and no other:
 * the batched terminals compute a win, a loss and a tie from the pot, so other values would give one answer in lanes
 * and another without. A tournament spot's is its own ICM table, value for value. Returns a new utility with tables of its own: each table is read once, all before any is
 * checked, and copied, and the copy is what is checked and solved, whatever is written into the given one later.
 */
export function checkUtility(spot, utility) {
  const { templates } = spot.templateSet;
  const bad = () => coded('SOLVER_SPEC_INVALID', 'utility');
  if (!isObject(utility)) throw bad();
  const general = utility.general;
  const bound = utility.bound;
  const held = listOf(utility.tables, templates.length);
  const icm = spotIcm(spot) !== null;
  // A tournament spot is never solved as chip EV, nor with any table but its own ICM (spotUtility): its description,
  // and nothing given beside it, says what its terminals are worth.
  if (typeof general !== 'boolean' || held === null || (!general && icm)) throw bad();
  const own = general ? (icm ? spotUtility(spot) : null) : chipUtility(spot);
  if (typeof bound !== 'number' || bound !== (general ? UTILITY_LIMIT : own.bound) || !(bound > 0 && bound < Infinity)) throw bad();
  const tables = templates.map((T, t) => {
    const typed = plainTyped(held[t], 'Float64Array');
    if (!typed || typed.length !== 6 * T.size) throw bad();
    const table = new Float64Array(held[t]);
    for (let i = 0; i < table.length; i += 1) {
      if (!(Math.abs(table[i]) <= bound) || (own && !Object.is(table[i], own.tables[t][i]))) throw bad();
    }
    return table;
  });
  // A tournament spot's, checked to be its own, names it: what a part of it takes (utilityOfPart).
  return { general, bound, tables, ...(icm ? { description: spot.description } : {}) };
}

/**
 * SOLVER_INTERNAL unless `utility` may be solved on `spot` by a part or a split solver (kernel.js createPart, kernel-split.js
 * createSplitSolver), which take what they are given: a tournament spot's must be one spotUtility or checkUtility made for
 * that spot and no other (both check it is its own ICM table), so no chip table, and no table of another spot, is solved
 * as one. A chip spot's is taken as before. This guards the argument a caller most easily gets wrong; the other parts a
 * caller assembles (trees, the upper part, the transport) are its own to take from one spot, as this repository's callers
 * do (tools/lab-solver-job.js, tools/solver-workers.js) and as for a chip spot.
 */
export function utilityOfPart(spot, utility) {
  if (spotIcm(spot) !== null && !(utility?.general === true && utility.description === spot.description)) {
    throw coded('SOLVER_INTERNAL', 'a utility that was not made for this tournament spot');
  }
}
