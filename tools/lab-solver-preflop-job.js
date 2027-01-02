// The preflop job of the lab's solver child (#498 PR-B1, DESIGN §11.6): one deep preflop solve, run by the thread runner
// (tools/lab-solver-preflop.js) on the all-in tables the service read, verified and sent. The child picks this job when
// its first message is a `preflopStart` (tools/lab-solver-child.js) and loads it then; a child of a postflop solve never
// loads it. Like the postflop job it reads and writes no file and answers only what the service asks:
//
//   preflopStart { request: { seats, stacks, ante, gainTarget, utility? }, specHash, tables: { pair: { bytes, sha256 },
//                  triple? }, deadlineMs, workers, active, maxBytes, factors?: { key, bytes | null } }
//                  (utility: the ICM spec utility of a request with prizes, #498 PR-B2b; none for chip EV)
//                  (factors, #614: what an earlier solve decomposed, or null when the service has none and would keep them; a
//                  service of before says nothing of them. Only the pinned ones are read, FACTORS_PINS, and prepareSolve looks at
//                  them once more; any other is as none)
//                → { status } once the solve is prepared; a second one: LAB_BUSY
//   result       → { bytes, nodeLosses? } once the solve is done: the result's encoding, and beside it what each node's decision
//                  alone loses (#626, solver.js gatherLosses; left out when it cannot be had, and passed over by a service of
//                  before); before: LAB_NOT_READY. Once that answer was written, `measured` (below) is said once
//   status       → { status, maxRssBytes }
//   threads      { active }: a notice (no answer but `heard`), from the runner's next batch of requests to its workers on
// and says, unasked: progress { status } (at most every PROGRESS_MS), done { status } (converged or out of iterations),
// failed { code, status }, heard { notices } (a threads notice heard), factors { key, bytes } (once, after the start is answered, when
// the start asked for them and they were decomposed here; a service of before that hears it lets it be). A status is { phase, iteration, maxIterations,
// elapsedMs }: no gain, no value. And a diagnostic the service ignores (the acceptance runs read it from the worker they
// made): measured { maxRssBytes, threads, active, prepMs, iterateMs, maxStepMs, encodeMs }, after the result's answer was
// written, so what the transfer took is in the high-water mark.
//
// The deadline counts from the start's arrival and covers the preparation, the iterations and the encoding: it is looked
// at after the preparation, after every step and after the encoding. A solve past it, or one that failed, gives no value:
// its solver is closed and only `failed` is said. Every message carries `notices`, how many `threads` notices it heard.
import { performance } from 'node:perf_hooks';
import { openAllin2, openAllin3 } from '../training/pushfold/allin-tables.js';
import { pairSource, tripleSource } from '../training/pushfold/pf-source.js';
import { buildIndependentModel, modelSnapshot } from '../training/pushfold/pf-model.js';
import { independentModel, jointModel } from '../training/preflop-solver/model.js';
import { resolveSpec } from '../training/preflop-solver/spec.js';
import { tableRows } from '../training/preflop-solver/ordering-rows.js';
import { LAB_CLASSES, labDescriptor, labModelKind } from '../training/preflop-solver/request.js';
import { FACTORS_PINS } from '../training/preflop-solver/factors.js';
import { sha256Hex } from '../training/preflop-solver/identity.js';
import { SPEC_SCHEMA } from '../training/preflop-solver/versions.js';
import { preflopResultBytes, startPreflopSolve } from './lab-solver-preflop.js';

export const PREFLOP_JOB_LIMITS = Object.freeze({ stepIterations: 25, progressMs: 400, lossesMs: 5_000 });
// What a failure is told as: these codes as they are, any other as LAB_FAILED.
const KEPT = new Set(['LAB_TIMEOUT', 'LAB_TOO_LARGE', 'PFLAB_TABLE_MISMATCH', 'LAB_BUSY', 'LAB_NOT_READY', 'LAB_SPEC_INVALID']);
const coded = (code, message) => Object.assign(new Error(message), { code });
const codeOf = (error) => {
  if (error?.code === 'PREFLOP_TOO_LARGE') return 'LAB_TOO_LARGE';
  return KEPT.has(error?.code) ? error.code : 'LAB_FAILED';
};

/** What `ask()` gives before a timer of `ms` has run, or null: when it throws, rejects or has not come by then. */
async function within(ms, ask) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, null); });
  try { return await Promise.race([ask(), late]); } catch { return null; } finally { clearTimeout(timer); }
}

/**
 * The model a solve of `seats` reads, built from the opened tables (on shared memory when workers read it; made for ICM
 * when the spec's utility is ICM).
 */
