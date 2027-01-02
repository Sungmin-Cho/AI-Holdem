// The solver lab's job: one solve (tree, kernel, solution) and the answers to the lab service's questions about it, as a
// state machine over messages. It knows nothing of the process it runs in (tools/lab-solver-child.js), reads no file
// and opens no socket.
//
// The solver kernel (training/solver/kernel*.js) iterates on worker threads (tools/solver-workers.js), which hold the
// storage. Each time the solve stops, a copy of it is laid under the decisions of a JS tree, where cfr.js's query
// methods read it; before it goes on, the tree lets go of it. So a question is answered from a strategy that stands
// still, or not at all.
//
// A flop solve is too large for a second storage and for a whole JS tree: its tree is made as it is read, and the workers
// answer what a question reads (training/solver/kernel-view.js). So an answer of a flop solve comes later than its
// question, and one whose workers are gone has nothing to answer from.
//
// A solve of three players (spec.kind 'threeway', tools/lab-solver-threeway.js) is read from its workers on every street. It has
// no exploitability: its status says what each player could still gain. Nothing else is asked of it than nodes.
import { randomInt } from 'node:crypto';
import { prepareSpot } from '../training/solver/spot.js';
import { createSolver, pairMass } from '../training/solver/cfr.js';
import { FLOP_HOT, admitFlopAt } from '../training/solver/flop-limits.js';
import { estimateKernelBytes } from '../training/solver/kernel-split.js';
import { bindTree, layLocks, layStorage, lazyTree, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { createKernelView } from '../training/solver/kernel-view.js';
import { icmModel } from '../training/solver/icm-table.js';
import { FILL_SUM, LOCK_LIMITS, checkBlocking, checkStrategy, fillByStrength, lockDigest, packLocks } from '../training/solver/locks.js';
import { CONVERGED_SHARE, createSolution, nodeAt } from '../training/solver/solution.js';
import { computeEquity, equityView } from '../training/solver/views.js';
import { handIndex } from '../training/solver/ranges.js';
import { xorshift32 } from '../shared/poker-eval.js';
import {
  EXPLOIT_FIELDS, EXPLOIT_POLICY_IDS, distinctBlocks, exploitRequestHash, exploitSummary, lockBytes, lockedCellsHash, policyCalls, seedPlan, sizeSummary,
} from '../training/solver/exploit.js';
import { admitThreeway } from '../training/solver/threeway-limits.js';
import { createThreewaySolution } from '../training/solver/threeway-solution.js';
import { prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { conversionBytes, createConversion, locksOf, offsetsOf, readReplay } from './lab-solver-policy.js';
import { startThreewaySolve } from './lab-solver-threeway.js';
import { WORKER_LIMITS, createWorkerSolver } from './solver-workers.js';

const MEASURE_EVERY = 20;
const PROGRESS_MS = 400;
const NODE_CACHE = 32;
const NONE = new Float32Array(0);
/**
 * What a solver child holds besides its solver and the copy that is read: node itself, the watching thread, the JS tree
 * and the tables of the query methods (at most 86 MiB in the presets of the lab). The numbers of the locks a start may
 * carry are in it as well, twice (as they came, and read: LOCK_LIMITS.cells of them, some 2 MiB).
 */
export const CHILD_BYTES = 128 * 1024 ** 2;
/** How many nodes the tree of a flop solve may have made before the next question starts another (they are not let go of one by one). */
export const FLOP_LAZY_NODES = 200_000;
/** How long a flop solve's question may take to be drawn, in ms: past it no strategy more is fetched, and none came up. */
export const FLOP_SAMPLE_MS = 2000;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}
const refused = (reason) => Object.assign(coded('LAB_SPEC_INVALID', reason), { reason });
// The refusals of this job that say why, besides their code (one that says more: `take`).
const REASONS = Object.freeze(['flop-hand', 'lock-unreached', 'threeway-locks', 'threeway-trainer', 'threeway-views']);

/**
 * Whether a turn or river solve fits in `limit` bytes together with everything else its process holds, the copy of the
 * storage that is read once it stops included, on the most workers up to `threads` with which it does: { fits, threads,
 * bytes, limit }, as flop-limits.js admitFlop. (A copy that was let go of is not counted: it is garbage by the time the
 * next one is made.)
 */
export function admitLab(kernelSpot, { threads, limit, locks = null }) {
  for (let count = threads; ; count -= 1) {
    const { total, storage } = estimateKernelBytes(kernelSpot, { threads: count, locks });
    const bytes = total + storage + CHILD_BYTES;
    if (bytes <= limit || count <= 1) return { fits: bytes <= limit, threads: count, bytes, limit };
  }
}
/** The workers of such a solve; SOLVER_TOO_LARGE when it does not fit on one. */
export function workersWithin(kernelSpot, { workers, maxBytes, locks = null }) {
  const { fits, threads } = admitLab(kernelSpot, { threads: workers, limit: maxBytes, locks });
  if (!fits) throw coded('SOLVER_TOO_LARGE', 'the solve needs more memory than the limit');
  return threads;
}

// The fields of a start. One with locks holds these and no other: a field this version does not know could change what
// the locks mean. So does one with a bot's policy to exploit.
const START_FIELDS = Object.freeze(['spec', 'target', 'goal', 'deadlineMs', 'workers', 'active', 'maxBytes']);

/**
 * The bot of a start (design §3.4): { policyId, side, seeds, blocks, replay }, the policy of the catalog to convert for
 * `side` of a turn or river spot in chips, with the seeds and blocks of its street and the replay of the preset the spot
 * was made from (tools/lab-solver-policy.js). Anything else is LAB_SPEC_INVALID.
 */
function readExploit(given, spec) {
  const bad = (what) => coded('LAB_SPEC_INVALID', `exploit: ${what}`);
  if (typeof given !== 'object' || given === null || Object.keys(given).sort().join() !== EXPLOIT_FIELDS.join()) throw bad('a policy, a side, its seeds and blocks, a replay');
  if (spec?.kind !== undefined || spec?.utility !== undefined || (spec?.street !== 'turn' && spec?.street !== 'river')) throw bad('a turn or river spot of two players in chips');
  const { policyId, side, seeds, blocks } = given;
  if (!EXPLOIT_POLICY_IDS.includes(policyId)) throw bad('a policy of the catalog');
  if (side !== 0 && side !== 1) throw bad('the side of the bot');
  const plan = seedPlan(spec.street);
  if (seeds !== plan.seeds || blocks !== plan.blocks) throw bad('the seeds and blocks of the street');
  let replay;
  try { replay = readReplay(given.replay); } catch { throw bad('the replay of a preset'); }
  return { policyId, side, seeds, blocks, replay };
}

/**
 * Whether an exploit solve of a bot on `side` fits in `limit` bytes in each of its phases (design §3.8), on the most
 * threads up to `threads` with which it does: the conversion (`converters` workers, CHILD_BYTES and the locked
 * strategies), the equilibrium (admitLab beside the locked strategies) and the best responses (the copy of the storage
 * and the locked strategies). { fits, threads, converters, lock, bytes: { convert, solve, answer } }.
 */
export function admitExploit(prepared, kernelSpot, { side, plan, threads, limit }) {
  const lock = lockBytes(prepared, side, plan);
  // What the conversion holds besides, in this thread: its workers' copy of the index and their halt flag (4 bytes each),
  // and what each unit's walk told of its raises (an error and its node, 12 bytes a raise, at most one a call of the policy).
  const held = 4 * (prepared.tree.decisions.length + 1) + 12 * policyCalls(prepared, side, plan.seeds);
  const solve = admitLab(kernelSpot, { threads, limit: limit - lock });
  let converters = threads;
  let convert;
  for (;; converters -= 1) {
    convert = CHILD_BYTES + lock + held + conversionBytes(prepared, plan, converters);
    if (convert <= limit || converters <= 1) break;
  }
  return { fits: solve.fits && convert <= limit, threads: solve.threads, converters, lock,
    bytes: { convert, solve: solve.bytes + lock, answer: CHILD_BYTES + lock + kernelSpot.layout.cells * 8 } };
}

/**
 * The locks of a start, [{ path, strategy }], as a Map of the tree's nodes to strategies (training/solver/locks.js):
 * `path` leads to the decision as in a question (action indexes and dealt cards), `strategy` is one row per action, a
 * probability for every hand of its player in the order prepareSpot lists them. Anything else is LAB_SPEC_INVALID: an
 * empty list (a solve without locks has none), a path to no decision or to the same one twice, another field, a row
 * that is no strategy, more than LOCK_LIMITS allows.
 */
function readLocks(given, { tree, hands }) {
  const bad = (what) => coded('LAB_SPEC_INVALID', `locks: ${what}`);
  if (!Array.isArray(given) || given.length < 1 || given.length > LOCK_LIMITS.nodes) throw bad('a list of decisions');
  const out = new Map();
  let cells = 0;
  for (const entry of given) {
    if (typeof entry !== 'object' || entry === null || Object.keys(entry).sort().join() !== 'path,strategy') throw bad('path and strategy');
    const { path, strategy } = entry;
    let node;
    try { node = nodeAt(tree, path); } catch { throw bad('path'); }
    if (node.type !== 'decision' || out.has(node)) throw bad('a path to another decision each');
    const actions = node.actions.length;
    const n = hands[node.player].c1.length;
    cells += actions * n;
    if (cells > LOCK_LIMITS.cells) throw bad('too many probabilities');
    if (!Array.isArray(strategy) || strategy.length !== actions) throw bad('a row for every action');
    const read = new Float64Array(actions * n);
    for (let a = 0; a < actions; a += 1) {
      const row = strategy[a];
      if (!Array.isArray(row) || row.length !== n) throw bad('a probability for every hand');
      for (let i = 0; i < n; i += 1) {
        // A hole or a text would become a number as it is stored.
        if (typeof row[i] !== 'number') throw bad('a probability is a number');
        read[a * n + i] = row[i];
      }
    }
    try { checkStrategy(read, actions, n); } catch { throw bad('the probabilities of a hand sum to 1'); }
    out.set(node, read);
  }
  return out;
}

/**
 * A fill's request (issue 487 PR-C): { path, frequencies, revision } and nothing else, `revision` the one the service saw,
 * `frequencies` a probability for every action of the node that sum to 1 within FILL_SUM (fillByStrength checks them
 * against the node). LAB_SPEC_INVALID otherwise.
 */
function readFill(body) {
  if (Object.keys(body).sort().join() !== 'frequencies,path,revision') throw coded('LAB_SPEC_INVALID', 'fill: a path, frequencies and a revision');
  const { path, frequencies, revision } = body;
  if (!Number.isSafeInteger(revision) || revision < 1) throw coded('LAB_SPEC_INVALID', 'fill: the revision the frequencies were set at');
  if (!Array.isArray(frequencies) || !frequencies.every((x) => typeof x === 'number' && x >= 0 && x <= 1)
    || !(Math.abs(frequencies.reduce((sum, x) => sum + x, 0) - 1) <= FILL_SUM)) throw coded('LAB_SPEC_INVALID', 'fill: frequencies that sum to 1');
  return { path, frequencies, revision };
}

/** What the tree holds of the locks at these paths: how many, and the digest their sender computes too. */
function lockedOf(tree, paths) {
  const held = paths.map((path) => {
    const { lock, actions } = nodeAt(tree, path);
    if (!lock) throw coded('SOLVER_INTERNAL', 'a lock is not on the tree');
    const n = lock.length / actions.length;
    return { path, strategy: actions.map((_, a) => Array.from(lock.subarray(a * n, (a + 1) * n))) };
  });
  return { nodes: held.length, hash: lockDigest(held) };
}

/**
 * Who the locks of a tree leave to choose (its decision nodes, locked or not): how many decisions of each player are
 * locked, the players who still choose somewhere (`asked`), and `hero` when only one does and is locked nowhere: the solve
 * is then one exact best response (bestResponseSolve), else a solve around the locks. The lab service asks the same before
 * it lets go of a solve (admitLocks).
 */
function choosers(nodes) {
  const players = [0, 1].map((p) => nodes.filter((node) => node.player === p && node.lock).length);
  const asked = [0, 1].filter((p) => nodes.some((node) => node.player === p && !node.lock));
  return { players, asked, hero: asked.length === 1 && players[asked[0]] === 0 ? asked[0] : null };
}

/**
 * Whether a solve of a turn or river spot in chips with these locks ([{ path, strategy }], as a start carries them) fits in
 * `limit` bytes on one thread, asked as createLabSolve asks it (the same reading of the locks, the same choice between an
 * exact best response and a solve around them): { fits, bytes, limit }. The lab service asks it before it lets go of the
 * solve in place (issue 487 PR-C); what it refuses then is refused before anything changes. LAB_SPEC_INVALID as a start
 * would be, for locks it would not take or ranges that block each other too much.
 */
export function admitLocks(spec, given, { limit }) {
  const { tree, hands } = prepareSpot(spec);
  const strategies = readLocks(given, { tree, hands });
  try { checkBlocking(hands, pairMass(hands)); } catch (error) { throw coded('LAB_SPEC_INVALID', error.message); }
  const kernelSpot = prepareKernelSpot(spec, { maxBytes: Infinity });
  const nodes = bindTree(kernelSpot, tree);
  const locks = packLocks(nodes, strategies);
  layLocks(kernelSpot, nodes, locks);
  if (choosers(nodes).hero !== null) {
    const { storage, locks: held } = estimateKernelBytes(kernelSpot, { threads: 0, locks });
    const bytes = storage + held + CHILD_BYTES;
    return { fits: bytes <= limit, bytes, limit };
  }
  const { fits, bytes } = admitLab(kernelSpot, { threads: 1, limit, locks });
  return { fits, bytes, limit };
}

/**
 * A solve whose opponent of `hero` is locked everywhere, and who is locked nowhere: one exact best response (cfr.js), in
 * this thread, with no kernel. It is held as a solve that has run its one iteration, so that everything said to it is
 * answered as after any solve's end. SOLVER_TOO_LARGE, before its storage is made, when it does not fit.
 */
function bestResponseSolve({ tree, board, hands, hero, bytes, maxBytes, makeSolver }) {
  if (!(bytes + CHILD_BYTES <= maxBytes)) throw coded('SOLVER_TOO_LARGE', 'the solve needs more memory than the limit');
  const locks = new Map(tree.decisions.filter((node) => node.lock).map((node) => [node, node.lock]));
  const solver = makeSolver({ tree, board, hands, locks });
  const value = solver.bestResponse(hero);
  const kernel = {
    iteration: 1,
    exploitability: async () => solver.exploitability(),
    iterate: async () => { throw coded('SOLVER_INTERNAL', 'a best response does not iterate'); },
    setActive() {},
    close: async () => ({ confirmed: true }),
  };
  return { solver, kernel, target: 1, exploit: { method: 'best-response', hero, value }, settle: async () => {}, unsettle() {} };
}

/**
 * Everything one solve is made of. prepareSpot alone decides which spots are taken, short of memory: a kernel that
 * refuses one of them, or a tree that is not the kernel's, is a defect (SOLVER_INTERNAL), found before anything is
 * solved. Resolves once every worker is ready:
 *   kernel    the solver that iterates and measures (tools/solver-workers.js)
 *   settle    puts a copy of the kernel's storage under the tree; until then, and after unsettle, the tree has none
 *   solution  the answers (solution.js), read from the tree through cfr.js's query methods
 *   reader    the cfr.js solver they are read with, made without the tree's decisions: it reads the arrays under them
 * `workers` is how many worker threads there may be, `active` how many of them compute at once.
 *
 * `locks` (readLocks) are decisions whose player does not choose. The solve then has as well:
 *   locked    { nodes, hash }: how many, and their digest, read back from the tree the answers are read from
 *   exploit   { method: 'best-response', hero, value } when one player is locked everywhere and the other, `hero`, nowhere:
 *             what the best answer to those locks is worth (bb a pair), computed by the time this resolves
 *             (bestResponseSolve; `target` is then 1)
 *   locks     otherwise: { count, players: how many of each player's decisions }
 * `makeSolver` is cfr.js's createSolver, which every solver of this solve is made by; a test gives its own to see when.
 */
export async function createLabSolve(spec, { workers = 1, active = workers, maxBytes = Infinity, createWorker, lazyNodes, locks: given, makeSolver = createSolver } = {}) {
  if (spec?.kind === 'threeway') {
    if (given !== undefined) throw refused('threeway-locks');
    return createThreewayLabSolve(spec, { workers, active, maxBytes, createWorker });
  }
  // A tournament spot is valued with its own model everywhere (training/solver/icm-table.js); its strategies are not locked:
  // the exact best response a lock leads to is a number of chip EV (cfr.js bestResponse).
  if (spec?.utility !== undefined && given !== undefined) throw Object.assign(coded('LAB_SPEC_INVALID', 'icm-locks'), { reason: 'icm-locks' });
  const utility = spec?.utility === undefined ? null : icmModel(spec);
  if (spec?.street === 'flop') {
    // A flop solve has no locks: its tree is not whole until it is read (createFlopSolve).
    if (given !== undefined) throw coded('LAB_SPEC_INVALID', 'locks: a flop solve has none');
    return createFlopSolve(spec, { workers, active, maxBytes, createWorker, lazyNodes, utility });
  }
  const { tree, hands, board, bytes } = prepareSpot(spec);
  // A cfr.js solver makes arrays for every decision it is told of: told of none, it makes none and reads the nodes'.
  const reader = makeSolver({ tree: { ...tree, decisions: [] }, board, hands, ...(utility ? { utility } : {}) });
  const { size, averageStrategy, valuesAt, compatibleExact, pairs, utility: valued = null } = reader;
  const view = { size, averageStrategy, valuesAt, compatibleExact, utility: valued };
  const strategies = given === undefined ? null : readLocks(given, { tree, hands });
  if (strategies) { try { checkBlocking(hands, pairs); } catch (error) { throw coded('LAB_SPEC_INVALID', error.message); } }
  let kernelSpot;
  let nodes;
  try {
    kernelSpot = prepareKernelSpot(spec, { maxBytes: Infinity });
    nodes = bindTree(kernelSpot, tree);
  } catch {
    throw coded('SOLVER_INTERNAL', 'the kernel does not take the spot');
  }
  const unsettle = () => { for (const node of nodes) { node.regret = NONE; node.sum = NONE; } };
  unsettle();
  let locks = null;
  let asked;
  let held = {};
  if (strategies) {
    locks = packLocks(nodes, strategies);
    layLocks(kernelSpot, nodes, locks);
    const paths = given.map(({ path }) => path);
    const { players, hero, asked: choosing } = choosers(nodes);
    asked = choosing;
    if (hero !== null) {
      const { storage, locks: lockBytes } = estimateKernelBytes(kernelSpot, { threads: 0, locks });
      const { solver, ...solve } = bestResponseSolve({ tree, board, hands, hero, bytes: storage + lockBytes, maxBytes, makeSolver });
      return { tree, bytes, size, hands, ...solve, solution: createSolution({ spec, tree, solver, hands, exact: hero, asked }), locked: lockedOf(tree, paths) };
    }
    held = { locks: { count: strategies.size, players }, locked: lockedOf(tree, paths) };
  }
  const threads = workersWithin(kernelSpot, { workers, maxBytes, locks });
  // No timer of the kernel's own (main's solve computed in its own thread, with none): the service fails a run that has
  // not ended by its deadline and grace, and ends this process (tools/lab-service.js watch), so a timer here could only
  // fail a run the service still accepts, such as one whose iteration ends past the deadline.
  // Past the admission (prepareSpot, workersWithin), an array the kernel's threads cannot make as they start (a
  // RangeError, SOLVER_TOO_LARGE there) is not the spot being too large: the solve failed, as main's did (SOLVER_INTERNAL).
  let kernel;
  try {
    kernel = await createWorkerSolver({ kernelSpot, threads, active, roundTripMs: Infinity, ...(createWorker ? { createWorker } : {}), ...(locks ? { locks } : {}) });
  } catch (error) {
    if (error?.code === 'SOLVER_TOO_LARGE') throw coded('SOLVER_INTERNAL', 'an array could not be made as the kernel started');
    throw error;
  }
  return { tree, hands, reader, bytes, size, kernel, ...held, solution: createSolution({ spec, tree, solver: view, hands, asked, utility }), unsettle,
    settle: async () => { layStorage(kernelSpot, nodes, await kernel.copyStorage()); } };
}

/**
 * A flop solve, as createLabSolve's but for its answers:
 *   decisions  how many the whole tree has (there is no tree to count them in)
 *   live       the answers come from the kernel's workers: there is no copy to lay or to let go of
 *   nodes      how many nodes of the tree are held now
 *   solution   `node`, `nodeMore` and `grade`, each of which returns a promise, and `sampling` (a question drawn one
 *              strategy at a time: the steps of solution.js questionSteps, and how a strategy is fetched)
 *   engine     how the hot loops of its shards run (solver-workers.js), or null for a tournament spot
 * The service admitted it (tools/lab-service.js, with admitFlop) and says on how many workers; one that is not admitted
 * here on as many is a defect.
 */
async function createFlopSolve(spec, { workers, active, maxBytes, createWorker, lazyNodes = FLOP_LAZY_NODES, utility }) {
  const kernelSpot = prepareKernelSpot(spec, { maxBytes: Infinity });
  const { fits, bytes, hot, reason } = admitFlopAt(kernelSpot, { threads: workers, limit: maxBytes });
  if (!fits) throw coded('SOLVER_INTERNAL', 'the solve is not the one that was admitted');
  let kernel;
  try {
    kernel = await createWorkerSolver({ kernelSpot, threads: workers, active, roundTripMs: Infinity, hot: hot && FLOP_HOT, ...(createWorker ? { createWorker } : {}) });
  } catch (error) {
    if (error?.code === 'SOLVER_TOO_LARGE') throw coded('SOLVER_INTERNAL', 'an array could not be made as the kernel started');
    throw error;
  }
  // What the kernel says it runs on; one that was not asked to be hot says nothing, and the admission says why.
  const engine = kernel.engine ?? (reason ? { name: 'js', reason } : null);
  // What reads the solve: the tree, the view of the kernel over it, the solution over both. They go together.
  const read = () => {
    const lazy = lazyTree(kernelSpot);
    const { view, answer } = createKernelView({ lazy, kernel, spot: kernelSpot, utility });
    return { lazy, answer, solution: createSolution({ spec, tree: lazy, solver: view, hands: kernelSpot.hands, structure: lazy.structure, utility }), size: view.size };
  };
  let reader = read();
  // Before each of them, the tree is let go of when it grew past its limit.
  const fresh = () => { if (reader.lazy.nodes > lazyNodes) reader = read(); return reader; };
  const answered = (ask) => { const { answer, solution } = fresh(); return answer(() => ask(solution)); };
  return { decisions: kernelSpot.layout.decisionInstances, bytes, size: reader.size, hands: kernelSpot.hands, kernel, engine, live: true, get nodes() { return reader.lazy.nodes; },
    settle: async () => {}, unsettle: () => {},
    solution: {
      node: (path, options) => answered((solution) => solution.node(path, options)),
      nodeMore: (path, options) => answered((solution) => solution.nodeMore(path, options)),
      grade: (path, options) => answered((solution) => solution.grade(path, options)),
      // Not through `answer`: its passes would draw the question again, each from other placeholders. Every strategy the
      // steps ask for is fetched as it is asked for, and only it is held.
      sampling(options) {
        const { lazy, solution } = fresh();
        return { steps: solution.questionSteps(options), strategy: async (node) => (await kernel.strategies([lazy.addressOf(node)]))[0] };
      },
    } };
}

/**
 * A solve of three players, as createFlopSolve's: read from its workers (`live`), on every street. Its `solution` has `node` alone.
 *   threeway   { worth: what the starting pot is worth to each player (in chips the pot), icm: whether that is prize money,
 *              approximate: what the game leaves out (threeway-spot.js) }
 */
async function createThreewayLabSolve(spec, { workers, active, maxBytes, createWorker }) {
  const spot = prepareThreewaySpot(spec);
  const { fits, threads, bytes } = admitThreeway(spot, { threads: workers, limit: maxBytes });
  if (!fits || threads !== workers) throw coded('SOLVER_INTERNAL', 'the solve is not the one that was admitted');
  const model = threewayModel(spot);
  let kernel;
  try {
    // (No timer of the runner's own, as in createLabSolve.)
    kernel = await startThreewaySolve({ spec, threads, maxBytes, active, roundTripMs: Infinity, createWorker });
  } catch (error) {
    if (error?.code === 'SOLVER_TOO_LARGE') throw coded('SOLVER_INTERNAL', 'an array could not be made as the solve started');
    throw error;
  }
  return { decisions: spot.layout.decisionInstances, bytes, size: spot.hands.map((h) => h.c1.length), hands: spot.hands, kernel, live: true,
    threeway: { worth: [0, 1, 2].map((p) => model.potValue(p)), icm: spot.utility !== null, approximate: spot.approximate },
    settle: async () => {}, unsettle: () => {}, solution: createThreewaySolution({ spot, solver: kernel }) };
}

// Ends what `closing` ends (a promise of its end): { confirmed } once it has ended, not confirmed when it fails or takes
// longer than a worker's end may (solver-workers.js).
function ended(closing) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ confirmed: false }), WORKER_LIMITS.terminateMs);
    closing.then(() => { clearTimeout(timer); resolve({ confirmed: true }); }, () => { clearTimeout(timer); resolve({ confirmed: false }); });
  });
}

