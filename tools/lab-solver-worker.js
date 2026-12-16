// The solver lab's worker thread: it owns one solve (tree, kernel, solution)
// and answers the lab service's questions about it. It reads no file and opens
// no socket. Importing this module does nothing outside a worker.
//
// The solver kernel (training/solver/kernel*.js) iterates, in this thread, and
// writes into the arrays of a cfr.js solver over the same tree. That solver
// never iterates: its query methods read what the kernel has written.
import { parentPort } from 'node:worker_threads';
import { randomInt } from 'node:crypto';
import { prepareSpot } from '../training/solver/spot.js';
import { createSolver } from '../training/solver/cfr.js';
import { createLocalSolver } from '../training/solver/kernel-split.js';
import { bindStorage, prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { CONVERGED_SHARE, createSolution } from '../training/solver/solution.js';
import { xorshift32 } from '../shared/poker-eval.js';

const MEASURE_EVERY = 20;
const PROGRESS_MS = 400;
const NODE_CACHE = 32;

function coded(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

/**
 * Everything one solve is made of. prepareSpot alone decides which spots are taken; a kernel that refuses one of them,
 * or a tree it cannot write into, is a defect (SOLVER_INTERNAL), found before anything is solved.
 *   kernel     the solver that iterates ({ iteration, iterate() }); the only writer of the tree's arrays
 *   view       cfr.js's query methods over the same arrays, without its iterate()
 *   solution   the answers (solution.js), read through the view
 *   kernelSpot the kernel's own description of the spot (tests)
 * `solverOver` makes the cfr.js solver (tests hand out a tampered tree here).
 */
export function createLabSolve(spec, { solverOver = createSolver } = {}) {
  const { tree, hands, board, bytes } = prepareSpot(spec);
  const { size, averageStrategy, valuesAt, compatibleExact, exploitability } = solverOver({ tree, board, hands });
  const view = Object.freeze({ size, averageStrategy, valuesAt, compatibleExact, exploitability });
  let kernel;
  let kernelSpot;
  try {
    kernelSpot = prepareKernelSpot(spec, { maxBytes: Infinity });
    // From here the nodes' arrays cannot be replaced: what the view reads is what the kernel writes.
    kernel = createLocalSolver({ spot: kernelSpot, binding: bindStorage(kernelSpot, tree) }).solver;
  } catch {
    throw coded('SOLVER_INTERNAL', 'the kernel does not take the spot');
  }
  return { tree, bytes, view, kernel, kernelSpot, solution: createSolution({ spec, tree, solver: view, hands }) };
}

/**
 * The state machine behind the messages, with the clock and the yield
 * injected so it can be driven without a thread.
 *   post(message)   sends an event or a reply to the service
 *   pause()         resolves once queued messages have been handled
 *   makeSolve(spec) what createLabSolve returns
 */
export function createLabWorker({ post, now = Date.now, pause = () => new Promise((resolve) => setImmediate(resolve)), makeSolve = createLabSolve }) {
  let job = null;

  // `revision` names the strategy an answer was computed from: the iteration count, which only moves while running.
  function snapshot() {
    return { iteration: job.kernel.iteration, revision: job.kernel.iteration, target: job.target, running: job.running, stopped: job.stopped,
      // The gap was measured at `measuredAt`; while the solve runs that can be a few iterations behind.
      exploitabilityBb: job.gap, exploitabilityShare: job.gap === null ? null : job.gap / job.spec.pot, measuredAt: job.measuredAt < 0 ? null : job.measuredAt,
      converged: job.gap !== null && job.gap / job.spec.pot <= CONVERGED_SHARE, elapsedMs: job.elapsed + (job.running ? now() - job.since : 0),
      decisions: job.tree.decisions.length, hands: [...job.view.size] };
  }

  function measure() {
    job.gap = job.view.exploitability();
    job.measuredAt = job.kernel.iteration;
  }

  async function run() {
    job.running = true;
    job.stopped = null;
    job.since = now();
    let lastPost = 0;
    try {
      while (job.kernel.iteration < job.target) {
        // Messages are handled between iterations, the first one included: a solve can be stopped before it began.
        await pause();
        if (job.halt) { job.stopped = 'stopped'; break; }
        job.kernel.iterate();
        job.cache.clear();
        const done = job.kernel.iteration;
        if (done % MEASURE_EVERY === 0 || done === job.target) {
          measure();
          if (job.gap <= job.goal * job.spec.pot) { job.stopped = 'goal'; break; }
        }
        if (now() - job.since + job.elapsed >= job.deadlineMs) { job.stopped = 'deadline'; break; }
        if (now() - lastPost >= PROGRESS_MS) { lastPost = now(); post({ event: 'progress', status: snapshot() }); }
      }
      if (!job.stopped) job.stopped = 'target';
      if (job.kernel.iteration > 0 && job.measuredAt !== job.kernel.iteration) measure();
    } catch {
      // Whatever it was, the arrays may be half updated: the solve is over, and nothing is measured or read any more.
      job.failed = 'SOLVER_INTERNAL';
      job.stopped = 'failed';
    }
    job.elapsed += now() - job.since;
    job.running = false;
    job.halt = false;
    post({ event: job.failed ? 'failed' : 'done', code: job.failed ?? undefined, status: snapshot() });
  }

  function start({ spec, target, goal, deadlineMs }) {
    if (job) throw coded('LAB_BUSY', 'this worker already holds a solve');
    const { tree, bytes, view, kernel, solution } = makeSolve(spec);
    job = { spec, tree, view, kernel, solution, target, goal, deadlineMs, gap: null, measuredAt: -1,
      running: false, halt: false, stopped: null, failed: null, elapsed: 0, since: 0, cache: new Map(), bytes };
    void run();
    return { bytes, status: snapshot() };
  }

  // Raises the target of a finished solve and goes on from where it stopped.
  function more({ target, deadlineMs }) {
    need();
    if (job.failed) throw coded('LAB_FAILED', 'the solve failed');
    if (job.running) { job.target = Math.max(job.target, target); return { status: snapshot() }; }
    if (target > job.kernel.iteration) {
      job.target = target;
      job.deadlineMs = job.elapsed + deadlineMs;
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
    if (job.gap === null || job.measuredAt !== job.kernel.iteration) measure();
  }
  function cached(key, make) {
    if (job.cache.has(key)) return job.cache.get(key);
    const value = make();
    if (job.cache.size >= NODE_CACHE) job.cache.delete(job.cache.keys().next().value);
    job.cache.set(key, value);
    return value;
  }

  const handlers = {
    start,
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

  return {
    handle(message) {
      const { id, type, ...body } = message ?? {};
      try {
        if (!Object.hasOwn(handlers, type)) throw coded('LAB_SPEC_INVALID', 'unknown request');
        post({ id, ok: true, result: handlers[type](body) });
      } catch (error) {
        post({ id, ok: false, code: typeof error.code === 'string' ? error.code : 'LAB_FAILED' });
      }
    },
  };
}

if (parentPort) {
  const worker = createLabWorker({ post: (message) => parentPort.postMessage(message) });
  parentPort.on('message', (message) => worker.handle(message));
}
