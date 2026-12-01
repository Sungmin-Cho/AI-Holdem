// The solver lab behind the study service: spots (made here and kept here),
// one solve at a time in a worker thread, and the gate every answer that
// carries chart-derived content passes on its way out.
//
// What leaves this module is a comparison inside an abstracted game with
// estimated ranges. It is not written to any learning file: the only writes
// are the chart-view records the study room's chart view already makes.
import { randomBytes, randomInt } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { labChart, labGate } from './drill-cli.js';
import { normalizeSpec, specDigest, SPOT_LIMITS } from '../training/solver/spot.js';
import { presetOptions, presetSpot, TREE_PRESETS } from '../training/solver/presets.js';
import { replayDecisions, replaySpot } from '../training/solver/from-replay.js';
import { BOARD_CARDS } from '../training/solver/tree.js';
import { CONVERGED_SHARE, DISPLAY_BANDS, SOLUTION_LIMITS } from '../training/solver/solution.js';

export const LAB_LIMITS = Object.freeze({
  spots: 16,
  pending: 8,
  replyMs: 30_000,
  idleMs: 15 * 60_000,
  deadlineMs: 120_000,
  maxIterations: 1000,
  defaultIterations: Object.freeze({ turn: 120, river: 300 }),
  goalShare: 0.003,
  // Chart views of one spot are written at most this often while nothing else happens in the study room: the
  // exposure ledger is bounded, and a page that is clicked through would push real chart views out of it. A drill
  // run that starts or moves on in between always gets a fresh row (see `plan`).
  ledgerEveryMs: 60 * 60_000,
  // The "last seen" time the seven-day window reads is refreshed this often while content keeps being shown.
  recentEveryMs: 60_000,
});
// Solver errors as the lab's client errors.
const SOLVER_CODES = Object.freeze({
  SOLVER_SPEC_INVALID: 'LAB_SPEC_INVALID', SOLVER_LINE_INVALID: 'LAB_SPEC_INVALID', SOLVER_PATH_INVALID: 'LAB_SPEC_INVALID',
  SOLVER_RANGE_EMPTY: 'LAB_RANGE_EMPTY', SOLVER_TOO_LARGE: 'LAB_TOO_LARGE',
});
const WORKER = new URL('./lab-solver-worker.js', import.meta.url);
const RANKS = '23456789TJQKA';
const SUITS = 'shdc';

function coded(code, message) {
  const error = new Error(message ?? code);
  error.code = code;
  return error;
}
function translate(error) {
  if (typeof error?.code === 'string' && Object.hasOwn(SOLVER_CODES, error.code)) return coded(SOLVER_CODES[error.code], error.message);
  return error;
}

/**
 * createLabService({ storeDir, readHand, proof })
 *   readHand(gameId, handNo)  the replay library's hand DTO (or absent: played hands are not offered)
 *   proof()                   proves the service still owns its store; called again just before content leaves
 * The remaining options are seams for tests.
 *
 * Every method that returns content takes `send(payload)`: it is called once, inside the drill lock, after the
 * measurement-run check and the chart-view record. Nothing is returned before that call.
 */