export function modelOf(seats, { pairTable, tripleTable, pins }, shared, icm) {
  const kind = labModelKind(seats);
  if (kind === 'joint2') return jointModel(2, { pair: pairSource(pairTable) }, { pair: pins.pair }, { icm });
  if (kind === 'joint3') return jointModel(3, { pair: pairSource(pairTable), triple: tripleSource(tripleTable) }, pins, { shared, icm });
  // (ICM, #581) the three-seat rows once, in memory that goes back before the workers start, where P2's model and its snapshot hold them twice
  if (icm) return independentModel({ ...modelSnapshot(buildIndependentModel({ pairTable }), false), triple: tableRows(tripleTable, LAB_CLASSES) }, pins, { shared, icm });
  return independentModel(modelSnapshot(buildIndependentModel({ pairTable, tripleTable }), true), pins, { shared, icm });
}

/**
 * `post(message, sent?)` sends to the service (`sent`: called once that message was written). `now` (ms), `start` (startPreflopSolve's stand-in), `rss` (the process's high-water
 * resident set in bytes), `createWorker` and `factorsPins` are seams for tests. `handle(message, receivedAt?)`: `receivedAt` is when the message
 * reached the process, on the clock of `now` (the child gives it): a start's deadline and its elapsed time count from then, not
 * from when the job was made and given it (DESIGN §11.5).
 */
