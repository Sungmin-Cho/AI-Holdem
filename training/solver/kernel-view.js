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
//   - what was fetched lives for one answer: a solve that iterates again is read afresh, and one that iterates during an
//     answer fails it (the iteration count is read between passes);
//   - one answer keeps the strategies of at most a path's decisions and the node's own, and the values below one decision
//     for one opponent reach (what the lab's query share counts): a pass that asks for more strategies fails the answer
//     before anything is fetched, and so does a pass that had every strategy and asks for the values of another decision,
//     or of the same one with another reach. A reach that is not a Float64Array of the opponent's hands fails it before
//     anything is copied.
// What a read is given is what the answer holds: a fetched vector itself, a strategy placeholder made once for its
// decision in the pass, a zero vector made once for each player in the answer. solution.js only reads what it is given,
// so reading a decision again makes nothing.
import { createSolver } from './cfr.js';
import { plainTyped } from './kernel-base.js';
import { icmKey, spotIcm } from './icm-table.js';
import { SOLUTION_LIMITS } from './solution.js';

export const VIEW_LIMITS = Object.freeze({ passes: 4, strategies: SOLUTION_LIMITS.maxPath + 1, valueDecisions: 1, outsideDecisions: 1 });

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
 * when the solve may no longer be read (it iterated, or failed). `utility` is the ICM model of a tournament spot's
 * description (icm-table.js icmModel), null for a spot in chips: the kernel values the spot by its description, and the
 * view says which game that is (solution.js reads values only of its own). Of a tournament spot, the kernel must have
 * solved that spot (its `description`) and the model must be of that game (its `key`). Returns:
 *   view             what solution.js reads as its solver: size, averageStrategy, valuesAt, compatibleExact
 *   answer(run)      runs `run()` (a synchronous computation over `view`) to an answer
 */
