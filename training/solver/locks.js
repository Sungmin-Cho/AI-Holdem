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

// The order in which a fill gives the hands to the actions (fillByStrength): bets and raises, then the call or the check,
// then the fold.
const FILL_ORDER = Object.freeze({ allin: 0, bet: 0, raise: 0, call: 1, check: 1, fold: 2 });
/** How far from 1 the frequencies a fill is asked for may sum (what a page sends, a percentage divided by 100). */
export const FILL_SUM = 1e-9;

/**
 * Frequencies set by hand at one decision, as a strategy per hand (issue 487 PR-C): the hands, strongest first (`strength`,
 * a hand's equity at the node; one that has none, NaN, is the weakest; ties in the order of the range), are laid end to end,
 * each as long as its `weight` (its reach times the opponent reach it meets, the weight of the node's overall frequency),
 * and the actions take them in bands as wide as their frequencies: bets and raises first (the larger size first), then the
 * call or the check, then the fold. A hand across a band's edge is mixed by how much of it lies on each side; a hand of no
 * weight takes the action of the band its place lies in (the last band that has a width when its place is the end). So the
 * overall frequency of each action, weighed as the node weighs it, is the one asked for. Returns one row per action, a
 * probability for every hand, as a start's locks take them (tools/lab-solver-job.js readLocks). SOLVER_SPEC_INVALID for
 * frequencies that are not probabilities of these actions, a strength or weight per hand that is missing, or no weight.
 */
export function fillByStrength({ actions, frequencies, strength, weight }) {
  const bad = (what) => coded('SOLVER_SPEC_INVALID', `a fill: ${what}`);
  const m = actions.length;
  const n = weight.length;
  if (!Array.isArray(frequencies) || frequencies.length !== m) throw bad('a frequency for every action');
  let sum = 0;
  for (const x of frequencies) {
    if (typeof x !== 'number' || !(x >= 0 && x <= 1)) throw bad('frequencies are probabilities');
    sum += x;
  }
  if (!(Math.abs(sum - 1) <= FILL_SUM)) throw bad('frequencies sum to 1');
  if (!actions.every(({ kind }) => Object.hasOwn(FILL_ORDER, kind))) throw bad('actions of the tree');
  if (strength.length !== n) throw bad('a strength for every hand');
  let total = 0;
  for (let i = 0; i < n; i += 1) {
    if (!(weight[i] >= 0 && weight[i] < Infinity)) throw bad('weights are numbers');
    total += weight[i];
  }
  if (!(total > 0)) throw bad('no hand reaches the decision');
  const bands = actions.map((_, a) => a).sort((x, y) => FILL_ORDER[actions[x].kind] - FILL_ORDER[actions[y].kind]
    || (FILL_ORDER[actions[x].kind] === 0 ? actions[y].to - actions[x].to : 0) || x - y);
  // Where each band starts and ends, as shares of the frequencies summed in the bands' own order: the last band that has a
  // frequency ends where the hands do (its end is `total` exactly), and one of no frequency has no width, wherever it stands.
  // (Summed in the order of the actions, the sum may differ in its last bit, and a band of no frequency at the end would
  // take a sliver of the hands, and every hand of no weight placed there.)
  let inOrder = 0;
  for (const a of bands) inOrder += frequencies[a];
  const edges = [];
  let reached = 0;
  for (const a of bands) {
    const start = (reached / inOrder) * total;
    reached += frequencies[a];
    edges.push({ a, start, end: (reached / inOrder) * total });
  }
  const wide = edges.filter(({ start, end }) => end > start);
  const at = (c) => (wide.find(({ start, end }) => start <= c && c < end) ?? wide[wide.length - 1]).a;
  const key = (i) => (Number.isNaN(strength[i]) ? -Infinity : strength[i]);
  const order = Array.from({ length: n }, (_, i) => i).sort((x, y) => key(y) - key(x) || x - y);
  const out = new Float64Array(m * n);
  let c = 0;
  for (const i of order) {
    const w = weight[i];
    let given = 0;
    if (w > 0) {
      for (const { a, start, end } of wide) {
        const share = (Math.min(end, c + w) - Math.max(start, c)) / w;
        if (share > 0) { out[a * n + i] = share; given += share; }
      }
    }
    // (A weight so small beside where it lies that it rounds away is a hand of no weight.)
    if (!(given > 0)) out[at(c) * n + i] = 1;
    else normalizeRow(out, m, n, i);
    c += w;
  }
  return Array.from({ length: m }, (_, a) => Array.from(out.subarray(a * n, (a + 1) * n)));
}