export function createPreflopJob({
  post, now = () => performance.now(), start = startPreflopSolve, rss = () => process.resourceUsage().maxRSS * 1024, createWorker, factorsPins = FACTORS_PINS,
}) {
  let notices = 0;
  let begun = false;
  let solver = null;
  let active = null;
  let bytes = null;
  let nodeLosses = null;
  let failed = null;
  const state = { phase: null, iteration: 0, maxIterations: null, startedAt: null };
  const times = { prepMs: null, iterateMs: null, maxStepMs: 0, encodeMs: null };
  // How the solve ran, as the runner says (it makes at most one worker per unit of the tree, fewer than it was let have on a small
  // tree): its workers, and how many of them computed at once when it stopped (a notice heard after that changes neither).
  let workersUsed = null;
  let activeUsed = null;
  let measured = false;
  let saidAt = -Infinity;

  const status = () => ({
    phase: state.phase, iteration: state.iteration, maxIterations: state.maxIterations, elapsedMs: state.startedAt === null ? 0 : Math.round(now() - state.startedAt),
  });
  const say = (event, extra = {}) => post({ event, status: status(), ...extra, notices });
  const close = () => {
    const closing = solver;
    solver = null;
    if (closing) void closing.close().catch(() => {});
  };
  function fail(error) {
    if (failed) return failed;
    failed = codeOf(error);
    close();
    state.phase = null;
    say('failed', { code: failed });
    return failed;
  }

  // Opens the tables and prepares the solve. (What the start brought is held by this call alone: the tables' and the factors' bytes are
  // parts of one message, and any of them held on would keep it all for as long as the solve.)
  function prepared({ request, tables, factors, deadlineMs, workers, maxBytes }) {
    let pairTable;
    let tripleTable = null;
    try {
      pairTable = openAllin2(tables.pair.bytes, tables.pair.sha256);
      if (tables.triple) tripleTable = openAllin3(tables.triple.bytes, tables.triple.sha256);
    } catch (error) { throw coded('PFLAB_TABLE_MISMATCH', error.message); }
    // (The factors by their hash, as the tables: of any other content nothing is read.)
    const right = factors !== null && factors.bytes instanceof Uint8Array && sha256Hex(factors.bytes) === factorsPins[factors.key];
    const pins = { pair: tables.pair.sha256, ...(tables.triple ? { triple: tables.triple.sha256 } : {}) };
    const kind = labModelKind(request.seats);
    if (kind !== 'joint2' && tripleTable === null) throw coded('PFLAB_TABLE_MISMATCH', 'a solve of three seats or more reads the triple table');
    const { spec, tables: resolved } = resolveSpec({
      schema: SPEC_SCHEMA, seats: request.seats, stacks: request.stacks, ante: request.ante, gainTarget: request.gainTarget,
      ...(request.utility === undefined ? {} : { utility: request.utility }),
    });
    state.maxIterations = spec.maxIterations;
    const icm = spec.utility?.kind === 'icm';
    const descriptor = labDescriptor(request.seats, { pair: tables.pair.bytes.length, triple: tables.triple ? tables.triple.bytes.length : 0 }, { icm });
    return start({
      spec, tables: resolved, descriptor, maxBytes, threads: workers, ...(active !== null ? { active } : {}),
      roundTripMs: deadlineMs, loadModel: () => modelOf(request.seats, { pairTable, tripleTable, pins }, workers > 0, icm),
      ...(factors === null ? {} : { factors: { key: factors.key, bytes: right ? factors.bytes : null } }), ...(createWorker ? { createWorker } : {}),
    });
  }

  async function run(body, answer, refuse, receivedAt) {
    const { specHash, deadlineMs } = body;
    // (Factors without a key are none: a start of a service of before.)
    body.factors = typeof body.factors?.key === 'string' ? body.factors : null;
    const keeps = body.factors !== null;
    state.startedAt = Number.isFinite(receivedAt) ? receivedAt : now();
    state.phase = 'preparing';
    const deadlineAt = state.startedAt + deadlineMs;
    const inTime = () => { if (now() > deadlineAt) throw coded('LAB_TIMEOUT', 'the solve ran out of time'); };
    let answered = false;
    try {
      const preparing = prepared(body);
      body.tables = undefined;
      body.factors = null;
      const made = await preparing;
      solver = made;
      workersUsed = made.threads;
      times.prepMs = now() - state.startedAt;
      // (a notice heard while the solve was being prepared)
      if (active !== null) solver.setActive(active);
      if (made.hash !== specHash) throw coded('LAB_FAILED', 'the prepared solve is not the spec the service named');
      inTime();
      state.phase = 'iterating';
      answered = true;
      answer({ status: status() });
      // (Whatever keeps them from being said is no failure of the solve's.)
      try {
        const decomposed = keeps ? solver.factors() : null;
        if (decomposed !== null) post({ event: 'factors', ...decomposed, notices });
      } catch { /* the next solve decomposes them again */ }
      const iterating = now();
      for (;;) {
        const stepAt = now();
        const step = await solver.step(PREFLOP_JOB_LIMITS.stepIterations);
        times.maxStepMs = Math.max(times.maxStepMs, now() - stepAt);
        state.iteration = step.iterations;
        inTime();
        if (step.done) break;
        if (now() - saidAt >= PREFLOP_JOB_LIMITS.progressMs) { saidAt = now(); say('progress'); }
      }
      times.iterateMs = now() - iterating;
      state.phase = 'encoding';
      say('progress');
      const encoding = now();
      const encoded = preflopResultBytes(await solver.result());
      times.encodeMs = now() - encoding;
      inTime();
      activeUsed = solver.active;
      // (#626: asked for after the last look at the deadline, which is the result's, and waited for only so long. The wait, a good
      // answer's milliseconds too, comes out of the time the service leaves for the result to come. Whatever keeps them from being
      // had is no failure of the solve's.)
      const losses = await within(PREFLOP_JOB_LIMITS.lossesMs, () => solver.nodeLosses());
      close();
      bytes = encoded;
      nodeLosses = losses;
      state.phase = null;
      say('done');
    } catch (error) {
      // A failure seen past the deadline is the deadline's (DESIGN §11.5): the workers' round trip is the deadline itself,
      // counted from each request, so a worker that stopped answering is heard of only after it. One seen in time keeps its code.
      const code = fail(now() > deadlineAt ? coded('LAB_TIMEOUT', `the solve ran out of time (${error?.message ?? 'failed'})`) : error);
      if (!answered) refuse(coded(code, error?.message ?? 'failed'));
    }
  }

  const handlers = {
    result() {
      if (failed) throw coded('LAB_FAILED', 'the solve failed');
      if (bytes === null) throw coded('LAB_NOT_READY', 'the solve is not done');
      return { bytes, ...(nodeLosses === null ? {} : { nodeLosses }) };
    },
    status() { return { status: status(), maxRssBytes: rss() }; },
  };

  // Said once, after the result's answer was written (DESIGN §11.6): what the child held then, and how the solve ran.
  const measure = () => {
    if (measured) return;
    measured = true;
    post({ event: 'measured', maxRssBytes: rss(), threads: workersUsed, active: activeUsed, ...times, notices });
  };

  function take(message, receivedAt) {
    const { id, type, ...body } = message ?? {};
    const answer = (result) => post({ id, ok: true, result, notices }, type === 'result' ? measure : undefined);
    const refuse = (error) => post({ id, ok: false, code: codeOf(error), notices });
    try {
      if (type === 'preflopStart') {
        if (begun) throw coded('LAB_BUSY', 'this child has a solve');
        begun = true;
        active = Number.isSafeInteger(body.active) && body.active >= 1 ? body.active : null;
        void run(body, answer, refuse, receivedAt);
        return;
      }
      if (!Object.hasOwn(handlers, type)) throw coded('LAB_SPEC_INVALID', 'unknown request');
      answer(handlers[type](body));
    } catch (error) { refuse(error); }
  }

  return {
    handle(message, receivedAt) {
      if (message?.type === 'threads') {
        notices += 1;
        if (Number.isSafeInteger(message.active) && message.active >= 1) {
          active = message.active;
          try { solver?.setActive(active); } catch { /* a solver that failed says so at its next step */ }
        }
        // Said at once, as the postflop job does, while the solve lives: the service sends the next notice only then.
        if (begun && failed === null && bytes === null) post({ event: 'heard', notices });
        return;
      }
      take(message, receivedAt);
    },
  };
}