export function createLabService({ storeDir, readHand = null, proof = () => {}, chart = labChart, gate = labGate,
  spawn = () => new Worker(WORKER), now = Date.now, limits = LAB_LIMITS, dealSeed = () => null } = {}) {
  const spots = new Map();      // spotId -> { spec, digest, context, hero, spotKeys }
  const seen = new Map();       // spotKey -> { ledgerAt, fileAt, session } of this service's last chart-view record
  let solve = null;             // the one live solve
  let chain = Promise.resolve();
  let closed = false;
  let idle = null;

  const chartOf = (spotKey) => chart(spotKey);
  const id = () => randomBytes(12).toString('hex');
  const open = () => { if (closed) throw coded('LAB_NOT_FOUND', 'the lab is closed'); };

  /**
   * The way out for content derived from the charts behind `spotKeys`: the store is still ours, no measurement run
   * is open, the views are on record, and `send` runs before the lock is released. `still()` is a last check that
   * what was computed is still what the caller asked about.
   */
  async function release(spotKeys, send, still = () => {}) {
    await proof();
    const at = now();
    let planned = null;
    await gate(storeDir, {
      now: new Date(at).toISOString(),
      plan(session) {
        const ledger = [];
        const file = [];
        for (const key of spotKeys) {
          const last = seen.get(key);
          if (!last || last.session !== session || at - last.ledgerAt >= limits.ledgerEveryMs) ledger.push(key);
          else if (at - last.fileAt >= limits.recentEveryMs) file.push(key);
        }
        planned = { session, ledger, file };
        return { ledger, file };
      },
      deliver() {
        open();
        still();
        send();
      },
    });
    // Only a completed record counts: a write that failed is tried again by the next release.
    for (const key of planned.ledger) seen.set(key, { ledgerAt: at, fileAt: at, session: planned.session });
    for (const key of planned.file) seen.set(key, { ...seen.get(key), fileAt: at });
  }

  function keep(entry) {
    const spotId = id();
    spots.set(spotId, entry);
    while (spots.size > limits.spots) spots.delete(spots.keys().next().value);
    return spotId;
  }
  function spotOf(spotId) {
    const entry = typeof spotId === 'string' ? spots.get(spotId) : undefined;
    if (!entry) throw coded('LAB_NOT_FOUND', 'unknown spot');
    return entry;
  }

  function randomBoard(count) {
    const cards = [];
    while (cards.length < count) {
      const card = `${RANKS[randomInt(13)]}${SUITS[randomInt(4)]}`;
      if (!cards.includes(card)) cards.push(card);
    }
    return cards;
  }

  // ---- the worker ------------------------------------------------------------------------------------------
  async function retire(entry, reason) {
    if (!entry || entry.retired) return;
    entry.retired = true;
    if (entry.state !== 'done') entry.state = 'failed';
    for (const waiter of entry.pending.values()) { clearTimeout(waiter.timer); waiter.reject(coded(reason === 'replaced' ? 'LAB_NOT_FOUND' : 'LAB_FAILED', reason)); }
    entry.pending.clear();
    try { await entry.worker.terminate(); } catch { /* already gone */ }
  }
  function ask(entry, type, body = {}) {
    if (entry.retired) return Promise.reject(coded('LAB_NOT_FOUND', 'the solve is gone'));
    if (entry.pending.size >= limits.pending) return Promise.reject(coded('LAB_BUSY', 'too many questions are waiting for this solve'));
    const requestId = entry.next += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A worker that does not answer is not coming back: stop it rather than wait.
        entry.failed = 'LAB_FAILED';
        void retire(entry, 'the solver stopped answering');
      }, limits.replyMs);
      timer.unref?.();
      entry.pending.set(requestId, { resolve, reject, timer });
      entry.worker.postMessage({ id: requestId, type, ...body });
    });
  }
  function attach(entry) {
    entry.worker.unref?.();
    entry.worker.on('message', (message) => {
      if (entry.retired || !message || typeof message !== 'object') return;
      if (message.event) {
        if (message.status) entry.status = message.status;
        if (message.event === 'done') entry.state = 'done';
        if (message.event === 'failed') { entry.state = 'failed'; entry.failed = SOLVER_CODES[message.code] ?? 'LAB_FAILED'; }
        return;
      }
      const waiter = entry.pending.get(message.id);
      if (!waiter) return;
      entry.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.ok) {
        if (message.result?.status) entry.status = message.result.status;
        waiter.resolve(message.result);
      } else waiter.reject(coded(SOLVER_CODES[message.code] ?? (typeof message.code === 'string' && message.code.startsWith('LAB_') ? message.code : 'LAB_FAILED')));
    });
    const lost = () => { if (!entry.retired) { entry.failed = 'LAB_FAILED'; void retire(entry, 'the solver stopped'); } };
    entry.worker.on('error', lost);
    entry.worker.on('exit', lost);
  }
  function touch() {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => { const last = solve; solve = null; void retire(last, 'idle'); }, limits.idleMs);
    idle.unref?.();
  }
  function liveSolve(solveId) {
    if (!solve || solve.solveId !== solveId || (solve.retired && !solve.failed)) throw coded('LAB_NOT_FOUND', 'unknown solve');
    if (solve.failed) throw coded(solve.failed, 'the solve failed');
    touch();
    return solve;
  }
  const progress = (entry) => ({ solveId: entry.solveId, spotId: entry.spotId, state: entry.failed ? 'failed' : entry.state, ...entry.status });
  // Content computed from a solve leaves only while that solve is the live one and has not moved on.
  const unchanged = (entry, revision) => () => {
    if (solve !== entry || entry.retired) throw coded('LAB_NOT_FOUND', 'the solve was replaced');
    if (entry.status?.revision !== revision || entry.state !== 'done') throw coded('LAB_STALE', 'the solve has moved on');
  };
  async function content(solveId, type, body, shape, send) {
    open();
    const entry = liveSolve(solveId);
    let result;
    try { result = await ask(entry, type, body); } catch (error) { throw translate(error); }
    const payload = { ...shape(result), solve: progress(entry) };
    await release(entry.entry.spotKeys, () => send(payload), unchanged(entry, result.status.revision));
    return payload;
  }

  // ---- the surface ------------------------------------------------------------------------------------------
  return {
    /** What the page needs to offer choices and to word its notices; no chart content. */
    presets() {
      open();
      return { ...presetOptions(), boardCards: { ...BOARD_CARDS },
        limits: { maxIterations: limits.maxIterations, defaultIterations: { ...limits.defaultIterations }, goalShare: limits.goalShare,
          convergedShare: CONVERGED_SHARE, supportShare: SOLUTION_LIMITS.supportShare, reachShare: SOLUTION_LIMITS.reachShare, bands: { ...DISPLAY_BANDS },
          maxPotBb: SPOT_LIMITS.maxPotBb, deadlineMs: limits.deadlineMs },
        replay: readHand !== null };
    },

    /** Whether lab content may be shown right now. Writes nothing. */
    async gate() {
      open();
      try { await gate(storeDir, { now: new Date(now()).toISOString() }); } catch (error) {
        if (error.code === 'GRID_LOCKED' || error.code === 'STUDY_BUSY') return { locked: true, code: error.code };
        throw error;
      }
      return { locked: false };
    },

    /** A preset spot. The chart views it rests on are recorded before its ranges are sent. */
    async spot(input, send) {
      open();
      let made;
      let spec;
      try {
        made = presetSpot({ ...input, board: input.board ?? randomBoard(BOARD_CARDS[input.street] ?? 0) }, chartOf);
        spec = normalizeSpec(made.spec);
      } catch (error) { throw translate(error); }
      let payload;
      await release(made.spotKeys, () => {
        payload = { spotId: keep({ spec, digest: specDigest(spec), context: made.context, hero: null, spotKeys: made.spotKeys }), spec, context: made.context };
        send(payload);
      });
      return payload;
    },

    /** The host's postflop decisions of a played hand and whether each can be solved. No chart content. */
    async hand({ gameId, handNo }) {
      open();
      if (!readHand) throw coded('NOT_FOUND');
      const dto = await readHand(gameId, handNo);
      open();
      return { gameId, handNo, decisions: replayDecisions(dto.replay, chartOf) };
    },

    /** The spot of one played decision, or why there is none. */
    async handSpot({ gameId, handNo, decisionId, tree = 'standard' }, send) {
      open();
      if (!readHand) throw coded('NOT_FOUND');
      if (!Object.hasOwn(TREE_PRESETS, tree)) throw coded('LAB_SPEC_INVALID', 'tree preset');
      const dto = await readHand(gameId, handNo);
      let made;
      try { made = replaySpot(dto.replay, decisionId, chartOf, { tree }); } catch (error) { throw translate(error); }
      if (!made.eligible) {
        // Why a decision cannot be solved says nothing a chart holds.
        const refusal = { eligible: false, reason: made.reason };
        open();
        send(refusal);
        return refusal;
      }
      const context = { ...made.context, gameId };
      let payload;
      await release(made.spotKeys, () => {
        payload = { eligible: true, spotId: keep({ spec: made.spec, digest: specDigest(made.spec), context, hero: made.hero, spotKeys: made.spotKeys }),
          spec: made.spec, context, hero: made.hero };
        send(payload);
      });
      return payload;
    },

    /**
     * Starts or continues the solve of a spot. One solve lives at a time. Asking for more iterations of the live
     * solve continues it. A different spot takes its place only when the caller names the live solve in `replace`
     * (the solve it started itself): another tab's solve is not evicted behind its back (LAB_OCCUPIED).
     */
    solve({ spotId, iterations, replace = null }) {
      open();
      const entry = spotOf(spotId);
      const target = Math.min(limits.maxIterations, iterations ?? limits.defaultIterations[entry.spec.street]);
      const turn = chain.then(async () => {
        open();
        const live = solve && !solve.retired && !solve.failed ? solve : null;
        if (live && live.spotId === spotId) {
          touch();
          if (target > (live.status?.target ?? 0)) { live.state = 'running'; await ask(live, 'more', { target, deadlineMs: limits.deadlineMs }); }
          return progress(live);
        }
        if (live && replace !== live.solveId) throw Object.assign(coded('LAB_OCCUPIED', 'another solve is open'), { solve: progress(live) });
        const before = solve;
        solve = null;
        await retire(before, 'replaced');
        const fresh = { solveId: id(), spotId, worker: spawn(), pending: new Map(), next: 0, state: 'running', status: null, failed: null, retired: false, entry };
        attach(fresh);
        try {
          await ask(fresh, 'start', { spec: entry.spec, target, goal: limits.goalShare, deadlineMs: limits.deadlineMs });
        } catch (error) {
          await retire(fresh, 'failed to start');
          throw translate(error);
        }
        if (closed) { await retire(fresh, 'closed'); throw coded('LAB_NOT_FOUND', 'the lab is closed'); }
        solve = fresh;
        touch();
        return progress(fresh);
      });
      chain = turn.catch(() => {});
      return turn;
    },

    /** Progress of the live solve: iterations, how far from equilibrium, whether it still runs. No content. */
    status(solveId) {
      open();
      if (!solve || solve.solveId !== solveId) throw coded('LAB_NOT_FOUND', 'unknown solve');
      touch();
      return progress(solve);
    },

    async stop(solveId) {
      open();
      const entry = liveSolve(solveId);
      await ask(entry, 'stop');
      return progress(entry);
    },

    /** One node of the solution. */
    node({ solveId, path, side = null, hand = null, detail = null, revision = null }, send) {
      return content(solveId, 'node', { path, side, hand, detail, revision }, (result) => ({ node: result.node }), send);
    },

    /** One action of one hand against the solution, with the node it was taken at. */
    grade({ solveId, path, side, hand, action, revision = null }, send) {
      return content(solveId, 'grade', { path, side, hand, action, revision }, (result) => ({ grade: result.grade }), send);
    },

    /** A training question from the solution: a hand, the play so far and the actions on offer. */
    deal({ solveId, side = null, revision = null }, send) {
      return content(solveId, 'deal', { side, seed: dealSeed(), revision }, (result) => ({ question: result.question }), send);
    },

    /** Stops everything: no new request is taken, waiting ones fail, the worker is terminated. */
    async dispose() {
      if (closed) return;
      closed = true;
      if (idle) clearTimeout(idle);
      const last = solve;
      solve = null;
      spots.clear();
      await retire(last, 'closed');
      await chain;
    },
  };
}