export function createKernelView({ lazy, kernel, spot, check = () => {}, utility = null }) {
  const icm = spotIcm(spot);
  if ((icm !== null) !== (utility !== null)) {
    throw coded('SOLVER_INTERNAL', 'the view of a tournament spot says its ICM model, and only it does');
  }
  if (icm !== null && (kernel?.description !== spot.description || utility.key !== icmKey({ pot: spot.pot, utility: icm }))) {
    throw coded('SOLVER_INTERNAL', 'the view of a tournament spot reads its own solve, with its own model');
  }
  // The opponents' combinations a hand can meet read the hands only: cfr.js's, with no decision arrays.
  const base = createSolver({ tree: { root: { type: 'showdown', amount: 0 }, decisions: [] }, board: spot.board, hands: spot.hands });
  const size = base.size;
  let pass = null;
  // A read the answer may not make ends it, whatever the computation does with the error: nothing more is fetched.
  const fatal = (message) => {
    const error = coded('SOLVER_INTERNAL', message);
    if (pass) pass.fatal ??= error;
    return error;
  };

  const view = {
    size,
    utility,
    compatibleExact: (p, opp, out, below) => base.compatibleExact(p, opp, out, below),
    averageStrategy(node) {
      if (!pass) throw coded('SOLVER_INTERNAL', 'read outside an answer');
      const found = pass.strategies.get(node) ?? pass.missedStrategies.get(node);
      if (found) return found;
      if (pass.strategies.size + pass.missedStrategies.size >= VIEW_LIMITS.strategies) throw fatal('strategies of too many decisions');
      // Only a decision of the tree has a placeholder (its shape is the tree's): anything else ends the answer first.
      try { lazy.addressOf(node); } catch { throw fatal('not a decision of the tree'); }
      const actions = node.actions.length;
      const placeholder = new Float64Array(actions * size[node.player]).fill(1 / actions);
      pass.missedStrategies.set(node, placeholder);
      return placeholder;
    },
    valuesAt(child, p, opp) {
      if (!pass) throw coded('SOLVER_INTERNAL', 'read outside an answer');
      const parent = lazy.parentOf(child);
      if (!parent || parent.node.type !== 'decision' || parent.node.player !== p) throw coded('SOLVER_INTERNAL', 'values of a node that is not a child of the player\'s decision');
      // Placeholders have the true shapes, so a reach of another shape is no placeholder's: it ends the answer.
      if (plainTyped(opp, 'Float64Array')?.length !== size[1 - p]) throw fatal('reach');
      // Noted, not thrown: a pass that missed a strategy drops what it asked of values, whatever it was (its reaches came
      // from placeholders); one that missed none ends the answer on it (below).
      const known = pass.values.get(parent.node);
      if (known) {
        if (sameBytes(known.opp, opp)) return known.list[parent.index];
        pass.wrong ??= 'values asked again with another reach';
        return pass.zero(p);
      }
      const missed = pass.missedValues.find((entry) => entry.node === parent.node);
      if (missed) {
        if (!sameBytes(missed.opp, opp)) pass.wrong ??= 'values asked again with another reach';
      } else if (pass.values.size + pass.missedValues.length >= VIEW_LIMITS.valueDecisions) {
        pass.wrong ??= 'values of too many decisions';
      } else pass.missedValues.push({ node: parent.node, p, opp: Float64Array.from(opp) });
      return pass.zero(p);
    },
    /**
     * The values of the hand `cards` (two card ints, not of the range) at each child of `node`, from the opponent's reach
     * `opp` (kernel-split.js outsideBelow): one vector of a value for each child. One decision and one hand to an answer.
     */
    outsideValues(node, p, cards, opp) {
      if (!pass) throw coded('SOLVER_INTERNAL', 'read outside an answer');
      if (node.type !== 'decision' || node.player !== p) throw coded('SOLVER_INTERNAL', 'a hand that is not of the ranges at a decision of another player');
      if (plainTyped(opp, 'Float64Array')?.length !== size[1 - p]) throw fatal('reach');
      const same = (entry) => entry.cards[0] === cards[0] && entry.cards[1] === cards[1] && sameBytes(entry.opp, opp);
      const known = pass.outsides.get(node);
      if (known) {
        if (same(known)) return known.list;
        pass.wrong ??= 'another hand or reach of the same decision';
        return new Float64Array(node.actions.length);
      }
      const missed = pass.missedOutsides.find((entry) => entry.node === node);
      if (missed) {
        if (!same(missed)) pass.wrong ??= 'another hand or reach of the same decision';
      } else if (pass.outsides.size + pass.missedOutsides.length >= VIEW_LIMITS.outsideDecisions) {
        pass.wrong ??= 'hands outside the ranges at too many decisions';
      } else pass.missedOutsides.push({ node, p, cards: [...cards], opp: Float64Array.from(opp) });
      return new Float64Array(node.actions.length);
    },
  };

  async function answer(run) {
    const strategies = new Map();
    const values = new Map();
    const outsides = new Map();
    const zeros = [null, null];
    const zero = (p) => (zeros[p] ??= new Float64Array(size[p]));
    // Everything an answer is made of comes from the strategy of this iteration.
    const iteration = kernel.iteration;
    const same = () => { if (kernel.iteration !== iteration) throw coded('SOLVER_INTERNAL', 'the solve iterated during an answer'); };
    for (let n = 0; n < VIEW_LIMITS.passes; n += 1) {
      if (n > 0) { check(); same(); }
      pass = { strategies, values, outsides, zero, missedStrategies: new Map(), missedValues: [], missedOutsides: [] };
      let result;
      let failure = null;
      try { result = run(); } catch (error) { failure = error; }
      const { missedStrategies, missedValues, missedOutsides, fatal: ended, wrong } = pass;
      pass = null;
      if (ended) throw ended;
      if (missedStrategies.size > 0) {
        // The reaches of this pass came from placeholders: what it asked for values with is not what the next pass asks.
        const nodes = [...missedStrategies.keys()];
        const fetched = await kernel.strategies(nodes.map((node) => lazy.addressOf(node)));
        nodes.forEach((node, k) => strategies.set(node, fetched[k]));
        continue;
      }
      if (wrong) throw coded('SOLVER_INTERNAL', wrong);
      if (missedValues.length > 0) {
        for (const entry of missedValues) {
          const list = await kernel.valuesBelow(lazy.addressOf(entry.node), entry.p, entry.opp);
          values.set(entry.node, { opp: entry.opp, list });
        }
        if (missedOutsides.length === 0) continue;
      }
      if (missedOutsides.length > 0) {
        for (const entry of missedOutsides) {
          const list = await kernel.outsideBelow(lazy.addressOf(entry.node), entry.p, entry.cards, entry.opp);
          outsides.set(entry.node, { cards: entry.cards, opp: entry.opp, list });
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