/**
 * The state machine behind the messages, with the clock and the yield
 * injected so it can be driven without a process.
 *   post(message)            sends an event or a reply to the service
 *   pause()                  resolves once queued messages have been handled
 *   makeSolve(spec, options) makes the solve, as createLabSolve does
 *   convert(options)         makes the conversion of a bot's policy, as lab-solver-policy.js createConversion does
 */
export function createLabJob({ post, now = Date.now, pause = () => new Promise((resolve) => setImmediate(resolve)), makeSolve = createLabSolve,
  convert = createConversion, collect = globalThis.gc, yieldTurn = () => new Promise((resolve) => setImmediate(resolve)) }) {
  let job = null;
  let starting = false;
  // While an iteration, a measurement or the copy is under way, what comes waits: for the pause between two iterations,
  // or until the end of the run has been told. So everything is answered from the same state, and in the same order, as
  // by a loop that does nothing else until it pauses: a request to go on that comes once the solve has decided to stop
  // starts it again, a question that comes during the last measurement is answered from its result.
  let busy = false;
  let held = [];
  // How many threads notices this child has heard, said with each progress event and each answer (beside its status or
  // result, not in them): the service tells another from progress only once every one it sent was heard, so no more than
  // one of those waits unread, and it sends none while more than its places for questions are unheard.
  let notices = 0;
  // A flop solve says so at once, whatever it is at (its iterations are long, and so may be what waits for them): the
  // count is used from the next traversal on.
  const heard = () => { if (job?.live) post({ event: 'heard', notices }); };

  // `revision` names the strategy an answer was computed from: the iteration count, which only moves while running.
  function snapshot() {
    if (job.final) return structuredClone(job.final);
    if (job.threeway) return threewayStatus();
    return { iteration: job.kernel.iteration, revision: job.kernel.iteration, target: job.target, running: job.running, stopped: job.stopped,
      // The gap was measured at `measuredAt`; while the solve runs that can be a few iterations behind. A tournament spot's
      // is the mean of the two players' gains, in prize-equivalent big blinds, and its share the mean of each player's
      // gain over what the starting pot is worth to that player (icm, below).
      exploitabilityBb: job.gap, exploitabilityShare: job.gap === null ? null : job.icm ? job.icm.share : job.gap / job.spec.pot, measuredAt: job.measuredAt < 0 ? null : job.measuredAt,
      converged: job.gap !== null && (job.icm ? job.icm.share : job.gap / job.spec.pot) <= CONVERGED_SHARE, elapsedMs: job.elapsed + (job.running ? now() - job.since : 0),
      decisions: job.decisions, hands: [...job.size],
      // How a flop solve in chips runs: for diagnosis only, the numbers do not depend on it.
      ...(job.engine ? { engine: job.engine.name, ...(job.engine.reason ? { engineReason: job.engine.reason } : {}) } : {}),
      ...(job.potValues ? { icm: { potValues: [...job.potValues], gains: job.icm ? [...job.icm.gains] : null, gainShares: job.icm ? [...job.icm.gainShares] : null } } : {}),
      // What the solve is, and not what it found: a status is told without the checks a content answer passes in the service.
      ...(job.exploit ? { exploit: { method: job.exploit.method, hero: job.exploit.hero } } : {}),
      ...(job.bot ? { exploit: { policyId: job.bot.policyId, side: job.bot.side, seeds: job.bot.seeds, phase: job.bot.phase } } : {}),
      ...(job.locks ? { locks: { count: job.locks.count, players: [...job.locks.players] } } : {}) };
  }
  // A solve of three: what each could gain by the best answer to the two others, in big blinds a deal, over what the starting pot
  // is worth to that player, and the largest of these shares. Whether that is little enough is said of the strategies that are
  // read alone: `null` while it was measured of earlier ones. One that has failed says none of it.
  function threewayStatus() {
    const { iteration } = job.kernel;
    const { worth, icm, approximate } = job.threeway;
    const found = job.gained;
    const measuredAt = job.measuredAt < 0 ? null : job.measuredAt;
    return { players: 3, iteration, revision: iteration, target: job.target, running: job.running, stopped: job.stopped,
      ...(job.stopped === 'failed' || job.lost ? {} : { gains: found && [...found.gains], gainShares: found && [...found.shares], maxGainShare: found && found.most, measuredAt,
        converged: measuredAt === iteration ? found.most <= CONVERGED_SHARE : null }),
      approximate: { ...approximate }, ...(icm ? { icm: { potValues: [...worth] } } : {}),
      elapsedMs: job.elapsed + (job.running ? now() - job.since : 0), decisions: job.decisions, hands: [...job.size] };
  }
  // What a content answer of a solve with locks says besides: which locks, and the value of the best answer to them.
  function lockFacts() {
    if (job.bot) return { locked: { ...job.bot.locked }, exploit: structuredClone(job.bot.summary) };
    if (!job.locked) return {};
    return { locked: { ...job.locked }, ...(job.exploit ? { exploit: { ...job.exploit } } : {}) };
  }

  async function measure() {
    if (job.threeway) {
      const { gains } = await job.kernel.gains();
      const shares = gains.map((gain, p) => gain / job.threeway.worth[p]);
      job.gained = { gains, shares, most: Math.max(...shares) };
      job.measuredAt = job.kernel.iteration;
      return;
    }
    const measured = await job.kernel.exploitability();
    if (job.potValues === null) job.gap = measured;
    else {
      // A tournament spot's kernel says what each player could gain (kernel-split.js exploitabilitySteps).
      const gains = [...measured.gains];
      const gainShares = gains.map((gain, p) => gain / job.potValues[p]);
      job.icm = { gains, gainShares, share: (gainShares[0] + gainShares[1]) / 2 };
      job.gap = (gains[0] + gains[1]) / 2;
    }
    job.measuredAt = job.kernel.iteration;
  }

  // Iterates to the target, or until something stops it; returns what did.
  async function advance() {
    while (job.kernel.iteration < job.target) {
      // Messages are handled between iterations, the first one included: a solve can be stopped before it began.
      release();
      await pause();
      busy = true;
      if (job.halt) return 'stopped';
      // The copy is let go only once the storage is about to move: a run stopped before its first iteration has the same
      // storage, and its copy still answers (as main's loop, which checked for the stop before it iterated, did).
      if (job.laid) { job.unsettle(); job.laid = false; }
      await job.kernel.iterate();
      job.cache.clear();
      const done = job.kernel.iteration;
      if (done % MEASURE_EVERY === 0 || done === job.target) {
        await measure();
        if (job.threeway ? job.gained.most <= job.goal : job.icm ? job.icm.share <= job.goal : job.gap <= job.goal * job.spec.pot) return 'goal';
      }
      // A bot's equilibrium that reached its target has ended, past its deadline too: one held there at the most iterations
      // a solve may have would never end (it could not be told to go on).
      if (job.bot && job.kernel.iteration >= job.target) return 'target';
      if (now() - job.since + job.elapsed >= job.deadlineMs) return 'deadline';
      if (now() - job.posted >= PROGRESS_MS) { job.posted = now(); post({ event: 'progress', status: snapshot(), notices }); }
    }
    return 'target';
  }

  // Called with the job marked as running (begin).
  async function run() {
    let stopped;
    try {
      // A bot's policy is converted before its equilibrium is solved (converting).
      // (A conversion that stands has run no iteration: nothing is measured or laid after it.)
      stopped = job.bot?.phase === 'convert' ? await converting() : await advance();
      if (job.kernel.iteration > 0 && job.measuredAt !== job.kernel.iteration) await measure();
      // Nothing is read at iteration 0 (ready), so a solve that ran nothing has no copy to make: it touches no thread, and
      // one lost after the solve stood ready fails the first iteration, as in main, not this stop.
      if (!job.laid && job.kernel.iteration > 0) { await job.settle(); job.laid = true; }
      if (job.bot && (stopped === 'goal' || stopped === 'target')) await respond();
    } catch { stopped = null; }
    // A flop solve that lost its workers has no answers left, even when nothing was asked of them since (it was stopped
    // before its next iteration): it failed.
    if (job.lost) stopped = null;
    job.elapsed += now() - job.since;
    job.running = false;
    job.halt = false;
    if (stopped === null) fail();
    else {
      job.stopped = stopped;
      // A bot's solve that has ended says which locks it answers from; one that only stands (converting or solving) does not.
      post({ event: 'done', status: snapshot(), ...(job.bot?.phase === 'done' ? { locked: { ...job.bot.locked } } : {}) });
    }
    release();
  }

  /**
   * The conversion of a bot's policy (design §3.8), until it is whole or something stops it: what comes meanwhile is
   * answered at once (it cannot change what the workers do), a stop or the deadline holds the workers after their unit,
   * and progress is told as a solve's. A whole conversion's workers end before the equilibrium is made, which then runs
   * as any solve (advance). Returns what stopped it.
   */
  async function converting() {
    const { bot } = job;
    let outcome = null;
    const running = bot.conversion.run().then((result) => { outcome = result; }, (error) => { outcome = { error }; });
    void running.then(() => bot.wake?.());
    let held = null;
    for (;;) {
      release();
      const left = job.deadlineMs - (now() - job.since + job.elapsed);
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.max(0, Math.min(PROGRESS_MS, left)));
        bot.wake = () => { clearTimeout(timer); resolve(); };
        if (outcome) bot.wake();
      });
      bot.wake = null;
      busy = true;
      if (outcome) break;
      if (held === null && (job.halt || now() - job.since + job.elapsed >= job.deadlineMs)) { held = job.halt ? 'stopped' : 'deadline'; bot.conversion.stop(); }
      if (now() - job.posted >= PROGRESS_MS) { job.posted = now(); post({ event: 'progress', status: snapshot(), notices }); }
    }
    if (outcome.error) throw outcome.error;
    // A hold that came first holds it, even when the last unit ended meanwhile: what was converted is taken over when the
    // solve is told to go on (the conversion's next run is then finished at once).
    if (!outcome.finished || held !== null) return held;
    // Its threads end before what it made is read (the sizes are summed in this thread then, with no worker left beside
    // it), and before the next phase's start, or nothing more is done.
    if (!(await job.kernel.close()).confirmed) throw coded('SOLVER_INTERNAL', 'a worker of the conversion was not seen to end');
    const { cells, offsets, length, sizes } = bot.conversion.result();
    Object.assign(bot, { conversion: null, cells, sizes });
    const made = await makeSolve(job.spec, { workers: bot.workers, active: job.active, maxBytes: bot.maxBytes - bot.lock });
    // The tree it is solved on is the tree it was converted on.
    const n = made.hands[bot.side].c1.length;
    const own = offsetsOf(made.tree, bot.side, n);
    if (own.length !== length || own.offsets.some((at, i) => at !== offsets[i])) {
      // Its threads end as a failed solve's do (fail): the kernel is the job's from here.
      job.kernel = made.kernel;
      throw coded('SOLVER_INTERNAL', 'the conversion is not of the tree that is solved');
    }
    Object.assign(job, { tree: made.tree, hands: made.hands, reader: made.reader, size: made.size, kernel: made.kernel, solution: made.solution, settle: made.settle, unsettle: made.unsettle });
    // A notice heard while it was made counts too: the service does not say the same count again.
    job.kernel.setActive(job.active);
    bot.offsets = offsets;
    bot.phase = 'solve';
    return advance();
  }

  /**
   * From the equilibrium to the best responses (design §3.8), on the one storage there is: the copy laid under the tree.
   * The kernel's threads end first, or nothing is answered. Then, with the bot's decisions locked to the strategy of all
   * seeds and of each block in turn: the equilibrium hero's value against it, every one of them before the first best
   * response writes over the hero's strategy; then each block's best response, and the whole's last, so that the tree
   * keeps the whole's lock and the best answer to it (one action a hand, in the copy's own arrays).
   */
  async function respond() {
    const { bot, tree, reader } = job;
    if (!(await job.kernel.close()).confirmed) throw coded('SOLVER_INTERNAL', 'a worker of the solve was not seen to end');
    const { iteration } = job.kernel;
    // What solved it goes with its threads, what laid its copy too (that would keep the kernel and its own pages): the
    // copy under the tree is what is read from here on, and nothing is laid or let go of again.
    Object.assign(job, { kernel: { iteration, setActive() {}, close: async () => ({ confirmed: true }) }, settle: null, unsettle() {} });
    const hero = 1 - bot.side;
    const n = job.hands[bot.side].c1.length;
    const lay = (c) => { for (const [node, strategy] of locksOf(tree, bot.offsets, bot.cells[c], n)) node.lock = strategy; };
    const eqValue = reader.gameValue(hero);
    const eqVsBot = bot.cells.map((_, c) => { lay(c); return reader.gameValue(hero); });
    const values = [];
    for (const c of [...bot.cells.keys()].slice(1).concat(0)) { lay(c); values[c] = reader.bestResponse(hero, tree.decisions); }
    const gapShare = job.gap / job.spec.pot;
    bot.summary = exploitSummary({ value: values[0], eqValue, eqVsBot: eqVsBot[0], blockValues: values.slice(1), blockEqVsBot: eqVsBot.slice(1),
      eq: { iterations: iteration, gapShare, converged: gapShare <= CONVERGED_SHARE }, distinct: distinctBlocks(bot.cells), sizes: bot.sizes, pot: job.spec.pot });
    bot.locked = { nodes: bot.nodes, hash: lockedCellsHash(bot.cells) };
    job.solution = createSolution({ spec: job.spec, tree, solver: reader, hands: job.hands, exact: hero, asked: [hero] });
    bot.phase = 'done';
  }
  // Whatever it was, the storage may be half updated: the solve is over, and nothing is measured or read any more. What
  // it was made of goes: its threads end, and the tree, the solution and the copy are let go of. What is left answers what
  // was asked before the service heard of it (the state at the failure, or LAB_FAILED).
  function fail() {
    if (job.failed) return;
    job.unsettle();
    job.laid = false;
    job.failed = 'SOLVER_INTERNAL';
    job.stopped = 'failed';
    job.final = snapshot();
    post({ event: 'failed', code: job.failed, status: snapshot() });
    const closing = job.kernel.close().catch(() => {});
    for (const key of ['kernel', 'tree', 'solution', 'size', 'settle', 'unsettle', 'cache', 'reader', 'hands']) job[key] = null;
    if (job.bot) Object.assign(job.bot, { conversion: null, cells: null });
    // Garbage is not looked for by itself in a process that does nothing more, so it is asked for: once the threads are
    // gone and this turn is over (asked for here, the closing kernel and the stack of the run would still hold the solve).
    void closing.then(() => new Promise((resolve) => { setImmediate(resolve); })).then(() => { try { collect?.(); } catch { /* it goes when it goes */ } });
  }
  function begin() {
    job.running = true;
    job.stopped = null;
    job.since = now();
    job.posted = 0;
  }

  /**
   * An exploit solve as it starts: the conversion of the bot's policy, its workers made (lab-solver-policy.js), once the
   * solve is known to fit in every phase (admitExploit). Until the equilibrium is made, the conversion is what the job
   * holds as its kernel: what a threads notice and a close reach.
   */
  function makeExploit(spec, asked, { workers, active, maxBytes }) {
    const prepared = prepareSpot(spec);
    let kernelSpot;
    try { kernelSpot = prepareKernelSpot(spec, { maxBytes: Infinity }); } catch { throw coded('SOLVER_INTERNAL', 'the kernel does not take the spot'); }
    const plan = { seeds: asked.seeds, blocks: asked.blocks };
    const admitted = admitExploit(prepared, kernelSpot, { side: asked.side, plan, threads: workers, limit: maxBytes });
    if (!admitted.fits) throw coded('SOLVER_TOO_LARGE', 'the solve needs more memory than the limit');
    // (Told more at once than it has workers, a conversion takes them all.)
    const conversion = convert({ spec, replay: asked.replay, policyId: asked.policyId, side: asked.side, workers: admitted.converters, active });
    const nodes = prepared.tree.decisions.filter((node) => node.player === asked.side).length;
    return { bytes: prepared.bytes, decisions: prepared.tree.decisions.length, size: prepared.hands.map((hand) => hand.c1.length), active,
      kernel: { iteration: 0, setActive: (count) => conversion.setActive(count), close: () => ended(conversion.close()) }, settle: async () => {}, unsettle() {},
      bot: { ...asked, phase: 'convert', conversion, nodes, request: exploitRequestHash(asked), workers: admitted.threads, maxBytes, lock: admitted.lock } };
  }

  // Answers once the solve stands ready; it begins after the answer, so no event of it comes first.
  function start(body, answer, refuse) {
    if (job || starting) throw coded('LAB_BUSY', 'this job already holds a solve');
    const { spec, target, goal, deadlineMs, workers, active, maxBytes, locks } = body;
    // A start of a kind this job does not know is refused, not solved as a plain spot: the service it came from expects
    // another answer (main's job read only the fields it knew, so the service checks what the answer says it solved).
    if (Object.keys(body).some((field) => field !== 'locks' && field !== 'exploit' && !START_FIELDS.includes(field))) {
      throw coded('LAB_SPEC_INVALID', 'a start of an unknown kind');
    }
    const locking = Object.hasOwn(body, 'locks');
    if (locking && (locks === undefined || Object.keys(body).some((field) => field !== 'locks' && !START_FIELDS.includes(field)))) {
      throw coded('LAB_SPEC_INVALID', 'a start with locks');
    }
    // (One with a bot and anything else is refused above: a field this job does not know, or locks beside it.)
    const asked = Object.hasOwn(body, 'exploit') ? readExploit(body.exploit, spec) : null;
    // What the starting pot is worth to each player of a tournament spot: the units of its gap (snapshot). Known before
    // anything is made, so nothing is made for a spot this cannot be said of.
    // (Of three players: threeway.worth, which their solve says.)
    const model = spec?.utility === undefined || spec.kind === 'threeway' ? null : icmModel(spec);
    const potValues = model === null ? null : [model.potValue(0, [0, 0]), model.potValue(1, [0, 0])];
    starting = true;
    (asked ? Promise.resolve().then(() => makeExploit(spec, asked, { workers, active, maxBytes })) : makeSolve(spec, { workers, active, maxBytes, ...(locking ? { locks } : {}) })).then((made) => {
      job = { ...made, decisions: made.decisions ?? made.tree.decisions.length, spec, target: made.target ?? target, goal, deadlineMs, gap: null, potValues, icm: null, gained: null, measuredAt: -1,
        running: false, lost: false, halt: false, stopped: null, failed: null, elapsed: 0, since: 0, posted: 0, cache: new Map(), laid: false };
      // A kernel that breaks while the solve runs fails what it was asked for (run). One that breaks while the solve stands
      // still (a thread of it lost) changes nothing that is seen, as main's solve, which stood still in its one thread,
      // never failed by itself: the kernel has ended its threads and let go of their storage, the copy laid under the tree
      // still answers, and the next request to go on fails at its first iteration, as main's did when an iteration threw.
      // (A flop solve has no copy. It fails then and there, or as its run ends.)
      if (made.live) void made.kernel.broken.then(() => { if (job.failed) return; job.lost = true; if (!job.running) fail(); });
      begin();
      answer({ bytes: made.bytes, ...(job.locked ? { locked: { ...job.locked } } : {}), ...(job.bot ? { locked: { nodes: job.bot.nodes, hash: job.bot.request } } : {}), status: snapshot() });
      void run();
    }).catch((error) => { starting = false; refuse(error); });
  }

  // Raises the target of a finished solve and goes on from where it stopped.
  function more({ target, deadlineMs }) {
    need();
    if (job.failed) throw coded('LAB_FAILED', 'the solve failed');
    // An exact best response has nothing to go on with, nor has a bot's solve that has ended: a caller sees that from a
    // status that does not run.
    if (job.exploit || job.bot?.phase === 'done') return { status: snapshot() };
    if (job.running) {
      job.target = Math.max(job.target, target);
      // A flop solve's request to go on that came after a stop takes its place: the service sends one only once it was asked
      // to go on later than to stop. (A turn's or river's stops, as in main.)
      if (job.live) job.halt = false;
      return { status: snapshot() };
    }
    if (target > job.kernel.iteration) {
      job.target = target;
      job.deadlineMs = job.elapsed + deadlineMs;
      begin();
      void run();
    }
    return { status: snapshot() };
  }

  function need() {
    if (!job) throw coded('LAB_NOT_FOUND', 'no solve');
  }
  // A node of a bot's decision says how its raises were moved onto the tree's sizes (sizeSummaries).
  function sized(path, node) {
    const at = job.bot ? nodeAt(job.tree, path) : null;
    if (at?.type !== 'decision' || at.player !== job.bot.side) return node;
    const own = job.bot.sizes.nodes.find((entry) => entry.node === at.id);
    const { mapped, unmapped, p50, p90, max } = own ?? sizeSummary([], 0);
    return { ...node, sizes: { mapped, unmapped, p50, p90, max } };
  }
  // Content is read from a strategy that is standing still, and from the revision the caller saw.
  function ready(revision) {
    need();
    if (job.failed || job.lost) throw coded('LAB_FAILED', 'the solve failed');
    if (job.running || job.kernel.iteration < 1) throw coded('LAB_NOT_READY', 'the solve is still running');
    // A bot's solve has answers once its best responses are made, and none while it converts or solves.
    if (job.bot && job.bot.phase !== 'done') throw coded('LAB_NOT_READY', 'the bot\'s solve has not ended');
    if (revision !== undefined && revision !== null && revision !== job.kernel.iteration) throw coded('LAB_STALE', 'the solve has moved on');
  }
  function keep(key, value) {
    if (job.cache.size >= NODE_CACHE) job.cache.delete(job.cache.keys().next().value);
    job.cache.set(key, value);
    return value;
  }
  function cached(key, make) {
    if (job.cache.has(key)) return job.cache.get(key);
    return keep(key, make());
  }
  // A flop solve values a hand outside its ranges by a walk of the tree below the node (#542), for a service that says it
  // takes that (`outsideValues`): one such read at a time, its gate asked again before it is sent. An older service's is
  // refused as before: flop-hand. (A solve of three values none, and says it is outside.)
  function inRange(side, hand, outsideValues) {
    if (!job.live || job.threeway || outsideValues === true || hand === null || hand === undefined) return;
    if ((side !== 0 && side !== 1) || handIndex(job.hands[side], hand) < 0) throw Object.assign(coded('LAB_SPEC_INVALID', 'flop-hand'), { reason: 'flop-hand' });
  }
  // What is made of a solve of two players alone.
  function ofTwo(reason) {
    need();
    if (job.threeway) throw refused(reason);
  }
  // Whether the solve still stands: checked as a long read goes on and before what it read is told.
  function standing() {
    if (job.lost || job.failed) throw coded('LAB_FAILED', 'the solve failed');
  }
  // What a flop solve's workers answer, told only of a solve that still stands.
  async function fromWorkers(ask) {
    let made;
    try { made = await ask(); } catch (error) {
      standing();
      throw error;
    }
    standing();
    return made;
  }
  // A node of a flop solve: kept once it is whole.
  async function liveNode(key, path, options) {
    const node = await fromWorkers(() => job.solution.node(path, options));
    return { node: keep(key, node), status: snapshot() };
  }
  async function liveGrade(key, path, options) {
    const grade = await fromWorkers(() => job.solution.grade(path, options));
    return { grade: keep(key, grade), status: snapshot() };
  }
  // A node with what the lab's views read besides (training/solver/views.js): never kept, and nothing kept is read. Its
  // equity is computed once the node's answer stands, in slices between which the event loop turns and the solve is
  // looked at; nothing of it is told unless it all was.
  async function views(path, { side, hand, detail, extra, equity }) {
    const options = { side, hand, detail, extra, equity };
    const made = job.live ? await fromWorkers(() => job.solution.nodeMore(path, options)) : job.solution.nodeMore(path, options);
    let worth = null;
    if (equity && made.equity !== null) {
      const { listed, own, ...input } = made.equity;
      // (The hands asked about one by one are valued whatever their own reach: views.js equitySteps `asked`.)
      const asked = [...listed, ...(own >= 0 ? [own] : [])];
      const computed = await computeEquity({ hands: job.hands, ...input, asked }, { now, pause: yieldTurn, check: standing });
      const shown = equityView(computed, { indexes: new Set([...listed, ...(own >= 0 ? [own] : [])]) });
      worth = { classes: shown.classes, ...(detail === null ? {} : { detail: listed.map((i) => shown.combos.get(i)) }),
        ...(hand === null ? {} : { hand: own >= 0 ? shown.combos.get(own) : null }) };
    }
    standing();
    // (The node is the one a read without the views gives: a bot's decision says how its raises were moved, `sized`.)
    return { node: sized(path, made.node), ...(extra ? { extra: made.extra } : {}), ...(equity ? { equity: worth } : {}), ...lockFacts(), status: snapshot() };
  }
  // A flop solve's question: drawn as solution.js sampleQuestion draws it, from the strategies fetched one at a time.
  async function liveDeal(side, uniform) {
    const { steps, strategy } = job.solution.sampling({ side, uniform });
    const until = now() + FLOP_SAMPLE_MS;
    let step = steps.next();
    while (!step.done) {
      if (now() > until) { step = { done: true, value: null }; break; }
      const average = await fromWorkers(() => strategy(step.value));
      step = steps.next(average);
    }
    // (A draw done by a strategy that came back past the time is past it too: the time is the question's, not the reads'.)
    if (step.value && now() > until) step = { done: true, value: null };
    standing();
    if (!step.value) throw coded('LAB_NO_QUESTION', 'no decision came up for that side');
    return { question: step.value, status: snapshot() };
  }

  const handlers = {
    more,
    stop() { need(); if (job.running) { job.halt = true; job.bot?.wake?.(); } return { status: snapshot() }; },
    status() { need(); return { status: snapshot() }; },
    node({ path, side = null, hand = null, detail = null, revision = null, extra = false, equity = false, outsideValues = false }) {
      if (extra || equity) ofTwo('threeway-views');
      ready(revision);
      inRange(side, hand, outsideValues);
      if (extra || equity) return views(path, { side, hand, detail, extra, equity });
      const key = JSON.stringify(['node', path, side, hand, detail]);
      if (job.live && !job.cache.has(key)) return liveNode(key, path, { side, hand, detail });
      return { node: cached(key, () => sized(path, job.solution.node(path, { side, hand, detail }))), ...lockFacts(), status: snapshot() };
    },
    grade({ path, side, hand, action, revision = null, outsideValues = false }) {
      ofTwo('threeway-trainer');
      ready(revision);
      inRange(side, hand, outsideValues);
      if ((job.locked || job.bot) && nodeAt(job.tree, path).lock) throw coded('LAB_SPEC_INVALID', 'a strategy that was set is not graded');
      const converged = (job.icm ? job.icm.share : job.gap / job.spec.pot) <= CONVERGED_SHARE;
      const key = JSON.stringify(['grade', path, side, hand, action]);
      if (job.live && !job.cache.has(key)) return liveGrade(key, path, { side, hand, action, converged });
      return { grade: cached(key, () => job.solution.grade(path, { side, hand, action, converged })), ...lockFacts(), status: snapshot() };
    },
    deal({ side = null, seed = null, revision = null }) {
      ofTwo('threeway-trainer');
      ready(revision);
      // Of a bot's solve the hero is asked (solution.js `asked`), never the bot.
      if (job.bot && side === job.bot.side) throw coded('LAB_SPEC_INVALID', 'a question is of the hero, not of the bot');
      let uniform;
      if (seed === null) uniform = () => randomInt(0x100000000) / 0x100000000;
      else { const next = xorshift32(seed); uniform = () => next() / 0x100000000; }
      if (job.live) return liveDeal(side, uniform);
      const question = job.solution.sampleQuestion({ side, uniform });
      // The sampler gave up (its tries are bounded): not a state of the solve, and asking again may well succeed.
      if (!question) throw coded('LAB_NO_QUESTION', 'no decision came up for that side');
      return { question, ...lockFacts(), status: snapshot() };
    },
    // Frequencies set by hand at a decision of a turn or river solve without a bot, as a strategy per hand (issue 487 PR-C):
    // made from the solve as it stands at the revision the service saw (its reaches, the node's equity in the views' own
    // code and limit), told to the service alone, which sends it back in the locks of the next start. Nothing is kept.
    fill(body) {
      const { path, frequencies, revision } = readFill(body);
      ready(revision);
      if (job.live || job.bot) throw coded('LAB_SPEC_INVALID', 'a fill is of a turn or river solve without a bot');
      const input = job.solution.fillInput(path);
      if (!(input.total > 0)) throw Object.assign(coded('LAB_SPEC_INVALID', 'lock-unreached'), { reason: 'lock-unreached' });
      return (async () => {
        const { combos } = await computeEquity({ hands: job.hands, ...input.equity }, { now, pause: yieldTurn, check: standing });
        standing();
        const strategy = fillByStrength({ actions: input.actions, frequencies, strength: combos, weight: input.weight });
        return { strategy, ...lockFacts(), status: snapshot() };
      })();
    },
  };

  function take(message) {
    const { id, type, ...body } = message ?? {};
    const answer = (result) => post({ id, ok: true, result, notices });
    // An equity that would take too long says how long, and its limit; a hand a flop solve does not value says that it is
    // one, a fill at a decision no hand reaches that it is that, and what is not made of three players which that is (the only
    // refusals that say more than their code).
    const refuse = (error) => post({ id, ok: false, code: typeof error.code === 'string' ? error.code : 'LAB_FAILED',
      ...(error?.reason === 'equity-cost' ? { reason: error.reason, needed: error.needed, limit: error.limit } : REASONS.includes(error?.reason) ? { reason: error.reason } : {}), notices });
    try {
      if (type === 'start') { start(body, answer, refuse); return; }
      if (!Object.hasOwn(handlers, type)) throw coded('LAB_SPEC_INVALID', 'unknown request');
      const result = handlers[type](body);
      if (typeof result?.then !== 'function') { answer(result); return; }
      // An answer the workers are asked for: what comes meanwhile waits, as during an iteration.
      busy = true;
      result.then(answer).catch(refuse).then(release);
    } catch (error) { refuse(error); }
  }
  function release() {
    busy = false;
    const waiting = held;
    held = [];
    while (waiting.length > 0) {
      take(waiting.shift());
      // It is being answered: the rest keeps its place, before anything that came since.
      if (busy) { held = [...waiting, ...held]; return; }
    }
  }

  return {
    handle(message) {
      // How many workers compute at once, from the next traversal on. Not a request: it does not wait and has no answer.
      if (message?.type === 'threads') { notices += 1; if (job && !job.failed && !job.lost) { job.active = message.active; job.kernel.setActive(message.active); } heard(); }
      else if (busy) held.push(message);
      else take(message);
    },
  };
}
