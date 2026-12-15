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
import { NODE } from './kernel.js';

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
        else if (T.kind[node] === SHOWDOWN) { table[at] = amount; table[at + 1] = -amount; }
      }
    }
    return table;
  });
  // Every amount is at most half the pot plus a stack, so every value a traversal returns is at most this per hand.
  return { general: false, bound: spot.pot + 2 * spot.stack, tables };
}

// Both values by index: a pair with a hole keeps its length, and every() would skip the hole.
const valueOk = (x) => typeof x === 'number' && Number.isFinite(x) && Math.abs(x) <= UTILITY_LIMIT;
const pair = (value) => Array.isArray(value) && value.length === 2 && valueOk(value[0]) && valueOk(value[1]);

/**
 * A general utility from a table: `templates[t]` lists the terminals of template t in preorder, a fold as
 * { u: [u0, u1] } and a showdown as { win: [w0, w1], lose: [l0, l1], tie: [t0, t1] }. SOLVER_SPEC_INVALID unless the
 * table has exactly the spot's terminals and every value is a finite number of magnitude at most UTILITY_LIMIT.
 */
export function generalUtility(spot, table) {
  const { templates } = spot.templateSet;
  if (!table || typeof table !== 'object' || !Array.isArray(table.templates) || table.templates.length !== templates.length) {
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
      if (!entry || typeof entry !== 'object') throw coded('SOLVER_SPEC_INVALID', 'utility table');
      const keys = Object.keys(entry).sort().join(',');
      if (kind === FOLD) {
        if (keys !== 'u' || !pair(entry.u)) throw coded('SOLVER_SPEC_INVALID', 'utility of a fold');
        out[6 * node] = entry.u[0];
        out[6 * node + 3] = entry.u[1];
      } else {
        if (keys !== 'lose,tie,win' || !pair(entry.win) || !pair(entry.lose) || !pair(entry.tie)) throw coded('SOLVER_SPEC_INVALID', 'utility of a showdown');
        for (let p = 0; p < 2; p += 1) {
          out[6 * node + 3 * p] = entry.win[p];
          out[6 * node + 3 * p + 1] = entry.lose[p];
          out[6 * node + 3 * p + 2] = entry.tie[p];
        }
      }
    }
    if (row !== rows.length) throw coded('SOLVER_SPEC_INVALID', 'utility table');
    return out;
  });
  return { general: true, bound: UTILITY_LIMIT, tables };
}

/** The kernel's own check of an internal utility (a worker receives it in a message): shape and values. */
export function checkUtility(spot, utility) {
  const { templates } = spot.templateSet;
  if (!utility || typeof utility !== 'object' || typeof utility.general !== 'boolean' || !(utility.bound > 0)
    || !Number.isFinite(utility.bound) || !Array.isArray(utility.tables) || utility.tables.length !== templates.length) {
    throw coded('SOLVER_SPEC_INVALID', 'utility');
  }
  templates.forEach((T, t) => {
    const table = utility.tables[t];
    if (!(table instanceof Float64Array) || table.length !== 6 * T.size) throw coded('SOLVER_SPEC_INVALID', 'utility');
    for (let i = 0; i < table.length; i += 1) {
      if (!Number.isFinite(table[i]) || Math.abs(table[i]) > Math.max(utility.bound, UTILITY_LIMIT)) throw coded('SOLVER_SPEC_INVALID', 'utility');
    }
  });
  return utility;
}
