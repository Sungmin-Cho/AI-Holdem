// Locked strategies (pure): decisions whose player does not choose. A lock is the strategy of one decision instance (a
// node of the tree, its cards dealt), [a * n + i] for action a and hand i of its player, given with the spot and never
// changed by a solve. A solve goes on around it: the locked player's value there is what the strategy earns, the other
// player's reach is split by it, and nothing is learned or stored at the node (cfr.js walk, kernel.js).
//
// A solve without locks is told nothing: there is no empty list of them.
import { createHash } from 'node:crypto';

/**
 *   nodes, cells  how many decisions, and how many probabilities in all, one message may lock (tools/lab-solver-job.js);
 *                 locks made inside the solver's own process are bounded by its memory only
 *   blocking      a traversal counts the hands that share no card by subtracting per card, so ranges that block each
 *                 other almost everywhere leave the rounding of a large sum where a small one is meant. A solve with
 *                 locks is refused when the product of the two ranges' weights is more than this many times the weight
 *                 of the pairs that can be dealt (at most 1.29 in the presets of the lab). Up to it a best response is
 *                 exact to 5e-11 x (pot / 2 + stack)
 *   pairs         and when that weight itself is less than this
 *   rowSum        how far from 1 the probabilities of a hand may sum: the rounding of a double-precision sum. They are
 *                 used as they are, so what is missing is missing from the value
 */
export const LOCK_LIMITS = Object.freeze({ nodes: 64, cells: 65_536, blocking: 100, pairs: 1e-9, rowSum: 1e-12 });

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/** SOLVER_SPEC_INVALID for ranges that block each other too much (LOCK_LIMITS); `pairs` is their pair mass (cfr.js pairMass). */
export function checkBlocking(hands, pairs) {
  const [first, second] = [0, 1].map((p) => hands[p].weight.reduce((sum, weight) => sum + weight, 0));
  // The quotient itself: 100 times the pair mass can round below a product whose quotient is the limit.
  if (!(pairs >= LOCK_LIMITS.pairs) || !((first * second) / pairs <= LOCK_LIMITS.blocking)) {
    throw coded('SOLVER_SPEC_INVALID', 'the ranges block each other too much for a locked strategy');
  }
}

/** SOLVER_SPEC_INVALID unless `strategy` is a Float64Array of `actions` x `n` probabilities that sum to 1 for every hand. */
export function checkStrategy(strategy, actions, n) {
  const bad = () => coded('SOLVER_SPEC_INVALID', 'a locked strategy is not probabilities that sum to 1 for every hand');
  if (!(strategy instanceof Float64Array) || strategy.length !== actions * n) throw bad();
  for (let i = 0; i < n; i += 1) {
    let total = 0;
    for (let a = 0; a < actions; a += 1) {
      const x = strategy[a * n + i];
      if (!(x >= 0 && x <= 1)) throw bad();
      total += x;
    }
    if (!(Math.abs(total - 1) <= LOCK_LIMITS.rowSum)) throw bad();
  }
}

/**
 * Divides the probabilities of hand i ([a * n + i] for a < actions) by their sum, so that they sum to 1 within the
 * rounding checkStrategy takes. A maker of locks (a policy's conversion, frequencies set by hand) sends what this gives;
 * a solve never divides what it is sent. SOLVER_SPEC_INVALID unless they are finite, 0 or more, and sum above 0.
 */
export function normalizeRow(strategy, actions, n, i) {
  let total = 0;
  for (let a = 0; a < actions; a += 1) {
    const x = strategy[a * n + i];
    if (!(x >= 0 && x < Infinity)) throw coded('SOLVER_SPEC_INVALID', 'a row of probabilities has a number that is none');
    total += x;
  }
  if (!(total > 0)) throw coded('SOLVER_SPEC_INVALID', 'a row of probabilities sums to nothing');
  for (let a = 0; a < actions; a += 1) strategy[a * n + i] /= total;
}

/**
 * The locks of a kernel solve, from a Map of decision nodes to strategies: `nodes` are the tree's decisions by kernel
 * ordinal (kernel-tree.js bindTree). Returns { index, cells } on shared memory, so that every worker of a solve reads one
 * copy: index[k] is where the strategy of decision k starts in `cells`, or -1; the strategies follow each other in the
 * order of the ordinals. createPart (kernel.js) checks them against the spot.
 */
export function packLocks(nodes, strategies) {
  const length = [...strategies.values()].reduce((sum, strategy) => sum + strategy.length, 0);
  const index = new Int32Array(new SharedArrayBuffer(4 * nodes.length)).fill(-1);
  const cells = new Float64Array(new SharedArrayBuffer(8 * length));
  let at = 0;
  let taken = 0;
  nodes.forEach((node, k) => {
    const strategy = strategies.get(node);
    if (!strategy) return;
    index[k] = at;
    cells.set(strategy, at);
    at += strategy.length;
    taken += 1;
  });
  if (taken !== strategies.size) throw coded('SOLVER_SPEC_INVALID', 'a lock is not on a decision of the tree');
  return { index, cells };
}

/**
 * What a sender and a solver compare to know that they mean the same locks: SHA-256 of [[path, strategy], ...] as JSON,
 * `strategy` one row of probabilities per action, in the order the locks were sent.
 */
export function lockDigest(locks) {
  return createHash('sha256').update(JSON.stringify(locks.map(({ path, strategy }) => [path, strategy]))).digest('hex');
}
