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
import { NODE, entriesOf, isObject, plainTyped } from './kernel.js';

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

// A pair is read once, both values by index (a pair with a hole keeps its length, and every() would skip the hole):
// the values checked are the values compiled. null unless both are finite numbers of magnitude at most UTILITY_LIMIT.
const valueOk = (x) => typeof x === 'number' && Math.abs(x) <= UTILITY_LIMIT;
const pairOf = (value) => {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const a = value[0];
  const b = value[1];
  return valueOk(a) && valueOk(b) ? [a, b] : null;
};

/**
 * A general utility from a table: `templates[t]` lists the terminals of template t in preorder, a fold as
 * { u: [u0, u1] } and a showdown as { win: [w0, w1], lose: [l0, l1], tie: [t0, t1] }. SOLVER_SPEC_INVALID unless the
 * table has exactly the spot's terminals and every value is a finite number of magnitude at most UTILITY_LIMIT.
 */
export function generalUtility(spot, table) {
  const { templates } = spot.templateSet;
  if (!isObject(table) || !Array.isArray(table.templates) || table.templates.length !== templates.length) {
    throw coded('SOLVER_SPEC_INVALID', 'utility table');
  }
  const tables = templates.map((T, t) => {
    const rows = table.templates[t];
    if (!Array.isArray(rows)) throw coded('SOLVER_SPEC_INVALID', 'utility table');
    const out = new Float64Array(6 * T.size);
    let row = 0;
    for (let node = 0; node < T.size; node += 1) {
      const kind = T.kind[node];
      if (kind !== FOLD && kind !== SHOWDOWN) continue;
      const entry = rows[row];
      row += 1;
      const keys = isObject(entry) ? Object.keys(entry).sort().join(',') : '';
      if (kind === FOLD) {
        const u = keys === 'u' ? pairOf(entry.u) : null;
        if (!u) throw coded('SOLVER_SPEC_INVALID', 'utility of a fold');
        out[6 * node] = u[0];
        out[6 * node + 3] = u[1];
      } else {
        const win = keys === 'lose,tie,win' ? pairOf(entry.win) : null;
        const lose = win ? pairOf(entry.lose) : null;
        const tie = lose ? pairOf(entry.tie) : null;
        if (!tie) throw coded('SOLVER_SPEC_INVALID', 'utility of a showdown');
        for (let p = 0; p < 2; p += 1) {
          out[6 * node + 3 * p] = win[p];
          out[6 * node + 3 * p + 1] = lose[p];
          out[6 * node + 3 * p + 2] = tie[p];
        }
      }
    }
    if (row !== rows.length) throw coded('SOLVER_SPEC_INVALID', 'utility table');
    return out;
  });
  return { general: true, bound: UTILITY_LIMIT, tables };
}

/**
 * The kernel's own check of an internal utility (a worker receives it in a message; the coordinator checks what it
 * compiled, so every thread count takes the same tables): shape, the bound its kind has (chip EV: the pot and both
 * stacks; a general table: UTILITY_LIMIT; a bound of its own would let a value past every range check), and every
 * value within it. Chip EV is the spot's own table and no other: the batched terminals compute a win, a loss and a tie
 * from the pot, so other values would give one answer in lanes and another without. Returns a new utility with tables
 * of its own: each table is read once, all before any is checked, and copied, and the copy is what is checked and
 * solved, whatever is written into the given one later.
 */
export function checkUtility(spot, utility) {
  const { templates } = spot.templateSet;
  const bad = () => coded('SOLVER_SPEC_INVALID', 'utility');
  if (!isObject(utility)) throw bad();
  const general = utility.general;
  const bound = utility.bound;
  const list = utility.tables;
  if (typeof general !== 'boolean' || !Array.isArray(list) || list.length !== templates.length) throw bad();
  const chips = general ? null : chipUtility(spot);
  if (typeof bound !== 'number' || bound !== (general ? UTILITY_LIMIT : chips.bound) || !(bound > 0 && bound < Infinity)) throw bad();
  const held = entriesOf(list, templates.length);
  const tables = templates.map((T, t) => {
    const typed = plainTyped(held[t], 'Float64Array');
    if (!typed || typed.length !== 6 * T.size) throw bad();
    const table = new Float64Array(held[t]);
    for (let i = 0; i < table.length; i += 1) {
      if (!(Math.abs(table[i]) <= bound) || (chips && !Object.is(table[i], chips.tables[t][i]))) throw bad();
    }
    return table;
  });
  return { general, bound, tables };
}
