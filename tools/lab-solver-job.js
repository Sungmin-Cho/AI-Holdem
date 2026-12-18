// The solver lab's job: one solve (tree, kernel, solution) and the answers to the lab service's questions about it, as a
// state machine over messages. It knows nothing of the process it runs in (tools/lab-solver-child.js), reads no file
// and opens no socket.
//
// The solver kernel (training/solver/kernel*.js) iterates on worker threads (tools/solver-workers.js), which hold the
// storage. Each time the solve stops, a copy of it is laid under the decisions of a JS tree, where cfr.js's query
// methods read it; before it goes on, the tree lets go of it. So a question is answered from a strategy that stands
// still, or not at all.
import { randomInt } from 'node:crypto';
import { prepareSpot } from '../training/solver/spot.js';
import { createSolver } from '../training/solver/cfr.js';
import { estimateKernelBytes } from '../training/solver/kernel-split.js';
import { bindTree, layStorage, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { CONVERGED_SHARE, createSolution } from '../training/solver/solution.js';
import { xorshift32 } from '../shared/poker-eval.js';
import { createWorkerSolver } from './solver-workers.js';

const MEASURE_EVERY = 20;
const PROGRESS_MS = 400;
const NODE_CACHE = 32;
const NONE = new Float32Array(0);
/**
 * What a solver child holds besides its solver and the copy that is read: node itself, the watching thread, the JS tree
 * and the tables of the query methods (at most 86 MiB in the presets of the lab).
 */
export const CHILD_BYTES = 128 * 1024 ** 2;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * The most workers, up to `workers`, whose solve fits in `maxBytes` together with everything else its process holds, the
 * copy of the storage that is read once it stops included. SOLVER_TOO_LARGE when one alone does not. (A copy that was
 * let go of is not counted: it is garbage by the time the next one is made.)
 */
export function workersWithin(kernelSpot, { workers, maxBytes }) {
  for (let threads = workers; threads >= 1; threads -= 1) {
    const { total, storage } = estimateKernelBytes(kernelSpot, { threads });
    if (total + storage + CHILD_BYTES <= maxBytes) return threads;
  }
  throw coded('SOLVER_TOO_LARGE', 'the solve needs more memory than the limit');
}

/**
 * Everything one solve is made of. prepareSpot alone decides which spots are taken, short of memory: a kernel that
 * refuses one of them, or a tree that is not the kernel's, is a defect (SOLVER_INTERNAL), found before anything is
 * solved. Resolves once every worker is ready:
 *   kernel    the solver that iterates and measures (tools/solver-workers.js)
 *   settle    puts a copy of the kernel's storage under the tree; until then, and after unsettle, the tree has none
 *   solution  the answers (solution.js), read from the tree through cfr.js's query methods
 * `workers` is how many worker threads there may be, `active` how many of them compute at once.
 */
export async function createLabSolve(spec, { workers = 1, active = workers, maxBytes = Infinity, createWorker } = {}) {
  const { tree, hands, board, bytes } = prepareSpot(spec);
  // A cfr.js solver makes arrays for every decision it is told of: told of none, it makes none and reads the nodes'.
  const { size, averageStrategy, valuesAt, compatibleExact } = createSolver({ tree: { ...tree, decisions: [] }, board, hands });
  const view = { size, averageStrategy, valuesAt, compatibleExact };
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
  const threads = workersWithin(kernelSpot, { workers, maxBytes });
  // No timer of the kernel's own (main's solve computed in its own thread, with none): the service fails a run that has
  // not ended by its deadline and grace, and ends this process (tools/lab-service.js watch), so a timer here could only
  // fail a run the service still accepts, such as one whose iteration ends past the deadline.
  // Past the admission (prepareSpot, workersWithin), an array the kernel's threads cannot make as they start (a
  // RangeError, SOLVER_TOO_LARGE there) is not the spot being too large: the solve failed, as main's did (SOLVER_INTERNAL).
  let kernel;
  try {
    kernel = await createWorkerSolver({ kernelSpot, threads, active, roundTripMs: Infinity, ...(createWorker ? { createWorker } : {}) });
  } catch (error) {
    if (error?.code === 'SOLVER_TOO_LARGE') throw coded('SOLVER_INTERNAL', 'an array could not be made as the kernel started');
    throw error;
  }
  return { tree, bytes, size, kernel, solution: createSolution({ spec, tree, solver: view, hands }), unsettle,
    settle: async () => { layStorage(kernelSpot, nodes, await kernel.copyStorage()); } };
}

/**
 * The state machine behind the messages, with the clock and the yield
 * injected so it can be driven without a process.
 *   post(message)            sends an event or a reply to the service
 *   pause()                  resolves once queued messages have been handled
 *   makeSolve(spec, options) makes the solve, as createLabSolve does
 */
export function createLabJob({ post, now = Date.now, pause = () => new Promise((resolve) => setImmediate(resolve)), makeSolve = createLabSolve,
  collect = globalThis.gc }) {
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

  // `revision` names the strategy an answer was computed from: the iteration count, which only moves while running.
  function snapshot() {
    if (job.final) return { ...job.final, hands: [...job.final.hands] };
    return { iteration: job.kernel.iteration, revision: job.kernel.iteration, target: job.target, running: job.running, stopped: job.stopped,
      // The gap was measured at `measuredAt`; while the solve runs that can be a few iterations behind.
      exploitabilityBb: job.gap, exploitabilityShare: job.gap === null ? null : job.gap / job.spec.pot, measuredAt: job.measuredAt < 0 ? null : job.measuredAt,
      converged: job.gap !== null && job.gap / job.spec.pot <= CONVERGED_SHARE, elapsedMs: job.elapsed + (job.running ? now() - job.since : 0),
      decisions: job.tree.decisions.length, hands: [...job.size] };
  }

  async function measure() {
    job.gap = await job.kernel.exploitability();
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
        if (job.gap <= job.goal * job.spec.pot) return 'goal';
      }
      if (now() - job.since + job.elapsed >= job.deadlineMs) return 'deadline';
      if (now() - job.posted >= PROGRESS_MS) { job.posted = now(); post({ event: 'progress', status: snapshot(), notices }); }
    }
    return 'target';
  }

  // Called with the job marked as running (begin).
  async function run() {
    let stopped;
    try {
      stopped = await advance();
      if (job.kernel.iteration > 0 && job.measuredAt !== job.kernel.iteration) await measure();
      // Nothing is read at iteration 0 (ready), so a solve that ran nothing has no copy to make: it touches no thread, and
      // one lost after the solve stood ready fails the first iteration, as in main, not this stop.
      if (!job.laid && job.kernel.iteration > 0) { await job.settle(); job.laid = true; }
    } catch { stopped = null; }
    job.elapsed += now() - job.since;
    job.running = false;
    job.halt = false;
    if (stopped === null) fail();
    else {
      job.stopped = stopped;
      post({ event: 'done', status: snapshot() });
    }
    release();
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
    for (const key of ['kernel', 'tree', 'solution', 'size', 'settle', 'unsettle', 'cache']) job[key] = null;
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

  // Answers once the solve stands ready; it begins after the answer, so no event of it comes first.
  function start({ spec, target, goal, deadlineMs, workers, active, maxBytes }, answer, refuse) {
    if (job || starting) throw coded('LAB_BUSY', 'this job already holds a solve');
    starting = true;
    makeSolve(spec, { workers, active, maxBytes }).then((made) => {
      job = { ...made, spec, target, goal, deadlineMs, gap: null, measuredAt: -1,
        running: false, halt: false, stopped: null, failed: null, elapsed: 0, since: 0, posted: 0, cache: new Map(), laid: false };
      // A kernel that breaks while the solve runs fails what it was asked for (run). One that breaks while the solve stands
      // still (a thread of it lost) changes nothing that is seen, as main's solve, which stood still in its one thread,
      // never failed by itself: the kernel has ended its threads and let go of their storage, the copy laid under the tree
      // still answers, and the next request to go on fails at its first iteration, as main's did when an iteration threw.
      begin();
      answer({ bytes: made.bytes, status: snapshot() });
      void run();
    }).catch((error) => { starting = false; refuse(error); });
  }

  // Raises the target of a finished solve and goes on from where it stopped.
  function more({ target, deadlineMs }) {
    need();
    if (job.failed) throw coded('LAB_FAILED', 'the solve failed');
    if (job.running) { job.target = Math.max(job.target, target); return { status: snapshot() }; }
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
  // Content is read from a strategy that is standing still, and from the revision the caller saw.
  function ready(revision) {
    need();
    if (job.failed) throw coded('LAB_FAILED', 'the solve failed');
    if (job.running || job.kernel.iteration < 1) throw coded('LAB_NOT_READY', 'the solve is still running');
    if (revision !== undefined && revision !== null && revision !== job.kernel.iteration) throw coded('LAB_STALE', 'the solve has moved on');
  }
  function cached(key, make) {
    if (job.cache.has(key)) return job.cache.get(key);
    const value = make();
    if (job.cache.size >= NODE_CACHE) job.cache.delete(job.cache.keys().next().value);
    job.cache.set(key, value);
    return value;
  }

  const handlers = {
    more,
    stop() { need(); if (job.running) job.halt = true; return { status: snapshot() }; },
    status() { need(); return { status: snapshot() }; },
    node({ path, side = null, hand = null, detail = null, revision = null }) {
      ready(revision);
      return { node: cached(JSON.stringify(['node', path, side, hand, detail]), () => job.solution.node(path, { side, hand, detail })), status: snapshot() };
    },
    grade({ path, side, hand, action, revision = null }) {
      ready(revision);
      const converged = job.gap / job.spec.pot <= CONVERGED_SHARE;
      return { grade: cached(JSON.stringify(['grade', path, side, hand, action]), () => job.solution.grade(path, { side, hand, action, converged })), status: snapshot() };
    },
    deal({ side = null, seed = null, revision = null }) {
      ready(revision);
      let uniform;
      if (seed === null) uniform = () => randomInt(0x100000000) / 0x100000000;
      else { const next = xorshift32(seed); uniform = () => next() / 0x100000000; }
      const question = job.solution.sampleQuestion({ side, uniform });
      // The sampler gave up (its tries are bounded): not a state of the solve, and asking again may well succeed.
      if (!question) throw coded('LAB_NO_QUESTION', 'no decision came up for that side');
      return { question, status: snapshot() };
    },
  };

  function take(message) {
    const { id, type, ...body } = message ?? {};
    const answer = (result) => post({ id, ok: true, result, notices });
    const refuse = (error) => post({ id, ok: false, code: typeof error.code === 'string' ? error.code : 'LAB_FAILED', notices });
    try {
      if (type === 'start') { start(body, answer, refuse); return; }
      if (!Object.hasOwn(handlers, type)) throw coded('LAB_SPEC_INVALID', 'unknown request');
      answer(handlers[type](body));
    } catch (error) { refuse(error); }
  }
  function release() {
    busy = false;
    const waiting = held;
    held = [];
    for (const message of waiting) take(message);
  }

  return {
    handle(message) {
      // How many workers compute at once, from the next traversal on. Not a request: it does not wait and has no answer.
      if (message?.type === 'threads') { notices += 1; if (job && !job.failed) job.kernel.setActive(message.active); }
      else if (busy) held.push(message);
      else take(message);
    },
  };
}
