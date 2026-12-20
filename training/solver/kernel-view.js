// A solved kernel spot read through solution.js (pure: no I/O, no clock, no randomness). solution.js asks a solver for
// average strategies and values synchronously; the kernel's storage is with its workers, which answer asynchronously.
// So an answer is computed in passes: a pass runs the synchronous computation against what has been fetched so far,
// noting what it asked for and did not have (and being given placeholders in its place), and the next pass runs after
// those have been fetched. The answer is the result of a pass that asked for nothing it did not have.
//
// The rules that keep a placeholder out of an answer:
//   - a pass that missed a strategy also computed its reaches from placeholders: the values it missed are dropped, the
//     strategies are fetched, and the computation runs again;
//   - values are fetched only in a pass that had every strategy it read, and a later pass gets them only for the same
//     opponent reach, byte for byte;
//   - what was fetched lives for one answer: a solve that iterates again is read afresh.
import { createSolver } from './cfr.js';

export const VIEW_LIMITS = Object.freeze({ passes: 4 });

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

// The same vector, value for value (-0 is not 0).
const sameBytes = (a, b) => {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (!Object.is(a[i], b[i])) return false;
  return true;
};

/**
 * `lazy` is kernel-tree.js lazyTree of the spot; `kernel` answers strategies(addresses) and valuesBelow(address, pl, opp)
 * (tools/solver-workers.js); `spot` is the kernel spot (its board and hands). `check()`, called between passes, throws
 * when the solve may no longer be read (it iterated, or failed). Returns:
 *   view             what solution.js reads as its solver: size, averageStrategy, valuesAt, compatibleExact
 *   answer(run)      runs `run()` (a synchronous computation over `view`) to an answer
 */
export function createKernelView({ lazy, kernel, spot, check = () => {} }) {
  // The opponents' combinations a hand can meet read the hands only: cfr.js's, with no decision arrays.
  const base = createSolver({ tree: { root: { type: 'showdown', amount: 0 }, decisions: [] }, board: spot.board, hands: spot.hands });
  const size = base.size;
  let pass = null;

  const view = {
    size,
    compatibleExact: (p, opp, out) => base.compatibleExact(p, opp, out),
    averageStrategy(node) {
      if (!pass) throw coded('SOLVER_INTERNAL', 'read outside an answer');
      const found = pass.strategies.get(node);
      if (found) return Float64Array.from(found);
      pass.missedStrategies.add(node);
      const actions = node.actions.length;
      return new Float64Array(actions * size[node.player]).fill(1 / actions);
    },
    valuesAt(child, p, opp) {
      if (!pass) throw coded('SOLVER_INTERNAL', 'read outside an answer');
      const parent = lazy.parentOf(child);
      if (!parent || parent.node.type !== 'decision' || parent.node.player !== p) throw coded('SOLVER_INTERNAL', 'values of a node that is not a child of the player\'s decision');
      const known = pass.values.get(parent.node)?.find((entry) => sameBytes(entry.opp, opp));
      if (known) return Float64Array.from(known.list[parent.index]);
      if (!pass.missedValues.some((entry) => entry.node === parent.node && sameBytes(entry.opp, opp))) {
        pass.missedValues.push({ node: parent.node, p, opp: Float64Array.from(opp) });
      }
      return new Float64Array(size[p]);
    },
  };

  async function answer(run) {
    const strategies = new Map();
    const values = new Map();
    for (let n = 0; n < VIEW_LIMITS.passes; n += 1) {
      if (n > 0) check();
      pass = { strategies, values, missedStrategies: new Set(), missedValues: [] };
      let result;
      let failure = null;
      try { result = run(); } catch (error) { failure = error; } finally { pass.done = true; }
      const { missedStrategies, missedValues } = pass;
      pass = null;
      if (missedStrategies.size > 0) {
        // The reaches of this pass came from placeholders: what it asked for values with is not what the next pass asks.
        const nodes = [...missedStrategies];
        const fetched = await kernel.strategies(nodes.map((node) => lazy.addressOf(node)));
        nodes.forEach((node, k) => strategies.set(node, fetched[k]));
        continue;
      }
      if (missedValues.length > 0) {
        for (const entry of missedValues) {
          const list = await kernel.valuesBelow(lazy.addressOf(entry.node), entry.p, entry.opp);
          if (!values.has(entry.node)) values.set(entry.node, []);
          values.get(entry.node).push({ opp: entry.opp, list });
        }
        continue;
      }
      if (failure) throw failure;
      return result;
    }
    throw coded('SOLVER_INTERNAL', 'the answer did not settle');
  }

  return { view, answer };
}
