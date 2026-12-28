// The course of one analysis of a finished tournament (#545): plans every host decision, then solves what is to be solved one
// decision after another and puts each on record. It keeps no state and knows no gate, no file and no solver: the lab service
// (tools/lab-service.js) gives it all of them.
import { Worker } from 'node:worker_threads';
import { HOST_ID } from '../training/solver/from-replay.js';
import { PUSHFOLD_LIMITS } from './pushfold-lab-service.js';
import { handInput, planDecision } from '../training/solver/analysis-plan.js';
import { pairedRow, rowOf, unanswered } from '../training/solver/analysis-record.js';

const WORKER = new URL('./lab-analysis-worker.js', import.meta.url);
/** The thread of one push/fold decision: the lab's (pushfold-lab-service.js startPushFoldWorker), marked as the analysis'. */
export function startAnalysisWorker({ heapMb, youngMb = PUSHFOLD_LIMITS.youngMb } = {}) {
  return new Worker(WORKER, { execArgv: [], workerData: { labAnalysis: true }, resourceLimits: { maxOldGenerationSizeMb: heapMb, maxYoungGenerationSizeMb: youngMb } });
}

/** The hands of a game as the analysis may know them (nothing of the DTOs is kept), and how many decisions they hold. */
export function analysisHands(hands) {
  const inputs = hands.map(({ replay, decisions }) => handInput(replay, decisions));
  return { inputs, decisions: inputs.reduce((sum, hand) => sum + hand.actions.filter((action) => action.playerId === HOST_ID).length, 0) };
}

/**
 * Every host decision in the order it was made: its row, and what is to be solved for it (null when nothing is).
 * `yieldTurn` runs between two hands: a tournament's plans take a good part of a second together.
 */
export async function planRows(inputs, options, yieldTurn = async () => {}) {
  const planned = [];
  for (const hand of inputs) {
    for (const [at, action] of hand.actions.entries()) {
      if (action.playerId !== HOST_ID) continue;
      const plan = planDecision(hand, at, options);
      planned.push({ row: rowOf(hand.handNo, at, action.decisionId, plan), plan: plan.status === 'pending' ? plan : null });
    }
    await yieldTurn();
  }
  return planned;
}

/** Whether a row is one this run solves: planned to be, and not settled by an earlier record. */
export const toSolve = (row) => row.status === 'pending';

// How a run ends other than by coming to its end. What stopped it is told apart from what broke it only for the page: either
// way the record holds every decision that was put on it, and a new start goes on from there.
const STOPS = new Set(['GRID_LOCKED', 'STUDY_BUSY']);
const FAILS = new Set(['LAB_STUCK', 'LAB_ANALYSIS_UNWRITTEN']);

/**
 * The row of one decision: solved in chips and then, when that gave a value and prize money is no share of the chips, for the
 * prizes. The second solve takes the very plan with the prizes in it (planDecision's `prize`). Whatever is wrong with either is
 * that solve's, and leaves the decision without a value; only what ends the run is thrown. Of a run that is over by the time the
 * first solve is, the second is not started: the row is as it was.
 */
export async function solvePair(row, plan, { alive, solve }) {
  const answered = async (one, side) => {
    try { return await solve(one, side); } catch (error) {
      if (!alive() || STOPS.has(error?.code) || error?.code === 'LAB_STUCK') throw error;
      return unanswered('failed');
    }
  };
  const chip = await answered(plan, 'chip');
  if (chip.value === null || plan.prize === null) return pairedRow(row, plan, chip);
  if (!alive()) return row;
  return pairedRow(row, plan, chip, await answered({ ...plan, ...plan.prize }, 'prize'));
}

/**
 * runAnalysis({ rows, plans, alive, solve, commit, now, onStep })
 *   rows     the rows as they stand (an array of its own: it is changed in place, one row at a time, and by `commit`)
 *   plans    row id -> what is to be solved
 *   alive    () => whether this run is still the one the service has
 *   solve    async (plan, side) => what one solve says (analysis-record.js): the chips' ('chip') or the prizes' ('prize'). The
 *            gate that refuses to have it solved and a solver that stays (LAB_STUCK) end the run; of anything else it throws the
 *            decision is `not-solved` (failed) and the next one comes
 *   commit   async ({ solveMs }) => puts the rows on record, through the gate, and into `rows` what another listener of the
 *            store has settled of them. What it throws ends the run
 *   onStep   (row | null) => what is being solved now
 * Resolves with { state: 'done' | 'stopped' | 'failed', code }, or null when it is no longer the service's run (whoever
 * ended it has said how). A decision that was being solved when a run ends is as it was before: no part of it is kept.
 */
export async function runAnalysis({ rows, plans, alive, solve, commit, now = () => performance.now(), onStep = () => {} }) {
  const ended = (error) => {
    if (!alive()) return null;
    if (STOPS.has(error?.code)) return { state: 'stopped', code: error.code };
    return { state: 'failed', code: FAILS.has(error?.code) ? error.code : 'LAB_FAILED' };
  };
  let solveMs = 0;
  try {
    await commit({ solveMs });
    if (!alive()) return null;
    for (let k = 0; k < rows.length; k += 1) {
      if (!toSolve(rows[k])) continue;
      const before = rows[k];
      onStep(before);
      const from = now();
      const after = await solvePair(before, plans.get(before.id), { alive, solve });
      if (!alive()) return null;
      solveMs += Math.max(0, Math.round(now() - from));
      rows[k] = after;
      try { await commit({ solveMs }); } catch (error) { rows[k] = before; throw error; }
      if (!alive()) return null;
    }
    onStep(null);
    return { state: 'done', code: null };
  } catch (error) { return ended(error); }
}
