// The solver lab behind the study service: spots (made here and kept here),
// one solve at a time in a child process, and the gate every answer that
// carries chart-derived content passes on its way out.
//
// What leaves this module is a comparison inside an abstracted game with
// estimated ranges. It is not written to any learning file: the writes are the
// chart-view records the study room's chart view already makes, and the lab's
// own trainer record (tools/lab-trainer-log.js), a tally no score, goal, review,
// evaluation or play report reads.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomInt } from 'node:crypto';
import { isDeepStrictEqual, types } from 'node:util';
import { judgeDrillSession, labChart, labGate } from './drill-cli.js';
import { normalizeSpec, prepareSpot, SOLVED_STREETS, specDigest, SPOT_LIMITS } from '../training/solver/spot.js';
import { FLOP_TREE_PRESETS, presetOptions, presetSpot, solvedPresetSpot, TREE_PRESETS } from '../training/solver/presets.js';
import { FLOP_STREETS, REPLAY_STREETS, replayDecisionRows, replaySpot } from '../training/solver/from-replay.js';
import { BOARD_CARDS } from '../training/solver/tree.js';
import { admitFlop, FLOP_DEEP_FROM, FLOP_MAX_ACTIONS, flopShape, kernelShape, perIterationMs } from '../training/solver/flop-limits.js';
import { prepareKernelSpot } from '../training/solver/kernel-tree.js';
import { CONVERGED_SHARE, DISPLAY_BANDS, nodeAt, SOLUTION_LIMITS } from '../training/solver/solution.js';
import { pairMass } from '../training/solver/cfr.js';
import { checkBlocking, FILL_SUM, LOCK_LIMITS, lockDigest } from '../training/solver/locks.js';
import { checkPolicyCalls, EXPLOIT_POLICY_IDS, exploitRequestHash, policyCalls, replayOf, seedPlan } from '../training/solver/exploit.js';
import { admitThreeway, THREEWAY_DEADLINES, THREEWAY_TAKES, threewayMostEnds, threewayPlan } from '../training/solver/threeway-limits.js';
import { editedThreewayContext, threewayPresetOptions, threewayPresetSpot } from '../training/solver/threeway-presets.js';
import { prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { threewayModel } from '../training/solver/threeway-utility.js';
import { recordDiagnosticEvent } from '../shared/platform-files.js';
import { resolveCurrentSession } from '../engine/session-catalog.js';
import { emptyTendency, observeTendency, tendencyView } from '../training/exploit/observed.js';
import { PAYOUT_SCALE, prizeForPlace } from '../shared/payouts.js';
import { handPrizes, prizeLoss } from '../training/solver/analysis-prizes.js';
import { startLabSolver } from './lab-solver-process.js';
import { createPushFoldLab } from './pushfold-lab-service.js';
import { loadVerifiedPushFoldTables, pushFoldTablesStatus, TRIPLE_FILE } from './pushfold-tables.js';
import { icmCalculator } from '../training/pushfold/pf-lab-icm.js';
import { admitExploit, admitLab, admitLocks } from './lab-solver-job.js';
import { threewayRoundTripMs } from './lab-solver-threeway.js';
import { LAB_MEMORY_BOUNDS_MB } from '../training/pushfold/pf-lab-job.js';
import { HEADER_BYTES, tableSpec } from '../training/pushfold/allin-format.js';
import { PUSHFOLD_LIMITS } from './pushfold-lab-service.js';
import { createIcmSlot, ICM_LIMITS } from './lab-icm-slot.js';
import { fgsRequest, fieldRequest } from './lab-icm-input.js';
import { gameRunning, isMemoryShare, lookUpSolverThreads, MEMORY_SHARES, solverMemory, solverThreads } from './solver-resources.js';
import { APART_KIND, apartRow, appendTrainerRow, readTrainerLog, summarizeApart, summarizeTrainer, trainerRow, TRAINER_LIMITS, TRAINER_PERIODS } from './lab-trainer-log.js';
import { labDescriptor, labSpecOf, labUtilityOf, LAB_ANTE_PERCENT, LAB_STACK_BB, preflopLabRequest } from '../training/preflop-solver/request.js';
import { DEFAULT_GAIN_TARGET } from '../training/preflop-solver/spec.js';
import { decodeResult } from '../training/preflop-solver/result.js';
import { checkResult, nodeLossesOk, nodeOf, summaryOf } from '../training/preflop-solver/lab-view.js';
import { resultEnds, solvedOrigin, solvedPresetSource } from '../training/preflop-solver/solved-ends.js';
import { buildTree } from '../training/preflop-solver/tree.js';
import { readCachedSolve, writeCachedResult } from './preflop-cache.js';
import { readCachedNodeLosses, writeCachedNodeLosses } from './preflop-node-loss-cache.js';
import { readCachedFactors, writeCachedFactors } from './preflop-factors-cache.js';
import { ANALYSIS_LIMITS, ANALYSIS_RULES, counts, leaksOf, mergeRows, postflopAnswer, postflopCause, pushFoldAnswer, totalsOf, unanswered } from '../training/solver/analysis-record.js';
import { ANALYSES_LIMITS, readAnalyses, readAnalysis, writeAnalysis } from './lab-analysis-store.js';
import { analysisHands, planRows, runAnalysis, startAnalysisWorker, toSolve } from './lab-analysis.js';
import { startAdmission } from './lab-preflop-admission.js';
import { FACTORS_PINS } from '../training/preflop-solver/factors.js';
import { createLibraryPlace } from './library-place.js';
import { createLibraryLab } from './library-lab.js';


// The id of a flop spot, and of its solve, says that it is one: which way a request about it goes is known from the request
// alone, however long ago the spot was made. (A turn or river's id is what it always was.)
const FLOP_MARK = 'flop-';
// So does the id of a spot of three players (#521), whatever its street. Its solve is read from the solver's workers and says what
// each player could still gain, on the turn and the river too, so everything about it goes the way of a flop's: what is said below
// of a flop (its gate, its queue, its failures) is said of three players as well, unless it says otherwise.
const THREEWAY_MARK = 'threeway-';
/** Whether an id given in a request (whatever it is) is of a spot or a solve of three players. */
export const namesThreeway = (value) => typeof value === 'string' && value.startsWith(THREEWAY_MARK);
/** Whether an id given in a request (whatever it is) is a flop spot's or a flop solve's, or one of three players. */
export const namesFlop = (value) => namesThreeway(value) || (typeof value === 'string' && value.startsWith(FLOP_MARK));
const ofThree = (spec) => spec.kind === 'threeway';
// A preflop solve's id says so too (#498 PR-B1). It is not a flop's: the gate of a request about a flop does not see it.
const PREFLOP_MARK = 'preflop-';
/** Whether a value is a preflop solve's id. */
export const isPreflopId = (value) => typeof value === 'string' && /^preflop-[0-9a-f]{24}$/.test(value);
// The committed digests of the all-in tables a preflop solve is made of (the spec hash counts them; nothing else is read).
const DATA_DIR = fileURLToPath(new URL('../training/data/', import.meta.url));
let pinsRead = null;
function committedPins() {
  if (pinsRead === null) {
    const digest = (file) => {
      const value = fs.readFileSync(path.join(DATA_DIR, file), 'utf8').split(/\s+/)[0];
      if (!/^[0-9a-f]{64}$/.test(value)) throw coded('LAB_FAILED', `${file}: not a SHA-256 digest`);
      return value;
    };
    pinsRead = Object.freeze({ pair: digest('allin2-v1.sha256'), triple: digest('allin3-v1.sha256') });
  }
  return pinsRead;
}
// The questions of one solve the lab takes an answer to: the most recent ones (a page asks one at a time).
const QUESTIONS_PER_SOLVE = 64;
// A grade as it leaves the service: without the unrounded numbers the trainer record and the analysis keep. Of a played hand that
// is played for part of the prize pool (`context.prizes`, handPrizes) the loss is said in big blinds of the whole pool too.
const publicGrade = (grade, spot = null) => {
  if (!grade || typeof grade !== 'object') return grade;
  const { exact, ...rest } = grade;
  const prizes = spot?.context?.prizes;
  if (!prizes || (prizes.basis !== 'icm' && prizes.basis !== 'linear') || prizes.contested === PAYOUT_SCALE || rest.comparable !== true || !(rest.alternatives >= 2)) return rest;
  return { ...rest, prize: { gap: Math.round(prizeLoss(exact?.gap, prizes) * 1000) / 1000 } };
};
// A status of a played hand's solve for the prizes. What a pot is worth to each player is said of a preset spot's alone. How close
// it is, and how it ended (a goal reached is a closeness), are worked out of the prizes too: they are told only in what passes the
// gate (`told`), and stand elsewhere as in a solve that has not been measured, however it ended.
const solvedForPrizes = (spot) => Boolean(spot.hero) && spot.spec.utility !== undefined;
const UNTOLD = Object.freeze({ stopped: null, exploitabilityBb: null, exploitabilityShare: null, measuredAt: null, converged: false });
const prizeStatus = (status, told) => {
  if (!status) return status;
  const { icm: _icm, ...rest } = status;
  return told ? rest : { ...rest, ...UNTOLD };
};
// The CPU time this process has used, in ms, or null when it cannot be read (#378: a diagnostic, never in the way of
// an answer).
function cpuMs() {
  try {
    const { user, system } = process.cpuUsage();
    const ms = (user + system) / 1000;
    return Number.isFinite(ms) ? ms : null;
  } catch { return null; }
}
// How many actions came before the question on its own street (after the last card dealt).
function depthOf(history) {
  let depth = 0;
  for (const step of Array.isArray(history) ? history : []) depth = step && typeof step === 'object' && 'deal' in step ? 0 : depth + 1;
  return depth;
}

/** Which limits the lab speaks of: 2 since the flop is solved, with limits of its own (`flop` below). */
export const LIMITS_VERSION = 2;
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
  // The drill lock is tried, never waited for; a release that finds it busy (or the service unable to read its own files
  // for a moment, #586) tries again this often, this many times
  // (three seconds of pauses in all, what the drill's own operations wait).
  lockRetryMs: 100,
  lockRetries: 30,
  // A running solve that reports nothing for this long past its own deadline is taken for dead.
  runGraceMs: 30_000,
  // Solve requests waiting for their turn (a start or a replacement in progress).
  queued: 4,
  // How long a termination may take to answer before the worker counts as not confirmed gone.
  terminateMs: 5000,
  // While a solve runs, whether a game has begun or ended is looked at this often.
  gameEveryMs: 2000,
  // The flop's own, for the names above (a turn or river solve has those): an iteration lasts seconds. A question waits
  // for the iteration and the measurement under way and for every question before it. On one thread, as while a game is played,
  // a cell takes 14 ns of an iteration, 13 of a measurement and 12 of a question about the root (#445, Node 22): the largest
  // spot there can be (flop-limits.js FLOP_MAX_ACTIONS, every hand in both ranges: 4.2e9 cells) 60 s, 55 s and 50 s. So eight
  // questions, all there may be, are answered within 600 s, and one that goes quiet for 300 s is not at work.
  flop: Object.freeze({ deadlineMs: 30 * 60_000, defaultIterations: 300, maxIterations: 1000, replyMs: 600_000, runGraceMs: 300_000 }),
  // Three players, on every street: a solve ends at its goal, which the slowest of the spots that are taken came to in 160
  // iterations. (How long it may last and how long an answer may take: `threewayBounds`.)
  threeway: Object.freeze({ defaultIterations: 300, maxIterations: 1000 }),
  // How long a request to solve waits for the ones before it: as long as one of those may take to be answered.
  queueMs: 600_000,
  // A preflop solve (#498 PR-B1, DESIGN §11.5): its deadline (twice what one thread is to take, §8: a game makes it one thread at
  // any time), the grace for encoding and sending its result, the records of the last solves and the results kept in memory.
  preflop: Object.freeze({ deadlineMs: Object.freeze({ headsUp: 60_000, more: 480_000 }), graceMs: 60_000, records: 8, kept: 2, keptIdleMs: 15 * 60_000 }),
  // The analysis of a tournament (#545): its question to a push/fold thread evaluates the whole profile anew, of four or more
  // seats on a second model.
  analysis: Object.freeze({ gridMs: 300_000 }),
  // How much of the analyses on record is read to add them up.
  analyses: ANALYSES_LIMITS,
});
/** A preflop solve in prize money (#498 PR-B2b, DESIGN §13.7) may take this many times a chip solve's deadline: its §8 target is
 * twice the chip one's, so this deadline is not shorter than that target. */
export const PREFLOP_ICM_DEADLINE_FACTOR = 2;
/** A preflop solve's deadline (ms) under the preflop limits given: two seats' or more seats', PREFLOP_ICM_DEADLINE_FACTOR times that in
 * prize money (`utility` given). The watchdog, the replies' limit and the child's deadline all come from this one value. */
export function preflopDeadlineMs(preflopLimits, seats, utility) {
  const chip = seats === 2 ? preflopLimits.deadlineMs.headsUp : preflopLimits.deadlineMs.more;
  return utility === undefined ? chip : PREFLOP_ICM_DEADLINE_FACTOR * chip;
}
/** The longest any one solve of the lab may take by its own limits, its grace included (ms): a flop's, as they are. (Of three players the
 * deadline alone: the grace is each spot's own, and an analysis has none of them.) */
export const LONGEST_SOLVE_MS = Math.max(LAB_LIMITS.deadlineMs + LAB_LIMITS.runGraceMs, LAB_LIMITS.flop.deadlineMs + LAB_LIMITS.flop.runGraceMs,
  ...Object.values(THREEWAY_DEADLINES), ...[2, 9].map((seats) => preflopDeadlineMs(LAB_LIMITS.preflop, seats, {}) + LAB_LIMITS.preflop.graceMs));
/**
 * How long after the last request or live game what the lab has under way still keeps a study service from ending as idle (ms; #613,
 * tools/study-idle.js). A solve ends by its own limits well before; an analysis is as many solves as its tournament has decisions, and
 * is to take 20 minutes on five threads: this is room for that on one, or for four solves that each take all they may. One that is cut
 * by it loses the decision it was at: what is settled is on record, and a new start goes on from there.
 */
export const UNWATCHED_WORK_MS = 4 * LONGEST_SOLVE_MS;
/** The memory a preflop solve is let have: 1.7 times what is estimated (DESIGN §11.9, §12.5). It is checked against the limit before
 * the start, and it is an estimate, not a bound on the child's RSS. The estimate counts what building the model let go of as still
 * held after the build (#498 PR-B2a: measured on macOS); with it B1's 57 runs through the service and the child and 20 more measured
 * at most 1.39 times the estimate, so 1.7 leaves 15% over that (B1's factor 2 on the estimate without it was passed by up to 2.19). */
export const PREFLOP_ALLOWANCE = 1.7;
// Solver errors as the lab's client errors.
// What the lab's solves may take of this machine at most, in bytes, beside a large-field computation (design 15.4): the larger of
// the CFR solve's budget (the lab's own, `memory()`, which a start passes unless a flop solve is asked to take a larger share of
// the machine: that share is the user's choice, and is not counted) and a push/fold thread's whole share (heap bound with its
// young generation, and the typed arrays outside the heap), plus the all-in tables a push/fold request reads and checks before it
// lets go of a live solve (they are read whole, whichever solve is live).
const MIB = 1024 * 1024;
const PUSHFOLD_WORKER_BYTES = (LAB_MEMORY_BOUNDS_MB.independent.heap * PUSHFOLD_LIMITS.headroom + PUSHFOLD_LIMITS.youngMb + LAB_MEMORY_BOUNDS_MB.independent.external) * MIB;
const PUSHFOLD_TABLE_BYTES = [2, 3].reduce((sum, table) => sum + HEADER_BYTES + tableSpec(table).cells * tableSpec(table).recordBytes, 0);
/** What the lab's other solves may take, in bytes, beside a large-field computation: the larger of a CFR solve's budget and the push/fold worker, and the push/fold tables a check reads. */
export const icmReservedBytes = (cfrBytes) => Math.max(cfrBytes, PUSHFOLD_WORKER_BYTES) + PUSHFOLD_TABLE_BYTES;

const SOLVER_CODES = Object.freeze({
  SOLVER_SPEC_INVALID: 'LAB_SPEC_INVALID', SOLVER_LINE_INVALID: 'LAB_SPEC_INVALID', SOLVER_PATH_INVALID: 'LAB_SPEC_INVALID',
  SOLVER_RANGE_EMPTY: 'LAB_RANGE_EMPTY', SOLVER_TOO_LARGE: 'LAB_TOO_LARGE',
  // (a finished preflop result that is not of its request's tree, #498 PR-C3: a fault of ours)
  PREFLOP_INTERNAL: 'LAB_FAILED',
});
const RANKS = '23456789TJQKA';
const SUITS = 'shdc';

function coded(code, message) {
  const error = new Error(message ?? code);
  error.code = code;
  return error;
}
// A refusal that says which rule it is about (`reason`), and the numbers of that rule.
const reasoned = (code, reason, more = {}) => Object.assign(coded(code, reason), { reason, ...more });
function translate(error) {
  if (typeof error?.code === 'string' && Object.hasOwn(SOLVER_CODES, error.code)) {
    return Object.assign(coded(SOLVER_CODES[error.code], error.message), typeof error.reason === 'string' ? { reason: error.reason } : {});
  }
  return error;
}

// A solve against a bot (#487): which persona of the catalog plays which side of the spot, by its name (no seat of a live
// game). Absent (null), it is a solve as main's.
function readExploit(exploit) {
  if (exploit === null) return null;
  if (Object.keys(exploit).sort().join() !== 'policyId,side' || !EXPLOIT_POLICY_IDS.includes(exploit.policyId) || (exploit.side !== 0 && exploit.side !== 1)) {
    throw reasoned('LAB_SPEC_INVALID', 'exploit');
  }
  return exploit;
}
const sameBot = (bot, exploit) => (bot === null ? exploit === null : exploit !== null && bot.policyId === exploit.policyId && bot.side === exploit.side);
// What a solve against a bot says it locked: how many decisions, and a digest (training/solver/exploit.js), or null. (The
// count is always compared with the service's own.)
const lockedOf = (value) => (value != null && Object.keys(value).sort().join() === 'hash,nodes' && /^[0-9a-f]{64}$/.test(value.hash) ? value : null);
// What the progress of a solve against a bot says: the fields a solve's progress has always had, of the forms they have, and
// what the service itself knows of the bot. Nothing else the solver's status carries leaves with it (its locked strategies
// and their values are content: they pass the gate with a content answer only).
// The observed tendencies (#487 PR-C): how many seats one request may pool, the host's own seat (never counted), how many
// hands of a game are looked through for one whose replay names its seats, and what a game's id looks like.
const TENDENCY_SEATS = 20;
const HOST_SEAT = 'user';
const TENDENCY_ROSTER_HANDS = 500;
// The most the replay library reads for one hand of a game (tools/replay-library.js: its state, 2 MiB at most, and the hand's
// record, 256 KiB at most): what the roster of each game a tendency is counted from holds of the request's budget.
export const ROSTER_READ_BYTES = 2 * 1024 * 1024 + 256 * 1024;
const GAME_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PROGRESS_FIELDS = ['iteration', 'revision', 'target', 'running', 'stopped', 'exploitabilityBb', 'exploitabilityShare', 'measuredAt', 'converged', 'elapsedMs', 'decisions'];
const BOT_PHASES = ['convert', 'solve', 'done'];
function toldOf(status) {
  const told = {};
  for (const key of PROGRESS_FIELDS) {
    const value = status?.[key];
    if (value === null || ['number', 'boolean', 'string'].includes(typeof value)) told[key] = value;
  }
  const { hands } = status ?? {};
  if (Array.isArray(hands) && hands.length === 2 && hands.every(Number.isSafeInteger)) told.hands = [...hands];
  return told;
}
function botStatus(status, bot) {
  const phase = status?.exploit?.phase;
  return { ...toldOf(status), exploit: { policyId: bot.policyId, side: bot.side, seeds: bot.seeds, phase: BOT_PHASES.includes(phase) ? phase : null } };
}
// What the progress of a solve with locks set by hand says (#487 PR-C): the same fields, and what the service itself knows of
// its locks: the decisions they are at (places on the tree the user picked) and how many. Their frequencies and strategies
// are not said; nothing else the solver's status carries leaves with it. Of one that failed, nothing it measured either: a
// revision it measured may never have become one to read (cd3) — what is left is where it stood and when.
const MEASURED_FIELDS = ['exploitabilityBb', 'exploitabilityShare', 'measuredAt', 'converged'];
function lockStatus(status, locks, failed) {
  const told = toldOf(status);
  if (failed) for (const key of MEASURED_FIELDS) delete told[key];
  return { ...told, locks: { paths: structuredClone(locks.paths), nodes: locks.nodes } };
}

// Why a solve is not started, with the numbers that rests on (three players: training/solver/threeway-limits.js admitThreeway).
function unfit({ reason = 'memory', bytes, limit, hands, mostHands, solveMs, limitMs, solveBound }) {
  const more = { memory: { needed: bytes, limit }, 'threeway-time': { hands, mostHands, solveMs, limitMs, solveBound } };
  return reasoned('LAB_TOO_LARGE', reason, more[reason]);
}
// What the progress of a solve of three players says: what its solver said last, and once it failed nothing of what it found.
const THREEWAY_FOUND = ['gains', 'gainShares', 'maxGainShare', 'measuredAt', 'converged'];
const THREEWAY_STOPS = [null, 'goal', 'target', 'stopped', 'deadline', 'failed'];
// What a refusal of its solver that says nothing of the solve gives as its code: there is no such thing to be had of it, or not now.
const THREEWAY_REFUSALS = new Set([...Object.keys(SOLVER_CODES), 'LAB_SPEC_INVALID', 'LAB_NOT_FOUND', 'LAB_NOT_READY', 'LAB_STALE', 'LAB_BUSY']);
const isCount = (value) => Number.isSafeInteger(value) && value >= 0;
const isRecord = (value) => value !== null && typeof value === 'object';
// (Each by its place: a place left empty is passed over by `every`.)
const threeNumbers = (list) => Array.isArray(list) && list.length === 3 && [0, 1, 2].every((p) => Number.isFinite(list[p]));
/**
 * What the service knows of a solve of three players without its solver, from the spot (threeway-spot.js): what the starting pot
 * is worth to each player (`worth`: what a gain is a share of), and what every status of the solve says besides.
 */
function threewayFacts(spot) {
  const model = threewayModel(spot);
  const worth = [0, 1, 2].map((p) => model.potValue(p));
  return { worth, approximate: spot.approximate, icm: spot.utility === null ? {} : { icm: { potValues: worth } },
    size: { decisions: spot.layout.decisionInstances, hands: spot.hands.map((h) => h.c1.length) } };
}
/**
 * What a solver of three players says of its solve (tools/lab-solver-job.js threewayStatus): one with the fields such a
 * status has and no other, or null when no solver of this spot could say it. `last`: what it said before (null: its first word).
 * Its own words are how far it is, why it stopped and what each player could gain; everything else follows from these and from
 * the spot (threewayFacts), is worked out here, and has to be what it said.
 * It runs until something stopped it, and an iteration only grows, and only while it runs. What was found is there until the
 * solve is lost, and one that stands was measured as it came to stand, unless it has yet to iterate.
 */
function threewayStatus(status, last, { worth, approximate, icm, size }) {
  if (!isRecord(status)) return null;
  const { iteration, target, running, stopped, gains, measuredAt, elapsedMs } = status;
  if (![iteration, target].every(isCount) || running !== (stopped === null) || !THREEWAY_STOPS.includes(stopped) || !Number.isFinite(elapsedMs)) return null;
  const stood = last?.iteration ?? 0;
  if (last?.running ? iteration < stood : iteration !== stood) return null;
  let found = {};
  if (THREEWAY_FOUND.some((key) => Object.hasOwn(status, key))) {
    if (stopped === 'failed') return null;
    if (running ? measuredAt !== null && !(Number.isSafeInteger(measuredAt) && measuredAt >= 1 && measuredAt <= iteration) : measuredAt !== (iteration || null)) return null;
    if (measuredAt !== null && !threeNumbers(gains)) return null;
    const gainShares = measuredAt === null ? null : gains.map((gain, p) => gain / worth[p]);
    // (The pot may be worth next to nothing to a player: a gain that is a number may have a share that is none.)
    if (gainShares !== null && !threeNumbers(gainShares)) return null;
    const maxGainShare = gainShares === null ? null : Math.max(...gainShares);
    // (Whether that is little enough is said of the strategies it has now, not of earlier ones.)
    found = { gains: gainShares === null ? null : gains, gainShares, maxGainShare, measuredAt, converged: measuredAt === iteration ? maxGainShare <= CONVERGED_SHARE : null };
  } else if (!running && stopped !== 'failed') return null;
  const told = { players: 3, iteration, revision: iteration, target, running, stopped, ...found, approximate, ...icm, elapsedMs, ...size };
  return Object.keys(told).every((key) => isDeepStrictEqual(status[key], told[key])) ? told : null;
}
// The one event such a status is told with.
const threewayEvent = ({ running, stopped }) => (running ? 'progress' : stopped === 'failed' ? 'failed' : 'done');
function threewayProgress(status, failed) {
  const told = { players: 3, ...structuredClone(status) };
  if (failed) for (const key of THREEWAY_FOUND) delete told[key];
  return told;
}

// What the service keeps of a spot is its own: a caller of these methods in the same process (a test, a host) that
// changes what it was handed changes nothing kept here, and what is kept is never what is handed out.
function frozenCopy(value) {
  const freeze = (item) => {
    if (item !== null && typeof item === 'object') { for (const inner of Object.values(item)) freeze(inner); Object.freeze(item); }
    return item;
  };
  return freeze(structuredClone(value));
}
const handed = (value) => structuredClone(value);

// The ranges of an edit (`count`: one of each player) as plain objects of their own, read without running anything the caller put in them:
// an index or a weight that is an accessor is refused, not called (what was checked is then what is used). Over
// HTTP the body is parsed JSON and this changes nothing.
function editedRanges(ranges, count) {
  // (Reading a same-process object can itself throw — a revoked proxy, a proxy that lists a key twice, a trap that
  // throws anything at all: refused too. What was thrown is not looked at; every refusal of `readRanges` is this one.)
  try { return readRanges(ranges, count); } catch { throw coded('LAB_SPEC_INVALID', 'ranges'); }
}
// The fields of an editor request, read the same way: as data, without running anything the caller put in it.
function requestFields(input, names) {
  // A proxy is refused before anything of it is looked at (a descriptor it hands back can run code of its own), a
  // callable one too.
  if (types.isProxy(input)) throw coded('LAB_SPEC_INVALID', 'request');
  if (input === null || typeof input !== 'object') return {};
  try {
    return Object.fromEntries(names.map((name) => {
      const own = Object.getOwnPropertyDescriptor(input, name);
      if (own && !Object.hasOwn(own, 'value')) throw new Error('accessor');
      return [name, own?.value];
    }));
  } catch { throw coded('LAB_SPEC_INVALID', 'request'); }
}
function readRanges(ranges, count) {
  const refused = () => coded('LAB_SPEC_INVALID', 'ranges');
  // A proxy is refused outright (it can report any shape it likes; the HTTP route never makes one), the pair and each
  // range alike. (types.isProxy runs no trap.)
  if (types.isProxy(ranges) || !Array.isArray(ranges)) throw refused();
  // Its length read as data too, and nothing past the last slot.
  const length = Object.getOwnPropertyDescriptor(ranges, 'length');
  if (!length || !Object.hasOwn(length, 'value') || length.value !== count || Object.getOwnPropertyDescriptor(ranges, count) !== undefined) throw refused();
  return Array.from({ length: count }, (_, index) => {
    const slot = Object.getOwnPropertyDescriptor(ranges, index);
    if (!slot || !Object.hasOwn(slot, 'value')) throw refused();
    const map = slot.value;
    if (map === null || typeof map !== 'object' || types.isProxy(map) || Array.isArray(map)) throw refused();
    const proto = Object.getPrototypeOf(map);
    if (proto !== Object.prototype && proto !== null) throw refused();
    const entries = [];
    for (const key of Reflect.ownKeys(map)) {
      const own = Object.getOwnPropertyDescriptor(map, key);
      if (typeof key !== 'string' || !own || !own.enumerable || !Object.hasOwn(own, 'value')) throw refused();
      entries.push([key, own.value]);
    }
    // An own "__proto__" key stays an own key here, and the range check refuses it as no hand class.
    return Object.fromEntries(entries);
  });
}
// Two normalized ranges (class order, zeros dropped) hold the same weights.
function sameRange(a, b) {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((cls) => Object.hasOwn(b, cls) && a[cls] === b[cls]);
}

/**
 * createLabService({ storeDir, readHand, readGame, replays, proof })
 *   readHand(gameId, handNo)  the replay library's hand DTO (or absent: played hands are not offered)
 *   readGame(gameId, { signal })  the replay library's readReportGame (or absent: no tournament is analysed)
 *   readTerms(gameId)             the replay library's readTournamentTerms (goes with readGame; without it a played hand is solved in chips)
 *   replays()                 the replay library itself (tools/replay-library.js; absent like readHand): an opponent seat's
 *                             observed tendencies read whole games of it (#487 PR-C)
 *   proof()                   proves, at once (no promise), that the service still owns its store; called inside
 *                             the gate at every release, with the drill lock held
 * The remaining options are seams for tests (`preset` makes a preset spot, as training/solver/presets.js does;
 * `digestOf(spec)` is a spot's digest, training/solver/spot.js specDigest, made before the gate; `yieldTurn()`
 * resolves once the listener has had its turn; `threads({ signal })` (a number, or a promise of one,
 * asked once as the service is made and aborted as it closes), `memory(total, share)` and `playing()` are what a solve may
 * take of the machine, tools/solver-resources.js; `maxThreads` is the most threads a request may name, `totalMemory()` the
 * machine's memory). `icmSlot` is the large-field slot (a double), `icmMachine` the machine it is told of (`physical()`,
 * `constrained()` in bytes). `gainTarget` is the gain a preflop solve stops at (not taken over HTTP; a measurement gives
 * another), `preflopCacheDir` the folder of the preflop result cache (tools/preflop-cache.js; tests give their own),
 * `monotonic()` the clock a preflop solve's deadline is counted on and `preflopTableStatus(options)` what a preflop start reads of
 * the all-in tables before it reckons what it is let have (tools/pushfold-tables.js pushFoldTablesStatus), `makeAdmission(question)`
 * the thread that reckons it (tools/lab-preflop-admission.js), `loadPreflopTables(options)` its reading of them and `factorsPin(key)` the
 * SHA-256 of the factors of that key (training/preflop-solver/factors.js FACTORS_PINS). `current()` is the
 * store's current game, as engine/session-catalog.js resolveCurrentSession says it.
 * `library` is the precomputed library (#577), when there is one: { store (tools/library-store.js), codeSame() (tools/library-code.js) }.
 *
 * Every method that returns content takes `send(payload)`: it is called once, inside the drill lock, after the
 * measurement-run check and the chart-view record. Nothing is returned before that call.
 *
 * Everything said about a flop is said that way, its solve's progress and every refusal too (`say`, below), so `solve`,
 * `status` and `stop` take `send` as well. `send.refuse(error)`, when there is one, is called with a refusal inside the
 * lock; the method throws it as well.
 */
export function createLabService({ storeDir, readHand = null, readGame = null, readTerms = null, replays = null, proof = () => {}, chart = labChart, gate = labGate,
  createWorker = startLabSolver, threads = lookUpSolverThreads, memory = solverMemory, playing = () => gameRunning(storeDir),
  maxThreads = os.availableParallelism(), totalMemory = os.totalmem, pushFold = null, pushFoldTablesDir = undefined, icmSlot = null, icmMachine = {},
  now = Date.now, limits = LAB_LIMITS, dealSeed = () => null, preset = presetSpot, digestOf = specDigest,
  yieldTurn = () => new Promise((resolve) => { setImmediate(resolve); }), trainerLimits = TRAINER_LIMITS,
  gainTarget = DEFAULT_GAIN_TARGET, preflopCacheDir = undefined, monotonic = () => performance.now(), preflopTableStatus = pushFoldTablesStatus,
  makeAnalysisThread = startAnalysisWorker, makeAdmission = startAdmission, loadPreflopTables = loadVerifiedPushFoldTables, factorsPin = (key) => FACTORS_PINS[key], current = () => resolveCurrentSession(storeDir), library = null } = {}) {
  const spots = new Map();      // spotId -> { spec, digest, context, hero, spotKeys, defaults }, frozen copies
  const seen = new Map();       // spotKey -> { ledgerAt, fileAt, session } of this service's last chart-view record
  let solve = null;             // the one live solve
  // The push/fold solve lives beside it, in a thread of this process: one solve of either kind at a time (below).
  const pf = pushFold ?? createPushFoldLab({ tablesDir: pushFoldTablesDir });
  // The large-field ICM and game-simulation computations (#472): a slot of their own, never the solve slot (tools/lab-icm-slot.js).
  const icmWork = icmSlot ?? createIcmSlot({ reserved: () => icmReservedBytes(memory()), ...icmMachine });
  let chain = Promise.resolve();
  let closed = false;
  let idle = null;
  let queued = 0;
  let closing = null;
  let lastWasFlop = false;      // whether the last postflop solve that lived was a flop's (a push/fold solve is none)
  // The preflop solve (#498 PR-B1) has a place of its own: the live one (starting, running or finishing), never one that is over.
  // What is over is a record (the last few, by id) and, when it was done, a result kept by its spec hash (and in the cache).
  let pre = null;
  const preRecords = new Map();
  const preKept = new Map();
  const preLimits = limits.preflop ?? LAB_LIMITS.preflop;
  // What a preflop start is let have, being reckoned (#614): the one under way, and any whose thread was not seen to end.
  const admissions = new Set();
  const threeLimits = limits.threeway ?? LAB_LIMITS.threeway;
  // The analysis of a finished tournament (#545): the live run, which holds the place from its first decision to its last, and
  // a record of the last one that is over. Its push/fold solves have a slot of their own, made when the first one comes.
  let run = null;
  let lastRun = null;
  let analysisPf = null;
  let pushFoldOver = () => {};
  const reading = new AbortController();
  const pause = (ms) => new Promise((resolve) => { const timer = setTimeout(resolve, ms); timer.unref?.(); });

  const chartOf = (spotKey) => chart(spotKey);
  const trainerRoot = path.join(storeDir, '.training');
  const id = () => randomBytes(12).toString('hex');
  const idOf = (spec) => (ofThree(spec) ? `${THREEWAY_MARK}${id()}` : spec.street === 'flop' ? `${FLOP_MARK}${id()}` : id());
  const open = () => { if (closed) throw coded('LAB_NOT_FOUND', 'the lab is closed'); };

  // Failures of the store on the way out (a write that did not happen) under one name the page can word.
  const PASSED = /^(GRID_LOCKED|STUDY_BUSY|LOCKED|LAB_[A-Z_]+|CLIENT_GONE|UNSUPPORTED_SPOT|STUDY_[A-Z_]+|NOT_FOUND)$/;
  /**
   * The way out for content derived from the charts behind `spotKeys`: the store is still ours, no measurement run
   * is open, the views are on record, and `send` runs before the drill lock is released. `still()` throws when
   * what was computed is no longer what the caller asked about; it runs before anything is written.
   */
  function release(spotKeys, send, still = () => {}) {
    return patient(() => pass(spotKeys, send, still));
  }
  // Somebody holds the drill lock right now, or the service cannot read its own files for a moment (its proof says LOCKED too,
  // #586). The gate does not wait for either (that would stall this listener): the request waits here instead, on a timer,
  // and tries again.
  async function patient(run) {
    for (let attempt = 0; ; attempt += 1) {
      try { return await run(); } catch (error) {
        if (error?.code !== 'LOCKED' || attempt >= limits.lockRetries) throw error;
        await pause(limits.lockRetryMs);
        open();
      }
    }
  }
  // One try at the way out. The store is proved to be ours inside the gate, with the drill lock in hand, on the same
  // call stack as the record and the hand-over: nothing, not even a microtask, runs between the proof and the write.
  // The proof must therefore answer at once (the study service's does); one that answers later cannot be used here.
  async function pass(spotKeys, send, still) {
    open();
    let unproven = null;
    // How long the drill lock is held for one release, from the moment it is in hand (the drill session is read
    // inside), and how much of it is the ownership proof (on Windows the proof is PowerShell children). Kept as a
    // platform diagnostic only (#361): nothing reads it back. It is written once the lock is released (the hold
    // includes the release, unless the release is left for later, #362), so after the answer has gone out.
    let lockedAt = null;
    let proofMs = null;
    try {
      await gate(storeDir, {
        entered: () => { lockedAt = performance.now(); },
        clock: () => new Date(now()).toISOString(),
        check() {
          open();
          if (send.gone?.()) throw coded('CLIENT_GONE', 'nobody is waiting for the answer');
          let refusal = null;
          try { still(); } catch (error) { if (!send.refuse) throw error; refusal = error; }
          const proving = performance.now();
          try {
            const proved = proof();
            if (typeof proved?.then === 'function') { proved.then(() => {}, () => {}); throw coded('LAB_FAILED', 'the ownership proof must answer at once'); }
          } catch (error) { unproven = error; throw error; }
          finally { proofMs = performance.now() - proving; }
          // A refusal of a flop's is written here, before anything is on record: there is nothing shown to record.
          if (refusal) { send.refuse(refusal); throw refusal; }
        },
        plan(session, at) {
          const ms = Date.parse(at);
          const ledger = [];
          const file = [];
          for (const key of spotKeys) {
            const last = seen.get(key);
            if (!last || last.session !== session || ms - last.ledgerAt >= limits.ledgerEveryMs) ledger.push(key);
            else if (ms - last.fileAt >= limits.recentEveryMs) file.push(key);
          }
          return { ledger, file, session };
        },
        // Only a completed record counts: a write that failed is tried again by the next release, and a release
        // that fails after the record does not make the next one write the ledger twice.
        recorded(wanted, at) {
          const ms = Date.parse(at);
          for (const key of wanted.ledger) seen.set(key, { ledgerAt: ms, fileAt: ms, session: wanted.session });
          for (const key of wanted.file) seen.set(key, { ...seen.get(key), fileAt: ms });
        },
        deliver: send,
      });
      recordDiagnosticEvent('lab-gate', { heldMs: Math.round(performance.now() - lockedAt), proofMs: Math.round(proofMs), keys: spotKeys.length,
        ...(typeof send.trainerMs === 'number' ? { trainerMs: Math.round(send.trainerMs), trainerCpuMs: send.trainerCpuMs === null ? null : Math.round(send.trainerCpuMs),
          trainerSteps: Object.fromEntries(Object.entries(send.trainerSteps).map(([name, ms]) => [name, Math.round(ms)])) } : {}) });
    } catch (error) {
      // A failed proof is reported as what it is, whatever its code.
      if (error === unproven) isSaid(error);
      if (error === unproven || (typeof error?.code === 'string' && PASSED.test(error.code))) throw error;
      throw coded('LAB_RECORD_FAILED', 'the chart view could not be recorded');
    }
  }

  // What was computed from a push/fold solve leaves only while that solve is the live one.
  const pushingStill = (entry) => () => { if (pf.live() !== entry || entry.retired) throw coded('LAB_NOT_FOUND', 'the solve was replaced'); };
  // The hand-over the gate calls, keeping the caller's "is anybody still there" test.
  // One large-field computation, and the way out of its answer (or of a refusal that carries counts, gated the same). The
  // library's batch leaves it the machine: its child is seen to have ended first.
  const computed = (...given) => (guest ? guest.beside(() => shelf.wanted(), () => compute(...given)) : compute(...given));
  async function compute(kind, request, send, name) {
    let done;
    try { done = await icmWork.run(kind, request, { gone: send?.gone }); } catch (error) {
      // What the simulation says of the input itself (a stack outside the model, a history not reached) is derived from the
      // request alone, not from a chart; it leaves as a refusal, through the same gate, so a locked store shows nothing of it.
      if (error?.code === 'LAB_FGS_UNREACHED' || error?.code === 'LAB_FGS_OUT_OF_RANGE') {
        const detail = error.code === 'LAB_FGS_UNREACHED' ? { accepted: error.accepted, attempts: error.attempts } : null;
        const refuse = typeof send?.refuse === 'function' ? send.refuse : null;
        // Through the gate either way; a caller that cannot take a refusal gets the code alone, never the counts.
        await release([], handing(send, () => { if (refuse) refuse(422, { code: error.code, ...(detail ? { detail } : {}) }); }));
        if (refuse) return { refused: error.code };
        throw coded(error.code, 'the input is refused');
      }
      throw error;
    }
    // A client that hung up gets nothing.
    if (done === null) throw coded('CLIENT_GONE', 'nobody is waiting for the answer');
    const payload = { [name]: { kind, ...done.result } };
    await release([], handing(send, () => send(payload)));
    return payload;
  }
  const handing = (send, run) => Object.assign(run, { gone: send?.gone });

  // ---- what is said about a flop ------------------------------------------------------------------------------
  // While a measurement run is open, everything said about a flop spot or its solve is GRID_LOCKED: how far a solve got,
  // whether it converged, how many hands there are and whether it fits in memory all come from the ranges, and so does
  // the difference between one refusal and another. So there is one way out for all of it. It is decided where it is
  // written: inside the drill lock, right after the gate was seen open, from the solve as it stands then.
  // Four answers are not of this kind, for they are decided before any spot or solve is looked at, and are the same whatever
  // a request names: LOCKED (the drill lock was not to be had, so whether a run is open is not known; or the service
  // cannot read its own files for a moment, #586, which is found once no run is open), STUDY_BUSY (the
  // drill's state cannot be read, or the gate cannot be passed at all: `say`), a refused authorization (with it the
  // service's own: the proof that the store is still its), and a body that cannot be read.
  // Whether a request is about a flop, its id says (`namesFlop`): of the spot or solve it is about, or of the solve whose place
  // it asks for (`replace`). An id anywhere else in a request has no meaning, and the route refuses it (tools/drill-server.js).
  // Refusals that were given inside the gate, or by it: they are not said a second time.
  const said = new WeakSet();
  const isSaid = (error) => { if (error !== null && typeof error === 'object') said.add(error); return error; };
  // What the gate itself answers. Anything else it throws is work of its own that failed (its lock could not be made or let
  // go of, a view could not be recorded): not an answer, for whether a run is open was not asked, or not in that hold.
  const VERDICTS = new Set(['GRID_LOCKED', 'STUDY_BUSY', 'LOCKED', 'CLIENT_GONE']);
  async function gated(spotKeys, deliver, still) {
    try { await release(spotKeys, deliver, still); } catch (error) { throw VERDICTS.has(error?.code) ? isSaid(error) : error; }
  }
  // (`written`: whether the answer is out. `speak` false: nothing is to be said yet but a refusal, `passes` below.)
  async function sayOnce(spotKeys, send, make, still, speak = true) {
    let payload;
    let refusal = null;
    let written = false;
    const refuseIt = (error) => { refusal = error; send?.refuse?.(error); written = true; };
    try {
      await gated(spotKeys, Object.assign((at) => {
        try { payload = make(at); } catch (error) { refuseIt(translate(error)); return; }
        if (speak) { send?.(payload); written = true; }
      }, { gone: send?.gone, refuse: refuseIt }), still);
    } catch (error) { throw written ? isSaid(error) : error; }
    if (refusal) throw isSaid(refusal);
    return payload;
  }
  /**
   * Says what `make` returns inside the gate, or the refusal it throws there. `still` throws a refusal too, before the
   * views of `spotKeys` go on record (`make` throws none when there are any to record). What the gate failed at is said in
   * a second hold, for it is an answer like any other; when that fails as well, whether a run is open cannot be known:
   * that is STUDY_BUSY.
   */
  async function say(spotKeys, send, make, still, speak) {
    try { return await sayOnce(spotKeys, send, make, still, speak); } catch (error) {
      if (said.has(error)) throw error;
      try { return await sayOnce([], send, () => { still?.(); throw error; }); } catch (last) {
        throw said.has(last) ? last : isSaid(coded('STUDY_BUSY', 'the gate could not be passed'));
      }
    }
  }
  // A refusal found on the way. `judge` looks at the solve once more, inside the gate: what became of it since is what is
  // said, not what was found.
  const refuse = (send, error, judge = () => {}) => say([], send, () => { judge(); throw error; });
  // Asks the gate before something is done of which the answer comes later. What keeps it from being done, the gate, its own
  // failure or what `judge` throws in there, is said like any other refusal; that nothing does is no answer yet.
  const passes = (send, judge) => say([], send, judge, undefined, false);

  // `defaults` are the ranges a preset spot was made with: what the range editor starts from and goes back to, kept
  // through every edit of it. A spot of a played hand has none (it is not edited).
  function keep(entry) {
    const spotId = idOf(entry.spec);
    spots.set(spotId, Object.freeze({ spec: frozenCopy(entry.spec), digest: entry.digest, context: frozenCopy(entry.context), hero: frozenCopy(entry.hero),
      spotKeys: Object.freeze([...entry.spotKeys]), defaults: entry.defaults ? frozenCopy(entry.defaults) : null }));
    while (spots.size > limits.spots) spots.delete(spots.keys().next().value);
    return spotId;
  }
  function spotOf(spotId) {
    const entry = typeof spotId === 'string' ? spots.get(spotId) : undefined;
    if (!entry) throw coded('LAB_NOT_FOUND', 'unknown spot');
    return entry;
  }
  // The live solve's own spot is always known, however many spots were made since.
  const spotFor = (spotId) => (solve && !solve.retired && solve.spotId === spotId ? solve.entry : spotOf(spotId));
  // What a solve of a street may take: the flop has limits of its own.
  const boundsOf = (street) => (street === 'flop' ? limits.flop
    : { deadlineMs: limits.deadlineMs, defaultIterations: limits.defaultIterations[street], maxIterations: limits.maxIterations, replyMs: limits.replyMs, runGraceMs: limits.runGraceMs });
  // What a solve of three players may take. Its reads are the longest where a game leaves it one thread: the iteration under way,
  // the measurement after it (2.81 iterations) and one read, which takes less than an iteration, are under 5 iterations. A
  // question's time runs from when it is sent, and one is sent at a time (`longRead`).
  function threewayBounds(spot) {
    const roundTripMs = threewayRoundTripMs(spot);
    return { deadlineMs: THREEWAY_DEADLINES[spot.street], ...threeLimits, replyMs: roundTripMs, runGraceMs: roundTripMs };
  }
  const threadsNow = () => workers ?? solverThreads();
  // What a request asks of the machine for a flop solve (null: what the lab takes by itself). Another street is asked nothing.
  function settingsOf(flop, { threads: count = null, memoryShare = null }) {
    if (!flop && (count !== null || memoryShare !== null)) throw reasoned('LAB_SPEC_INVALID', 'flop-option');
    if (count !== null && !(Number.isInteger(count) && count >= 1 && count <= maxThreads)) throw coded('LAB_SPEC_INVALID', 'threads');
    if (memoryShare !== null && !isMemoryShare(memoryShare)) throw coded('LAB_SPEC_INVALID', 'memory share');
    return { threads: count, memoryShare };
  }
  // What a flop solve gets of what was asked: the threads are at most those asked for (none named: the most that may be),
  // those there are, and those that fit. (Three players: `reason` is why it does not start. A flop of three waits for a game to
  // end, and one that died and left its lock behind is a game here too: `gameRunning`.)
  function admit(spec, kernelSpot, settings) {
    const given = { threads: Math.min(settings.threads ?? maxThreads, threadsNow()), limit: memory(totalMemory(), settings.memoryShare) };
    return ofThree(spec) ? admitThreeway(kernelSpot, { ...given, playing: playing() }) : admitFlop(kernelSpot, given);
  }
  const kernelSpotOf = (spec) => (ofThree(spec) ? prepareThreewaySpot(spec) : prepareKernelSpot(spec, { maxBytes: Infinity }));
  /** What a solve of a spot takes and may take, and about how long one iteration of a flop's lasts. */
  function estimateOf({ spec, context }, kernelSpot, settings) {
    if (ofThree(spec)) return { players: 3, street: spec.street, ...admit(spec, kernelSpot, settings) };
    const flop = spec.street === 'flop';
    // (A played flop decision's spot has its line: what it is, its own templates say, by the depth the hand started with.)
    const { actions, maxActions } = !flop ? { actions: null, maxActions: null }
      : context.origin === 'replay' ? kernelShape(kernelSpot, context.ranges.depthBb)
        : flopShape({ pot: spec.pot, stack: spec.stack, tree: spec.tree, depth: context.depth });
    const { cells } = kernelSpot.layout;
    const { fits, threads: count, bytes, limit, hot } = flop ? admit(spec, kernelSpot, settings) : admitLab(kernelSpot, { threads: threadsNow(), limit: memory() });
    // (How long an iteration lasts was measured in chips: a tournament spot's has its own terminals and no lanes, and is
    // said as a multiple of it, a rougher number: perIterationMs.)
    return { street: spec.street, actions, maxActions, cells, bytes, limit, threads: count, fits,
      perIterationMs: flop ? perIterationMs(cells, count, spec.utility === undefined ? 'chip' : 'icm', hot) : null };
  }

  // (`solved`, #498 PR-C3: a preset spot whose ranges come from a finished preflop solve. An edit of it keeps saying so.)
  // A preset spot as it is made, whatever its ranges come from: its normal form, its digest (made before the gate: a spot whose digest cannot be made
  // is refused before any chart view is recorded for it), and of a flop's, made only when the lab solves its tree, what a solve of it is made on.
  function presetParts(made) {
    const spec = normalizeSpec(made.spec);
    const digest = digestOf(spec);
    if (spec.street !== 'flop') return { made, spec, digest, kernelSpot: null };
    const { depth } = made.context;
    const { actions, maxActions, taken } = flopShape({ pot: spec.pot, stack: spec.stack, tree: spec.tree, depth });
    if (!taken) throw reasoned('LAB_TOO_LARGE', 'shape', { actions, maxActions, depth });
    return { made, spec, digest, kernelSpot: kernelSpotOf(spec) };
  }
  // It is kept, and this is what is said of it (inside the gate).
  function presetSaid({ made, spec, digest, kernelSpot }) {
    const estimate = kernelSpot === null ? {} : { estimate: estimateOf({ spec, context: made.context }, kernelSpot, settingsOf(true, {})) };
    return { spotId: keep({ spec, digest, context: made.context, hero: null, spotKeys: made.spotKeys, defaults: spec.ranges }), spec: handed(spec), context: handed(made.context), ...estimate };
  }

  const editable = (entry) => entry.hero === null && (entry.context?.origin === 'preset' || entry.context?.origin === 'solved') && entry.defaults !== null;
  // Whether the trainer record can say what a question was about: a spot of no played hand, of 100 big blinds, with no
  // ante and in chips. A row has no field for the rest (tools/lab-trainer-log.js trainerRow), so another spot's questions
  // are graded (`grade`) and not recorded: they carry no id (#445; the record of them is the page's next step).
  // (Nor of one whose ranges are not the chart's: `charted`.)
  const charted = (entry) => entry.context?.origin === 'preset';
  const recordable = (entry) => entry.hero === null && charted(entry) && entry.spec.utility === undefined && entry.context?.ante === undefined
    && entry.context?.depth === undefined;
  /**
   * What a solve against a bot asks of the solver, counted before the live solve is touched (design 3.7): a preset spot of
   * the turn or the river in chips, of 100 big blinds and no ante, with the ranges it was made with (the policy reads its
   * own view of the hand, not an edit of the ranges), whose conversion asks the policy no more than the limit. What is
   * kept: the request the solver is sent, its digest, and how many of the bot's decisions it is to lock. (A flop is
   * refused on its own way, `solveFlop`; a played hand's spot is not `recordable`: it has a hero.)
   */
  function botOf(entry, exploit) {
    const { spec, context } = entry;
    if (!recordable(entry) || context.edited?.some((one) => one)) throw reasoned('LAB_SPEC_INVALID', 'exploit-spot');
    const prepared = prepareSpot(spec);
    const { seeds, blocks } = seedPlan(spec.street);
    try { checkPolicyCalls(policyCalls(prepared, exploit.side, seeds)); } catch { throw reasoned('LAB_TOO_LARGE', 'policy-calls'); }
    const request = { policyId: exploit.policyId, side: exploit.side, seeds, blocks, replay: replayOf(context) };
    const nodes = prepared.tree.decisions.filter((node) => node.player === exploit.side).length;
    return Object.freeze({ policyId: exploit.policyId, side: exploit.side, seeds, nodes, request: frozenCopy(request), hash: exploitRequestHash(request) });
  }
  /**
   * Whether a solve against a bot fits in memory in each of its phases, asked as the child asks it (admitExploit, the same
   * limit; tools/lab-solver-job.js makeExploit): one that does not is refused before what is in its place goes, as a flop's
   * is, and not by the child once it has. Whether it fits does not depend on the threads (the most that fit are taken, down
   * to one), so the bytes said are those of one thread: the least it needs. The limit it was let in with is the one its start
   * sends (`maxBytes`), so that the child asks what was asked here even if the machine says another limit by then.
   */
  function fitsBot(spec, bot) {
    const limit = memory();
    const { fits, bytes } = admitExploit(prepareSpot(spec), kernelSpotOf(spec), { side: bot.side, plan: { seeds: bot.request.seeds, blocks: bot.request.blocks }, threads: 1, limit });
    if (!fits) throw reasoned('LAB_TOO_LARGE', 'memory', { needed: Math.max(bytes.convert, bytes.solve), limit });
    return limit;
  }
  // The answers kept apart (tools/lab-trainer-log.js APART_KIND, #445 PR-D): those to a question of a flop spot or of a
  // tournament spot, of no played hand. (A turn or river spot in chips of another depth or with an ante is graded and not
  // recorded, as before.)
  const recordableApart = (entry) => entry.hero === null && charted(entry) && (entry.spec.street === 'flop' || entry.spec.utility !== undefined);

  function randomBoard(count) {
    const cards = [];
    while (cards.length < count) {
      const card = `${RANKS[randomInt(13)]}${SUITS[randomInt(4)]}`;
      if (!cards.includes(card)) cards.push(card);
    }
    return cards;
  }

  // ---- the worker ------------------------------------------------------------------------------------------
  // The worker's thread is a relay to a solver child (tools/lab-solver-process.js): the solve runs in the child, and the
  // worker's port and exit carry what it says as main's solver thread did. The child does not outlive this process: one
  // that could not be confirmed gone ends at the latest when the service does, and leaves nothing behind.
  // A worker is owned from the moment it is spawned until it is known to be gone: its termination succeeded or its
  // exit was seen. Replacing a solve, the idle timer, a failure and closing the lab all wait on the same promise, so
  // two workers never run at once. A termination that fails leaves the worker owned (and nothing new is spawned);
  // the next retire tries again.
  const owned = new Set();
  function retire(entry, reason) {
    if (!entry) return Promise.resolve();
    if (!entry.retired) {
      entry.retired = true;
      clearTimeout(entry.watchdog);
      clearInterval(entry.game);
      if (entry.state !== 'done') entry.state = 'failed';
      entry.settled?.();
      for (const waiter of entry.pending.values()) { clearTimeout(waiter.timer); waiter.reject(coded(reason === 'replaced' ? 'LAB_NOT_FOUND' : 'LAB_FAILED', reason)); }
      entry.pending.clear();
    }
    if (!entry.gone) {
      // Published before it can fail, so that a failure (a throw from terminate() included) clears this very promise.
      // An exit that is seen settles it whatever terminate() does, and a termination that never answers is given up
      // on after a while: the worker then stays owned, and the next retire tries again.
      let timer = null;
      const exit = new Promise((resolve) => { entry.left = resolve; if (entry.exited) resolve(); });
      const bound = new Promise((resolve) => { timer = setTimeout(resolve, limits.terminateMs); timer.unref?.(); });
      const asked = Promise.resolve().then(() => entry.worker.terminate()).then(() => { entry.exited = true; }, () => { /* not confirmed */ });
      const going = Promise.race([asked, exit, bound]).then(() => {
        clearTimeout(timer);
        if (entry.exited) owned.delete(entry); else if (entry.gone === going) entry.gone = null;
      });
      entry.gone = going;
    }
    return entry.gone;
  }
  // Every worker this lab still owns is asked to go; throws when one of them cannot be confirmed gone (LAB_STUCK: what
  // the page says tells the user that a restart of the study service ends it, as its process's end ends the child).
  async function clearWorkers(reason) {
    await Promise.all([...owned].map((entry) => retire(entry, reason)));
    if (owned.size) throw coded('LAB_STUCK', 'a solver could not be stopped');
  }
  // ---- the precomputed library (#577) ---------------------------------------------------------------------------
  // Its batch is the lowest guest of the place for a solve: it is there only while nothing of the user's is, asked for or
  // standing, and is told to go before anything of the user's ends what is in it. Without a library nothing here is made or asked.
  const guest = library && createLibraryPlace({ owned, retire, createWorker, computing: () => icmWork.busy(),
    held: () => pf.live() !== null || pre !== null || run !== null,
    slots: () => [pf, ...(analysisPf ? [analysisPf] : [])],
    admit(spot) {
      const kernelSpot = kernelSpotOf(spot);
      return { ...admit(spot, kernelSpot, settingsOf(true, {})), decisions: kernelSpot.layout.decisionInstances, hands: kernelSpot.hands.map((hand) => hand.c1.length) };
    } });
  const shelf = library && createLibraryLab({ ...library, place: guest.place, playing, chartOf, yieldTurn,
    // As every gate judges it, but without the drill lock: the file of a session is only ever replaced whole.
    measuring() { try { judgeDrillSession(storeDir); return 'clear'; } catch (error) { return error?.code === 'GRID_LOCKED' ? 'open' : 'unknown'; } } });
  const theShelf = () => { open(); if (!shelf) throw coded('NOT_FOUND', 'no library'); return shelf; };
  // `over` lets a request in past the places for questions (a stop, one at a time: askToStop).
  function ask(entry, type, body = {}, { over = false } = {}) {
    if (entry.retired) return Promise.reject(coded('LAB_NOT_FOUND', 'the solve is gone'));
    if (entry.pending.size >= limits.pending && !over) return Promise.reject(coded('LAB_BUSY', 'too many questions are waiting for this solve'));
    const requestId = entry.next += 1;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        // A worker that does not answer is not coming back: stop it rather than wait.
        entry.failed = 'LAB_FAILED';
        void retire(entry, 'the solver stopped answering');
      }, entry.bounds.replyMs);
      timer.unref?.();
      entry.pending.set(requestId, { type, resolve, reject, timer });
      try { entry.worker.postMessage({ id: requestId, type, ...body }); } catch {
        clearTimeout(timer);
        entry.pending.delete(requestId);
        reject(coded('LAB_FAILED', 'the solver could not be reached'));
      }
    });
  }
  // A flop solve is asked to stop even while its places for questions are taken: they may wait for minutes. One request to
  // stop is out at a time, and whoever asks meanwhile waits for that one.
  // (One that was asked for before the solve was told to go on stops nothing after that: `goOn` forgets it, so that at most
  // two are out, one on either side of the request to go on.)
  function askToStop(entry) {
    if (!entry.stopping) {
      const asked = ask(entry, 'stop', {}, { over: true }).finally(() => { if (entry.stopping === asked) entry.stopping = null; });
      entry.stopping = asked;
    }
    return entry.stopping;
  }
  // The order in which flop solves were asked to go on and to stop: a request to go on that waited while a later one stopped
  // the solve does not set it going again.
  let turns = 0;
  /** A request about a flop takes its place among those to go on and to stop as it is told apart, before anything of the lab's waits (`enter`, `stop`). */
  const arrive = (send) => { send.turn ??= (turns += 1); };
  // A running solve must keep reporting: one that goes quiet past its own deadline is stopped from here.
  function watch(entry) {
    clearTimeout(entry.watchdog);
    entry.watchdog = setTimeout(() => {
      if (entry.retired || entry.state !== 'running') return;
      entry.failed = 'LAB_FAILED';
      void retire(entry, 'the solver stopped reporting');
    }, entry.bounds.deadlineMs + entry.bounds.runGraceMs);
    entry.watchdog.unref?.();
  }
  // A game of this store comes first: while one may be under way the solve computes on one thread, otherwise on all it
  // has. Its storage stays where it is and its numbers are the same. The worker is told, not asked: no answer comes, and
  // none of the places for questions is taken.
  // How many threads a solve takes is asked of the system once, now, and nothing waits for the answer: a solve that
  // comes first takes the count the formula gives (tools/solver-resources.js). The count changes no answer, only how
  // fast it comes; the lookup is aborted as the service closes, its helper ended through its own handle.
  let workers = null;
  const lookup = new AbortController();
  try {
    const counted = threads({ signal: lookup.signal });
    const take = (count) => { if (!closed && Number.isSafeInteger(count) && count >= 1) workers = count; };
    if (typeof counted?.then === 'function') counted.then(take, () => {}); else take(counted);
  } catch { /* the formula's count, then */ }
  function share(entry) {
    entry.lookedAt = performance.now();
    const active = playing() ? 1 : entry.workers;
    if (active === entry.active) return;
    // One goes with each request that got a place, and one from progress: no more than that waits unheard, even when a
    // request it went with could not be posted (its place is given back; the notice was sent). The worker says how many
    // it has heard with its progress and its answers; until it does, what waits unread for it stays bounded.
    if (entry.notices - entry.heard > limits.pending) return;
    // Counted only once sent: a notice the worker never had cannot be heard, and would hold back every one after it.
    try { entry.worker.postMessage({ type: 'threads', active }); } catch { return; /* it is gone: its exit is on its way */ }
    entry.active = active;
    entry.notices += 1;
  }
  // An iteration of a flop solve may outlast a game, and one that stands answers from the same threads: while it lives the
  // game is looked for on a timer. The next word goes out only once the last was heard; the solver says so at once,
  // whatever it is at (tools/lab-solver-job.js).
  function follow(entry) {
    share(entry);
    entry.game = setInterval(() => { if (entry.heard === entry.notices) share(entry); }, limits.gameEveryMs);
    entry.game.unref?.();
  }
  // A flop solve that failed holds what it held at its largest (gigabytes) until its process ends, so that is ended as
  // soon as what was asked of it is answered. What is said of the solve stays: it failed.
  const dismiss = (entry) => { if (entry.flop && entry.failed && entry.pending.size === 0) void retire(entry, 'failed'); };
  // What a solver of three players says, with what it says of its solve looked at (threewayStatus), or null when that, or its
  // place, is none it could have. Its start is answered before anything else is told, and an event is the one its status is told with;
  // that it has heard of a game is the one word that says nothing of its solve. A solve comes to stand, and fails, by an event;
  // one that stands sets out when it is told to go on, and no event is told of it but that it failed; of one that runs an answer may
  // say how far it is and that it has a new target. Any other answer says what was said last. A node is of one that stands.
  // A refusal is one that says nothing of the solve (THREEWAY_REFUSALS), or it is that the solve failed, which may come before the event of it.
  function heardOfThree(entry, message) {
    if (message.event === 'heard') return { event: 'heard', notices: message.notices };
    if (message.event) {
      const last = entry.status;
      const status = last !== null && (last.running || message.event === 'failed') ? threewayStatus(message.status, last, entry.facts) : null;
      return status !== null && message.event === threewayEvent(status) ? { ...message, status } : null;
    }
    const waiter = entry.pending.get(message.id);
    if (!waiter) return message;
    if (!message.ok) return THREEWAY_REFUSALS.has(message.code) ? message : null;
    const { type } = waiter;
    const status = threewayStatus(message.result?.status, entry.status, entry.facts);
    if (status === null || (type === 'node' && (status.running || !isRecord(message.result.node)))) return null;
    const runs = status.running && (type === 'more' || entry.status?.running !== false);
    if (!runs && !isDeepStrictEqual(status, entry.status)) return null;
    return { ...message, result: { ...message.result, status } };
  }
  function attach(entry) {
    entry.worker.on('message', (told) => {
      if (entry.retired || !told || typeof told !== 'object') return;
      const message = entry.three ? heardOfThree(entry, told) : told;
      if (message === null) { entry.failed = 'LAB_FAILED'; void retire(entry, 'its solve failed, or the solver said what none of three players says'); return; }
      // How many notices it has heard: never more than were sent.
      if (Number.isSafeInteger(message.notices) && message.notices > entry.heard && message.notices <= entry.notices) entry.heard = message.notices;
      if (message.event) {
        if (message.status) entry.status = message.status;
        // A solve against a bot that has ended says what it locked, and that is what every content answer of it must say
        // (design 3.4); one that stood still on the way (a stop, its deadline) says nothing of it and is not over.
        if (message.event === 'done' && entry.bot && message.status?.exploit?.phase === 'done') {
          const locked = lockedOf(message.locked);
          if (!locked || locked.nodes !== entry.bot.nodes) { entry.failed = 'LAB_FAILED'; void retire(entry, 'the solver did not say what it locked'); return; }
          entry.locked = locked;
        }
        if (message.event === 'done') { entry.state = 'done'; entry.stoodMs = entry.status?.elapsedMs ?? 0; clearTimeout(entry.watchdog); entry.settled?.(); }
        // From progress only once the worker has heard every notice it was sent (it says how many with each progress
        // event): progress read late, a notice still unread, tells nothing more. Beside a request to go on, below, one
        // goes with each request that got a place. So what waits unread for a worker that reads nothing is bounded.
        if (message.event === 'progress' && message.notices === entry.notices && performance.now() - entry.lookedAt >= limits.gameEveryMs) share(entry);
        // The worker stays, as it did when it was a thread, until the next retire.
        if (message.event === 'failed') { entry.state = 'failed'; entry.failed = SOLVER_CODES[message.code] ?? 'LAB_FAILED'; clearTimeout(entry.watchdog); entry.settled?.(); dismiss(entry); }
        return;
      }
      const waiter = entry.pending.get(message.id);
      if (!waiter) return;
      entry.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.ok) {
        if (message.result?.status) entry.status = message.result.status;
        waiter.resolve(message.result);
      } else waiter.reject(refusalOf(message));
      dismiss(entry);
    });
    const lost = () => { if (!entry.retired) { entry.failed = 'LAB_FAILED'; void retire(entry, 'the solver stopped'); } };
    entry.worker.on('error', lost);
    entry.worker.on('exit', () => { entry.exited = true; owned.delete(entry); entry.left?.(); lost(); });
    // Last: a listener added after unref() would hold the event loop again, and with it the study service.
    entry.worker.unref?.();
  }
  // What a refusal of the solver says: its code, and of an equity that would take too long how long and its limit, of a hand
  // a flop solve does not grade that it is that (tools/lab-solver-job.js).
  function refusalOf(message) {
    const code = SOLVER_CODES[message.code] ?? (typeof message.code === 'string' && message.code.startsWith('LAB_') ? message.code : 'LAB_FAILED');
    if (code === 'LAB_SPEC_INVALID' && message.reason === 'equity-cost' && Number.isSafeInteger(message.needed) && Number.isSafeInteger(message.limit)) {
      return reasoned(code, 'equity-cost', { needed: message.needed, limit: message.limit });
    }
    if (code === 'LAB_SPEC_INVALID' && message.reason === 'flop-hand') return reasoned(code, 'flop-hand');
    // (A decision no hand of the basis reaches has no strategy to make of frequencies: #487 PR-C.)
    if (code === 'LAB_SPEC_INVALID' && message.reason === 'lock-unreached') return reasoned(code, 'lock-unreached');
    return coded(code);
  }
  // One long read of a solve (an equity, a flop solve's question) is out at a time: the next waits here, not in the solver's
  // line, where what comes after it (a stop, a request to go on) would wait behind it as well (#445 PR-D design 2a). A read
  // counts from the moment it is asked until it is answered, the one out at the solver included: no more than
  // limits.pending of them, however they come. One that waited behind another asks `again` first as its turn comes (a
  // flop's: the gate, before anything is sent to the solver).
  function longRead(entry, run, again = null) {
    if (entry.longWaiting >= limits.pending) return Promise.reject(coded('LAB_BUSY', 'too many questions are waiting for this solve'));
    const waited = entry.longWaiting > 0;
    entry.longWaiting += 1;
    const turn = entry.long.then(async () => { if (waited && again) await again(); return run(); })
      .finally(() => { entry.longWaiting -= 1; });
    entry.long = turn.catch(() => {});
    return turn;
  }
  function touch() {
    if (idle) clearTimeout(idle);
    // The idle stop takes its turn like every other change of the live solve, and waits for the worker to be gone.
    idle = setTimeout(() => {
      const last = solve;
      chain = chain.then(() => { if (solve !== last) return undefined; solve = null; return retire(last, 'idle'); }).catch(() => {});
    }, limits.idleMs);
    idle.unref?.();
  }
  // The solve of that id as it stands now, or what became of it.
  function standing(solveId) {
    if (!solve || solve.solveId !== solveId || (solve.retired && !solve.failed)) throw coded('LAB_NOT_FOUND', 'unknown solve');
    if (solve.failed) throw coded(solve.failed, 'the solve failed');
    return solve;
  }
  function liveSolve(solveId) {
    standing(solveId);
    touch();
    return solve;
  }
  const alive = () => (solve && !solve.retired && !solve.failed ? solve : null);
  // (`told`: it is said in an answer that passes the gate. It matters for a played hand's solve for the prizes: prizeStatus.)
  const progress = (entry, told = false) => {
    const { solveId, spotId } = entry;
    // A flop solve that stood and was told to go on is, until its solver has answered, one that is starting: how it stood is
    // over, and may be so for as long as an iteration takes. (A turn's or river's is said as it always was.)
    if (entry.flop && entry.moving && entry.state === 'done' && !entry.failed) return { solveId, spotId, ...(entry.three ? { players: 3 } : {}), state: 'starting' };
    // (What the time of one that runs may come to: each time one that stood is told to go on it is given the whole of it again.)
    const limited = entry.flop && !entry.failed && entry.state === 'running' && entry.status ? { limitMs: entry.stoodMs + entry.bounds.deadlineMs } : {};
    if (entry.bot) return { solveId, spotId, state: entry.failed ? 'failed' : entry.state, ...botStatus(entry.status, entry.bot) };
    if (entry.three) return { solveId, spotId, state: entry.failed ? 'failed' : entry.state, ...threewayProgress(entry.status, entry.failed), ...limited };
    if (entry.locks) return { solveId, spotId, state: entry.failed ? 'failed' : entry.state, ...lockStatus(entry.status, entry.locks, Boolean(entry.failed)) };
    return { solveId, spotId, state: entry.failed ? 'failed' : entry.state, ...(solvedForPrizes(entry.entry) ? prizeStatus(entry.status, told) : entry.status), ...limited };
  };
  // The solve that keeps another from starting, as anyone may be told of it: of a flop solve, only which it is.
  const occupantOf = (entry) => (entry.flop ? { solveId: entry.solveId, spotId: entry.spotId, street: entry.entry.spec.street } : progress(entry));
  /**
   * LAB_OCCUPIED when a solve of either kind is live and `replace` does not name it, or null. A push/fold solve is
   * another tab's solve too: it is not evicted behind its back. (It is named, so that the page can offer to replace it: a
   * page that was reloaded has lost the id.)
   */
  function occupied(replace) {
    const live = alive();
    const pushing = pf.live();
    // (A live preflop solve is the third kind: of it, which it is and how far it got, no value. An analysis is the fourth, and holds
    // the place between two of its decisions too: of it, as of a flop solve, only which it is.)
    const holder = live ? live.solveId : pushing ? pushing.id : pre ? pre.solveId : run ? run.id : null;
    if (holder === null || replace === holder) return null;
    const solve = live ? occupantOf(live) : pushing ? { solveId: pushing.id } : pre ? { solveId: pre.solveId, kind: 'preflop', state: pre.state }
      : { solveId: run.id, kind: 'analysis' };
    return Object.assign(coded('LAB_OCCUPIED', 'another solve is open'), { solve });
  }
  /**
   * A start that names no flop is told of a live flop solve as it comes (LAB_OCCUPIED, of the flop only which it is): it takes
   * no place in the queue, where it would wait behind what is asked of that flop, and hear how long that took. (Its turn
   * looks again, as before: `clearPlace`.)
   */
  function flopInTheWay(replace) {
    if (!alive()?.flop) return;
    const held = occupied(replace);
    if (held) throw held;
  }
  // No worker is spawned while another one, whatever became of its solve, has not been confirmed gone.
  async function vacate() {
    // (First, or the batch would take the end of its child for a failure.)
    shelf?.wanted();
    // A live preflop solve is ended as replaced: it leaves no record. Its child is one of those waited for below.
    if (pre) void endPreflop(pre, 'replaced');
    // (An analysis is over in this very step: nothing of it is written, and no solver of its is made, from here on.)
    if (run) endRun(run, 'stopped', 'REPLACED');
    solve = null;
    await clearWorkers('replaced');
    await pf.clear('replaced');
    await analysisPf?.clear('replaced');
    open();
  }
  /**
   * Runs `run` when the solves asked for before it are done with (one started, continued or refused). A request that has
   * waited `queueMs` is told LAB_BUSY then and there, whatever holds the queue, and is passed over when its turn comes.
   */
  function inTurn(run) {
    if (queued >= limits.queued) return Promise.reject(coded('LAB_BUSY', 'too many solve requests are waiting'));
    queued += 1;
    let waiting = true;
    let counted = true;
    const leave = () => { if (counted) { counted = false; queued -= 1; } };
    let timer = null;
    const late = new Promise((resolve, reject) => {
      timer = setTimeout(() => { waiting = false; leave(); reject(coded('LAB_BUSY', 'the solves before this one take too long')); }, limits.queueMs);
      timer.unref?.();
    });
    const turn = chain.then(() => {
      if (!waiting) return undefined;
      clearTimeout(timer);
      return run();
    }).finally(leave);
    chain = turn.catch(() => {});
    return Promise.race([turn, late]);
  }
  /**
   * The turn of a request to solve. One that names a flop (`flop`) may have waited long since it came in: it asks the gate as
   * its turn comes, before anything is done for it, here and nowhere else. (What is done after a wait of its own, for the old
   * solver to be gone say, comes after a gate again: `clearPlace`, `startFlop` and the makers of another solve below.)
   */
  // (`judge`: what keeps it out, looked at in that hold of the gate and said as it is by then.)
  const turnOf = (flop, send, run, judge = () => {}) => inTurn(flop ? async () => { await passes(send, judge); return run(); } : run);
  // Makes a solver for a spot and owns it: nothing that can still fail comes between the two. (The id first, as in main.) A
  // solver that cannot be made throws as main's did (the HTTP route answers it as an internal error).
  function own(spotId, entry, state, bot = null, bounds = boundsOf(entry.spec.street)) {
    const three = ofThree(entry.spec);
    const flop = three || entry.spec.street === 'flop';
    const solveId = idOf(entry.spec);
    const worker = createWorker();
    const fresh = { solveId, spotId, worker, pending: new Map(), next: 0, state, status: null, failed: null, retired: false, gone: null,
      exited: false, moving: false, entry, flop, three, bounds, questions: new Map(), workers: null, active: null, notices: 0, heard: 0, lookedAt: performance.now(), stopping: null, stopTurn: 0, stoodMs: 0, bot, locked: null, locks: null,
      long: Promise.resolve(), longWaiting: 0 };
    owned.add(fresh);
    attach(fresh);
    return fresh;
  }
  // More iterations than it has done: go on, whether it stopped at its target, was stopped or ran out of time.
  const goesOn = (live, target) => (live.status?.running ? target > (live.status.target ?? 0) : target > (live.status?.iteration ?? 0));
  // The state changes only once the worker has taken the request.
  async function goOn(live, target) {
    // From here no content of the old revision leaves; a request the worker never took changes nothing.
    live.moving = true;
    // Told only with the request that follows it: one refused for want of a place (LAB_BUSY) tells nothing either,
    // so what waits for the worker stays within its places (limits.pending) and one notice for each.
    if (live.pending.size < limits.pending) share(live);
    const before = live.next;
    const going = ask(live, 'more', { target, deadlineMs: live.bounds.deadlineMs });
    // (One without a place was not sent: a stop that is out still counts.)
    if (live.next !== before) live.stopping = null;
    let answered;
    try { answered = await going; } catch (error) { live.moving = false; throw error; }
    live.moving = false;
    // A bot's solve with nothing left to go on with (one that has ended) says so, and so does an exact best response to locks
    // set by hand: it stays done, and nothing waits for a done. (A solve without either is told to run as in main.)
    if ((live.bot || live.locks) && answered?.status?.running === false) return;
    // A solve of three that was running goes on in the time it was given as it set out (tools/lab-solver-job.js more): it is
    // waited for no longer than before. (One of two players is watched for anew, as in main.)
    if (live.three && live.state === 'running') return;
    live.state = 'running';
    watch(live);
  }
  // Content computed from a solve leaves only while that solve is the live one and has not moved on.
  // `moving` covers the moment between asking the worker to go on and hearing that it did: the worker may already
  // be iterating while this side still shows the old revision as done.
  const unchanged = (entry, revision) => () => {
    if (solve !== entry || entry.retired) throw coded('LAB_NOT_FOUND', 'the solve was replaced');
    if (entry.moving || entry.status?.revision !== revision || entry.state !== 'done') throw coded('LAB_STALE', 'the solve has moved on');
  };
  // A question this lab takes an answer to: what it was (its own copies), kept on the solve it came from.
  // (A flop solve's question has a flop's id, whatever street it is on: an answer to it is told apart by its id alone.)
  function issue(entry, question, revision) {
    const questionId = idOf(entry.entry.spec);
    entry.questions.set(questionId, { revision, path: structuredClone(question.path), side: question.side, hand: [...question.hand],
      street: question.node.street, depth: depthOf(question.history), outcome: null });
    while (entry.questions.size > QUESTIONS_PER_SOLVE) entry.questions.delete(entry.questions.keys().next().value);
    return questionId;
  }
  // One row of the trainer record, inside the drill lock, right before the reply leaves. A row that cannot be written
  // does not stop the reply: the page is told (`recorded: false`) and a platform diagnostic names why. `timing`
  // collects the wall time of the write's steps (appendTrainerRow).
  function record(at, entry, asked, result, timing) {
    try {
      if (typeof result.status?.exploitabilityShare !== 'number') throw coded('TRAINER_UNMEASURED', 'the solve has not been measured');
      if (recordable(entry.entry)) {
        const row = trainerRow({ at, entry: entry.entry, question: asked, grade: result.grade, status: result.status, chartOf });
        appendTrainerRow(trainerRoot, row, { at, limits: trainerLimits, timing });
      } else {
        const row = apartRow({ at, entry: entry.entry, question: asked, grade: result.grade, status: result.status, chartOf });
        appendTrainerRow(trainerRoot, row, { at, limits: trainerLimits, timing, kind: APART_KIND });
      }
      return true;
    } catch (error) {
      recordDiagnosticEvent('lab-trainer-failed', { code: typeof error?.code === 'string' ? error.code : 'FAILED' });
      return false;
    }
  }
  // What a flop solve is asked (a node, a grade, a question; `send` takes what is said, `say`). `shape(result, entry)` is
  // what is said of the answer, made inside the gate. `long`: a long read (longRead). `revision`: the one asked for, which
  // the answer is told only while the solve stands at (an answer is computed at it: tools/lab-solver-job.js ready). `sound`
  // throws when the answer is one that cannot be said (content).
  async function flopContent(solveId, type, { hand = null, ...body }, send, shape, { long = false, revision = null, sound = null } = {}) {
    const judge = () => { standing(solveId); };
    let entry;
    let result;
    try {
      entry = liveSolve(solveId);
      if (entry.state === 'starting') throw coded('LAB_NOT_READY', 'the solve is still starting');
      // The workers answer: on one thread while a game is played, as they solve.
      if (entry.pending.size < limits.pending) share(entry);
      // `outsideValues` (#542): a node or a grade that names a hand says this service takes the value of one outside the ranges,
      // which is one walk of the tree below the node, so such a read is a long one (the routes below). A solve's process is
      // started from the files on disk, so one started by an older service may value it too: asked without this it refuses,
      // as before. A read without a hand and a solve of three have no such refusal, and their requests are as they were.
      const word = hand !== null && (type === 'node' || type === 'grade') && !namesThreeway(solveId) ? { outsideValues: true } : {};
      const asking = () => ask(entry, type, type === 'deal' ? body : { ...body, hand, ...word });
      // A long read that waited for its turn may find a measurement run open by then: it asks the gate again before anything
      // is sent to the solver (what keeps it out is said in there), and the solve as it stands then (#445 PR-D design 2a).
      result = await (long ? longRead(entry, asking, () => passes(send, judge)) : asking());
      sound?.(result, entry);
    } catch (error) {
      if (said.has(error)) throw error;
      // (How long the equities would take is of the revision asked for, as a value is: content's refusal of it, too.)
      const asked = revision ?? entry?.status?.revision ?? null;
      return refuse(send, error, entry && error?.reason === 'equity-cost' ? () => { judge(); unchanged(entry, asked)(); } : judge);
    }
    return say(entry.entry.spotKeys, send, () => ({ ...shape(result, entry), solve: progress(entry, true) }),
      () => { judge(); unchanged(entry, revision ?? result.status.revision)(); });
  }
  // A content answer of a solve against a bot, or of one with locks set by hand (#487 PR-C), leaves only when it says it was
  // read from the strategies the solve said it locked: otherwise the solve is let go of (LAB_FAILED). Every content request
  // (node, grade, deal, a node's views, and a fill) asks here. `long`: a long read (longRead).
  async function answered(entry, type, body, long = false) {
    let result;
    try { result = await (long ? longRead(entry, () => ask(entry, type, body)) : ask(entry, type, body)); } catch (error) { throw translate(error); }
    if (!entry.bot && !entry.locks) return result;
    const locked = lockedOf(result?.locked);
    if (!locked || !entry.locked || locked.nodes !== entry.locked.nodes || locked.hash !== entry.locked.hash) {
      entry.failed = 'LAB_FAILED';
      void retire(entry, 'the solver answered from strategies it did not lock');
      throw coded('LAB_FAILED', 'the solve failed');
    }
    return result;
  }
  // What a content answer of a solve against a bot, or of one with locks set by hand, carries besides (content: it passes the
  // gate with it). Of the latter, what the exact best response to its locks is worth when it is one.
  // Of each lock, the solve it was made from: how far that one had gone (its iterations and gap as they were then), so a page says
  // of a locked decision which reach its frequencies were of, whenever it is opened (cd2). Content: it leaves with content only.
  const botFacts = (entry, result) => (entry.bot ? { locked: { ...entry.locked }, exploit: handed(result.exploit) }
    : entry.locks ? { locked: { ...entry.locked }, ...(result.exploit ? { exploit: handed(result.exploit) } : {}),
      lockBases: entry.locks.paths.map((path, k) => ({ path: handed(path), ...entry.locks.bases[k] })) } : {});
  /**
   * The answer to a question a flop solve issued (its id is a flop's): everything said of it is said inside the gate, from
   * the solve and the question as they stand then. Its lifetime is a turn or river question's: graded and recorded only
   * while the solve stands at the revision the question was drawn at; once the solve went past it, or was replaced, the
   * question is gone. The first answer is recorded as it leaves (in the record kept apart); the same answer again gets the
   * same reply and no other row, another action LAB_ANSWERED.
   */
  async function flopAnswer(questionId, action, send) {
    const find = () => {
      const live = alive();
      if (!live) throw coded('LAB_NOT_FOUND', 'no live solve');
      const found = live.flop ? live.questions.get(questionId) : undefined;
      if (!found) throw coded('LAB_QUESTION_GONE', 'that question can no longer be answered');
      return { live, found };
    };
    // Past the revision it was drawn at, the question can never be answered (a revision only grows).
    const stands = (entry, asked) => {
      const now = find();
      if (now.live !== entry || now.found !== asked) throw coded('LAB_QUESTION_GONE', 'that question can no longer be answered');
      if (entry.status?.revision > asked.revision) throw coded('LAB_QUESTION_GONE', 'that question can no longer be answered');
      unchanged(entry, asked.revision)();
    };
    let entry;
    let asked;
    let result = null;
    try {
      ({ live: entry, found: asked } = find());
      touch();
      stands(entry, asked);
      if (asked.outcome && asked.outcome.action !== action) throw coded('LAB_ANSWERED', 'that question has been answered');
      if (!asked.outcome) {
        if (entry.pending.size < limits.pending) share(entry);
        result = await ask(entry, 'grade', { path: asked.path, side: asked.side, hand: asked.hand, action, revision: asked.revision });
      }
    } catch (error) { return refuse(send, error, () => { if (entry && asked) stands(entry, asked); }); }
    // Inside the lock, before anything is written: the solve has not moved, the question is still on the table, and an
    // answer that got there first decides (the same action is sent its reply, another refused).
    const still = () => {
      stands(entry, asked);
      if (asked.outcome && asked.outcome.action !== action) throw coded('LAB_ANSWERED', 'that question has been answered');
    };
    return say(entry.entry.spotKeys, send, (at) => {
      if (asked.outcome) return handed(asked.outcome.reply);
      const recorded = record(at, entry, asked, result, {});
      const reply = { grade: publicGrade(result.grade), recorded, solve: progress(entry, true) };
      asked.outcome = { action, reply: handed(reply) };
      return reply;
    }, still);
  }
  // What was read of a solve, as it leaves. (How a solve for the prizes ended is part of its result, and it may have gone on, got no
  // further and ended otherwise while the answer waited for the gate: it is said as it stands. Another's is as it was read.)
  const leaving = (entry, payload) => (solvedForPrizes(entry.entry) ? Object.assign(payload, { solve: progress(entry, true) }) : payload);
  // (`how.sound(result, entry)` throws when the answer cannot be said: that is refused inside the gate too, before any view goes on record.)
  async function content(solveId, type, body, shape, send, how = {}) {
    open();
    if (namesFlop(solveId)) return flopContent(solveId, type, body, send, shape, how);
    // A read of the lab's views (#445 PR-D) says what refuses it inside the gate, as a flop's request does: a refusal with numbers
    // (how long an equity would take) is of the solve's ranges, and during a measurement run it is GRID_LOCKED like the values.
    // A read without them is refused as it always was (main's bytes).
    if (how.views) {
      let entry;
      let result;
      let asked = null;
      try {
        entry = liveSolve(solveId);
        asked = how.revision ?? entry.status?.revision ?? null;
        result = await answered(entry, type, body, how.long);
      } catch (error) {
        if (said.has(error)) throw error;
        // (How long the equities would take is of the node's reaches at the revision asked for: it leaves, as a value does, only
        // while that solve is the live one at that revision — design 2a.)
        const refusal = translate(error);
        return refuse(send, refusal, entry && refusal.reason === 'equity-cost' ? unchanged(entry, asked) : undefined);
      }
      const payload = { ...shape(result, entry), ...botFacts(entry, result), solve: progress(entry, true) };
      await release(entry.entry.spotKeys, handing(send, () => send(leaving(entry, payload))), unchanged(entry, how.revision ?? result.status.revision));
      return payload;
    }
    const entry = liveSolve(solveId);
    const result = await answered(entry, type, body, how.long);
    try { how.sound?.(result, entry); } catch (error) { return refuse(send, error); }
    const payload = { ...shape(result, entry), ...botFacts(entry, result), solve: progress(entry, true) };
    await release(entry.entry.spotKeys, handing(send, () => send(leaving(entry, payload))), unchanged(entry, how.revision ?? result.status.revision));
    return payload;
  }

  // A played decision's spot of which everything is said inside the gate (handSpot): a flop decision's, and one of any street with the ranges
  // of a finished preflop solve (`preflop`; else the chart's; #498 PR-C3). A flop spot is made like a preset
  // one: refused when its tree is larger than a flop spot of its pot, stack and starting depth may be (its own templates counted, with its line
  // and the size taken), and said with its estimate; whether it fits in memory, the estimate says and its solve decides.
  async function handSpotInside({ gameId, handNo, decisionId, tree, prizes = false, ante = false, flop = true, preflop = false }, send) {
    let made;
    let spec;
    let digest;
    let kernelSpot;
    let context;
    try {
      if (!readHand) throw coded('NOT_FOUND');
      if (!Object.hasOwn(flop ? FLOP_TREE_PRESETS : TREE_PRESETS, tree)) throw coded('LAB_SPEC_INVALID', 'tree preset');
      const solved = preflop ? preflopSolves() : null;
      const dto = await readHand(gameId, handNo);
      open();
      try { made = replaySpot(dto.replay, decisionId, chartOf, { tree, streets: flop ? FLOP_STREETS : REPLAY_STREETS, ante, solved }); } catch (error) { throw translate(error); }
      if (made.eligible) {
        // (With a solve's ranges it is solved in chips, and an ante is part of the game that was solved: neither is said of one.)
        ({ spec, context } = await playedFor({ gameId, decisionId, prizes, ante }, dto, made));
        try { digest = digestOf(spec); } catch (error) { throw translate(error); }
        if (flop) {
          kernelSpot = kernelSpotOf(spec);
          const { actions, maxActions, taken } = kernelShape(kernelSpot, made.depthBb);
          if (!taken) throw reasoned('LAB_TOO_LARGE', 'shape', { actions, maxActions, depth: made.depthBb });
        }
      }
    } catch (error) { return refuse(send, error); }
    // Why a decision cannot be solved says nothing a chart holds.
    // (With no finished solve of the hand's game, which game that is: the body of the start that solves it.)
    if (!made.eligible) return say([], send, () => ({ eligible: false, reason: made.reason, ...(made.preflop === undefined ? {} : { preflop: { seats: 2, ...made.preflop, payouts: null } }) }));
    return say(made.spotKeys, send, () => {
      const estimate = flop ? { estimate: estimateOf({ spec, context }, kernelSpot, settingsOf(true, {})) } : {};
      return { eligible: true, spotId: keep({ spec, digest, context, hero: made.hero, spotKeys: made.spotKeys }),
        spec: handed(spec), context: handed(context), hero: handed(made.hero), ...estimate };
    });
  }
  /**
   * What a played decision is solved for and what is said of it: its spot in chips, and the game it was played in. With `prizes`, a
   * tournament hand's is what the hand was played for (handPrizes). What the game pays may not be there to be read: it is
   * solved in chips then, as it is without `prizes`.
   */
  async function playedFor({ gameId, decisionId, prizes, ante }, dto, made) {
    const context = { ...made.context, gameId };
    let terms = null;
    if (prizes && readTerms && dto.game?.mode === 'tournament') {
      try { terms = await readTerms(gameId); } catch { /* solved in chips */ }
      open();
    }
    if (!terms) return { spec: made.spec, context };
    const { spec, prizes: said } = handPrizes(dto.replay, decisionId, made, terms.payouts.shares, { ante });
    return { spec, context: said ? { ...context, prizes: said } : context };
  }

  // A preset spot of three players. It is made only when its tree is one the lab solves, and comes with what a solve of it takes. Where the
  // stacks leave a side pot, which game it is made as follows from the spot alone (threewayPlan), and its description says so.
  async function threewaySpot(input, send) {
    let made;
    let spec;
    let kernelSpot;
    try {
      made = threewayPresetSpot({ ...input, board: input.board ?? randomBoard(BOARD_CARDS[input.street] ?? 0) }, chartOf);
      ({ spec, spot: kernelSpot } = threewayPlan(made.spec));
      const { reason, ends } = admit(spec, kernelSpot, settingsOf(true, {}));
      // As with a flop's shape, what is said is of the tree alone: how long a solve would take comes from the ranges, and no view
      // of those goes on record here.
      if (reason === 'threeway-tree') throw reasoned('LAB_TOO_LARGE', reason, { ends, mostEnds: threewayMostEnds(kernelSpot), ...(kernelSpot.sidePots ? { sidePots: 1 } : {}) });
    } catch (error) { return refuse(send, error); }
    return say(made.spotKeys, send, () => {
      const estimate = estimateOf({ spec, context: made.context }, kernelSpot, settingsOf(true, {}));
      // (A digest is the trainer record's, and that has no row of three players.)
      return { spotId: keep({ spec, digest: null, context: made.context, hero: null, spotKeys: made.spotKeys, defaults: spec.ranges }),
        spec: handed(spec), context: handed(made.context), estimate };
    });
  }
  // What is not made of a solve of three players: the solver is not asked.
  const refuseThree = (solveId, reason, send) => refuse(send, reasoned('LAB_SPEC_INVALID', reason), () => { standing(solveId); });
  // ---- an opponent seat's observed tendencies (#487 PR-C, design §4.7) -----------------------------------------
  // Whether a game's loop may be running: the store's loop lock is there and the current game is that one, or cannot be
  // told (no selector, or one that cannot be read).
  const gameLive = (gameId) => {
    if (!playing()) return false;
    try { const now = current(); return now === null || now.gameId === gameId; } catch { return true; }
  };
  let tendencyReading = false;
  // The seats a request names: 1–20 of them, each a game and one of its seats, not twice, never the host's.
  function readSeats(seats) {
    const bad = () => reasoned('LAB_SPEC_INVALID', 'tendency');
    if (!Array.isArray(seats) || seats.length < 1 || seats.length > TENDENCY_SEATS) throw bad();
    const seen = new Set();
    return seats.map((seat) => {
      if (seat === null || typeof seat !== 'object' || Array.isArray(seat) || Object.keys(seat).sort().join() !== 'gameId,playerId'
        || !GAME_ID.test(seat.gameId) || typeof seat.playerId !== 'string' || seat.playerId.length < 1 || seat.playerId.length > 64) throw bad();
      if (seat.playerId === HOST_SEAT) throw reasoned('LAB_SPEC_INVALID', 'tendency-seat');
      const key = `${seat.gameId}\n${seat.playerId}`;
      if (seen.has(key)) throw bad();
      seen.add(key);
      return { gameId: seat.gameId, playerId: seat.playerId };
    });
  }
  // A game's seats as its replay shows them (the names the host sees there), from the first of its hands that could be read
  // (`handNo`, or none: no seats). One hand is read, once.
  async function rosterOf(gameId, handNo) {
    if (handNo === undefined) return [];
    try {
      const { game } = await readHand(gameId, handNo);
      return game.seats.filter((seat) => seat.playerId !== HOST_SEAT).map((seat) => ({ playerId: seat.playerId, name: seat.name }));
    } catch (error) {
      if (error?.code === 'REPLAY_LIMIT_EXCEEDED') throw reasoned('LAB_TOO_LARGE', 'tendency-size');
      return [];
    }
  }
  // What the replay library's refusal of a game is to the lab: a game too large to read within the budget, or one that is not there.
  const unreadable = (error) => (error?.code === 'REPLAY_LIMIT_EXCEEDED' ? reasoned('LAB_TOO_LARGE', 'tendency-size')
    : typeof error?.code === 'string' && error.code.startsWith('REPLAY_') ? reasoned('LAB_SPEC_INVALID', 'tendency') : error);

  // ---- locks set by hand (#487 PR-C, design §4.2–4.6) ----------------------------------------------------------
  /**
   * The locks a request to solve sets by hand, read before it waits for its turn and before anything of the live solve is
   * touched: a turn or river spot in chips and no bot, `[{ path, frequencies }]` (a decision each; frequencies of its
   * actions, or null: the lock the solve named in `replace` holds there), at most one with frequencies and then a basis
   * revision, within LOCK_LIMITS, of ranges that do not block each other too much (the child's own check, here before any
   * solve is let go of). { items: [{ path, frequencies, key }], fresh (the index of the one with frequencies, or -1),
   * revision }. `key` is the decision's place in the spot's tree.
   */
  function readManualLocks(entry, given, basis, exploit) {
    if (exploit !== null) throw reasoned('LAB_SPEC_INVALID', 'lock-bot');
    if (entry.spec.street === 'flop' || entry.spec.utility !== undefined) throw reasoned('LAB_SPEC_INVALID', 'lock-spot');
    const bad = () => reasoned('LAB_SPEC_INVALID', 'locks');
    if (!Array.isArray(given) || given.length < 1) throw bad();
    if (given.length > LOCK_LIMITS.nodes) throw reasoned('LAB_TOO_LARGE', 'locks');
    const { tree, hands } = prepareSpot(entry.spec);
    const seen = new Set();
    let cells = 0;
    let fresh = -1;
    const items = given.map((one, k) => {
      if (one === null || typeof one !== 'object' || Array.isArray(one) || Object.keys(one).sort().join() !== 'frequencies,path') throw bad();
      let node;
      try { node = nodeAt(tree, one.path); } catch { throw bad(); }
      if (node.type !== 'decision' || seen.has(node.id)) throw bad();
      seen.add(node.id);
      cells += node.actions.length * hands[node.player].c1.length;
      const { frequencies } = one;
      if (frequencies !== null) {
        if (fresh >= 0 || !Array.isArray(frequencies) || frequencies.length !== node.actions.length
          || !frequencies.every((x) => typeof x === 'number' && x >= 0 && x <= 1)
          || !(Math.abs(frequencies.reduce((sum, x) => sum + x, 0) - 1) <= FILL_SUM)) throw bad();
        fresh = k;
      }
      return { path: structuredClone(one.path), frequencies: frequencies === null ? null : [...frequencies], key: node.id };
    });
    if (cells > LOCK_LIMITS.cells) throw reasoned('LAB_TOO_LARGE', 'locks');
    // A basis revision when there are frequencies to make a strategy of, and only then.
    if (fresh >= 0 ? !(basis !== null && typeof basis === 'object' && !Array.isArray(basis) && Object.keys(basis).join() === 'revision'
      && Number.isSafeInteger(basis.revision) && basis.revision >= 1) : basis !== null) throw bad();
    try { checkBlocking(hands, pairMass(hands)); } catch { throw reasoned('LAB_SPEC_INVALID', 'lock-blocking'); }
    return { items, fresh, revision: fresh >= 0 ? basis.revision : null };
  }
  // Whether a request's locks, all kept as they are, are those of the live solve (the same decisions).
  const sameLocks = (held, items) => items.every((item) => item.frequencies === null) && items.length === held.keys.size
    && items.every((item) => held.keys.has(item.key));
  /**
   * The locks of the solve a request asks for (design §4.3): the solve named in `replace` is its basis, and must stand as the
   * request saw it (LAB_STALE `lock-basis` otherwise, and nothing changes). The one with frequencies is made a strategy by
   * the basis's solver (`fill`), past the gate: what it says, a refusal included, is of the basis's reaches, and leaves only
   * as content does. The others are the basis's own. Then whether the solve fits (admitLocks, asked as the child asks it).
   * { list: [{ path, strategy }] as the start carries them, keys, paths, nodes, hash, limit }.
   */
  async function lockPlan(entry, manual, replace, send) {
    const basis = alive();
    const stands = () => {
      if (!basis || solve !== basis || basis.retired || basis.failed || basis.solveId !== replace || basis.entry !== entry
        || basis.bot || basis.moving || basis.state !== 'done' || (manual.fresh >= 0 && basis.status?.revision !== manual.revision)
        || manual.items.some((item) => item.frequencies === null && !basis.locks?.byKey.has(item.key))) throw reasoned('LAB_STALE', 'lock-basis');
    };
    stands();
    let made = null;
    // What the basis had come to as the request saw it (its progress): of the lock made from it now.
    const { iteration: thenAt, exploitabilityShare: thenGap } = basis.status ?? {};
    const madeBasis = { iteration: Number.isSafeInteger(thenAt) ? thenAt : null, gapShare: Number.isFinite(thenGap) ? thenGap : null };
    if (manual.fresh >= 0) {
      const { path, frequencies, key } = manual.items[manual.fresh];
      await passes(send, stands);
      let result;
      try {
        stands();
        result = await answered(basis, 'fill', { path, frequencies, revision: manual.revision }, true);
      } catch (error) {
        if (said.has(error)) throw error;
        return refuse(send, translate(error), stands);
      }
      // A strategy of the decision's shape, from the revision asked for: anything else is not this solver's answer.
      const { tree, hands } = prepareSpot(entry.spec);
      const node = nodeAt(tree, path);
      const n = hands[node.player].c1.length;
      const { strategy } = result ?? {};
      if (result?.status?.revision !== manual.revision || !Array.isArray(strategy) || strategy.length !== node.actions.length
        || !strategy.every((row) => Array.isArray(row) || types.isTypedArray(row)) || !strategy.every((row) => row.length === n && Array.prototype.every.call(row, (x) => typeof x === 'number'))) {
        basis.failed = 'LAB_FAILED';
        void retire(basis, 'the solver did not fill the decision');
        throw coded('LAB_FAILED', 'the solve failed');
      }
      made = { key, lock: Object.freeze({ path, strategy: strategy.map((row) => Array.from(row)) }) };
    }
    const list = manual.items.map((item) => (item.key === made?.key ? made.lock : basis.locks.byKey.get(item.key)));
    const bases = manual.items.map((item) => (item.key === made?.key ? madeBasis : basis.locks.bases[basis.locks.keyIndex.get(item.key)]));
    const limit = memory();
    let admitted;
    try { admitted = admitLocks(entry.spec, list, { limit }); } catch (error) { throw translate(error); }
    // (Said inside the gate: after a fill that succeeded, a measurement run that opened since is told GRID_LOCKED, and nothing
    // tells that the fill was made — cd3.)
    if (!admitted.fits) return refuse(send, reasoned('LAB_TOO_LARGE', 'memory', { needed: admitted.bytes, limit }), stands);
    // The decision to let the basis go is made inside the gate (cd2): a measurement run that opened while the strategy was
    // made, or while it was admitted, keeps the basis as it is and is told so (GRID_LOCKED). The wait for its end is outside.
    await passes(send, stands);
    return { list, bases, keys: manual.items.map((item) => item.key), paths: list.map((lock) => lock.path), nodes: list.length, hash: lockDigest(list), limit };
  }
  // What a solve with locks set by hand holds of them: the service's own copies (frozen), by their decisions too.
  function heldLocks(plan) {
    const list = Object.freeze(plan.list.map((lock) => Object.freeze({ path: frozenCopy(lock.path), strategy: frozenCopy(lock.strategy) })));
    return Object.freeze({ list, keys: new Set(plan.keys), byKey: new Map(plan.keys.map((key, k) => [key, list[k]])),
      keyIndex: new Map(plan.keys.map((key, k) => [key, k])), bases: frozenCopy(plan.bases), paths: frozenCopy(plan.paths), nodes: plan.nodes, hash: plan.hash });
  }

  // The solve method, for a flop spot.
  async function solveFlop({ spotId, iterations, replace, solveId = null, exploit = null, locks = null, basis = null, ...asked }, send) {
    let judge;
    const mine = send?.turn ?? (turns += 1);
    try {
      // A flop is not solved against a bot (#487: the turn and the river), nor with locks set by hand (#487 PR-C).
      if (exploit !== null) throw reasoned('LAB_SPEC_INVALID', 'exploit-spot');
      if (locks !== null || basis !== null) throw reasoned('LAB_SPEC_INVALID', 'lock-spot');
      // A flop solve goes on by its id and its new target alone: the threads and the memory are those it was started with.
      if (solveId !== null && (!namesFlop(solveId) || replace !== null || asked.threads != null || asked.memoryShare != null)) throw coded('USAGE', 'a flop solve goes on by its id and its target alone');
      const entry = spotFor(spotId);
      const settings = settingsOf(true, asked);
      const bounds = ofThree(entry.spec) ? threeLimits : boundsOf('flop');
      const target = Math.min(bounds.maxIterations, iterations ?? bounds.defaultIterations);
      return await turnOf(true, send, async () => {
        open();
        const live = alive();
        // Going on by the solve's id is of that solve only: one that is not live (let go of, failed, or with another in its
        // place) is not found, and nothing is ended or started for it. Decided right after the turn's gate, with no wait.
        if (solveId !== null && !(live && live.solveId === solveId && live.spotId === spotId)) throw coded('LAB_NOT_FOUND', 'no such live solve');
        // (Settings not named are the lab's own: a solve that was given others is not that solve.)
        const same = live && live.spotId === spotId && (solveId !== null || (live.settings.threads === settings.threads && live.settings.memoryShare === settings.memoryShare));
        if (same) {
          judge = () => { standing(live.solveId); };
          touch();
          if (goesOn(live, target)) {
            // A solve goes on only from an open gate. (One that closes meanwhile stops what is said, not the solve.)
            await passes(send, judge);
            judge();
            if (live.three && live.entry.spec.street === 'flop' && playing()) throw unfit({ reason: 'threeway-game' });
            if (live.stopTurn < mine) await goOn(live, target);
          }
          return (await say([], send, () => ({ solve: progress(standing(live.solveId), true) }))).solve;
        }
        // One that would not fit ends nothing: whether it would is known from its spot and the machine alone, right after the
        // turn's gate, before what is in its place goes. (It is asked again as it is admitted, the lock held: by then a game
        // may have taken the threads, and with them what it needs.)
        const kernelSpot = kernelSpotOf(entry.spec);
        const admitted = admit(entry.spec, kernelSpot, settings);
        if (!admitted.fits) throw unfit(admitted);
        // (Whether it may start at all is asked again as it is admitted. Nothing in its place, not even one that failed and
        // is still told of: nothing to ask now.)
        await clearPlace(replace, send, solve !== null || pf.live() !== null || pre !== null || run !== null);
        return startFlop({ spotId, entry, settings, target, kernelSpot }, send);
      });
    } catch (error) {
      if (said.has(error)) throw error;
      return refuse(send, error, judge);
    }
  }
  // The place for a solve: what is in it goes, if `replace` names it. A request about a flop, the one to be solved or one to
  // be replaced (`throughGate`), replaces nothing unless the gate is open, and is told in there what is in the way by then.
  async function clearPlace(replace, send, throughGate = namesFlop(replace)) {
    const free = () => { const held = occupied(replace); if (held) throw held; };
    if (throughGate) await passes(send, free); else free();
    await vacate();
  }
  // Admits and starts a flop solve, and says so, all in one hold of the lock: whether it fits comes from its ranges. The
  // lock is not held while the child makes itself ready.
  async function startFlop({ spotId, entry, settings, target, kernelSpot }, send) {
    let fresh = null;
    let failure = null;
    let payload = null;
    try {
      payload = await say([], send, () => {
        const admitted = admit(entry.spec, kernelSpot, settings);
        if (!admitted.fits) throw unfit(admitted);
        const { threads: count, limit } = admitted;
        const three = ofThree(entry.spec);
        fresh = own(spotId, entry, 'starting', null, three ? threewayBounds(kernelSpot) : undefined);
        if (three) fresh.facts = threewayFacts(kernelSpot);
        fresh.settings = settings;
        fresh.workers = count;
        fresh.active = playing() ? 1 : count;
        const { deadlineMs } = fresh.bounds;
        // Handled from the start: nothing here waits for it, and what follows may fail.
        fresh.started = ask(fresh, 'start', { spec: entry.spec, target, goal: limits.goalShare, deadlineMs, workers: count, active: fresh.active, maxBytes: limit }).then(() => {
          if (fresh.retired) return;
          if (fresh.state === 'starting') { fresh.state = 'running'; watch(fresh); }
          follow(fresh);
        }, () => { fresh.failed ??= 'LAB_FAILED'; });
        if (fresh.pending.size === 0) throw coded('LAB_FAILED', 'the solver could not be reached');
        solve = fresh;
        lastWasFlop = true;
        touch();
        return { solve: { solveId: fresh.solveId, spotId, ...(three ? { players: 3 } : {}), street: entry.spec.street, state: 'starting', target } };
      });
    } catch (error) { failure = error; }
    if (fresh) {
      // The next solve waits for this one to stand. What was said does not change it: one whose answer could not be
      // written, or whose lock could not be let go, is this lab's solve like any other.
      await fresh.started;
      if (fresh.failed || solve !== fresh) await retire(fresh, 'failed to start');
    }
    if (failure) throw failure;
    return payload.solve;
  }

  // ---- the analysis of a finished tournament (#545) -------------------------------------------------------------
  // Every decision the host made in it, one solve after another, each put on record as it is solved (tools/lab-analysis.js has
  // the course of a run, tools/lab-analysis-store.js the record). The run holds the place for a solve all the while, as its
  // fourth kind, and its id is a flop's, for flop solves are part of it: whatever names it is a request about a flop, and passes
  // the gate wherever one does. Its solves are this lab's own (`owned`: how long they may take, how they are ended, the one
  // thread while a game is played) but never `solve`: no request can ask for one of them.
  // `current` says how the flop solve it is at runs (`engine`, `engineReason`; of a turn's and a river's nothing): as that
  // solve's own status does, and for the one in prize money, whose status says none, the only kernel there is for it
  // (lab-solver-job.js createFlopSolve). It is told with the run's progress and is no part of the record.
  const runRecord = ({ id: runId, gameId, state, code, done, total, current, solving }) => {
    const { status, entry } = solving ?? {};
    const inPrizes = Boolean(status) && entry.spec.street === 'flop' && entry.spec.utility !== undefined;
    const { engine = inPrizes ? 'js' : undefined, engineReason } = status ?? {};
    return { id: runId, gameId, state, code, done, total,
      current: current && { ...current, ...(engine ? { engine, ...(engineReason ? { engineReason } : {}) } : {}) } };
  };
  const runOf = (runId) => {
    const found = [run, lastRun].find((one) => one?.id === runId);
    if (!found) throw coded('LAB_NOT_FOUND', 'unknown analysis');
    return runRecord(found);
  };
  function endRun(mine, state, code) {
    if (run !== mine) return;
    run = null;
    // (What is told of it, and no more: its plans can go.)
    lastRun = runRecord({ ...mine, state, code, current: null });
  }
  /**
   * Does `act` inside the gate, once, and only while `mine` is the run. Somebody else's drill lock is waited for, and so is a
   * moment in which the service cannot read its own files (#586). A lock that
   * could not be let go is told after `act` was done: whatever is tried again then (here, or by the gate's own retry), `act` is not.
   */
  async function inGate(mine, act) {
    let acted = false;
    const once = (at) => { if (acted) return; acted = true; act(at); };
    const still = () => { if (run !== mine) throw coded('LAB_NOT_FOUND', 'the analysis is over'); };
    for (;;) {
      try { await release([], once, still); return; } catch (error) {
        if (error?.code !== 'LOCKED' || run !== mine) throw error;
        await pause(limits.lockRetryMs);
      }
    }
  }
  /** A solve that broke, or was ended, has no value: not one it had answered by then either. */
  const standsStill = (entry) => { if (entry.failed || entry.retired) throw coded(entry.failed || 'LAB_FAILED', 'the solve failed'); };
  /** One solve of a postflop decision, in chips or for the prizes: to the lab's goal, graded, its solver ended. */
  async function analysePostflop(mine, plan) {
    const flop = plan.spec.street === 'flop';
    let count = threadsNow();
    let maxBytes = memory();
    if (flop) {
      const admitted = admit(plan.spec, kernelSpotOf(plan.spec), settingsOf(true, {}));
      if (!admitted.fits) return unanswered('memory');
      count = admitted.threads;
      maxBytes = admitted.limit;
    }
    let fresh = null;
    try {
      let over = null;
      let started = null;
      // In one hold with the look at the gate and at the run: with a measurement run open, or once this run is over, no solver is
      // made. (The lock is not held while it makes itself ready.)
      await inGate(mine, () => {
        fresh = own(null, { spec: plan.spec }, 'starting');
        mine.solving = fresh;
        over = new Promise((resolve) => { fresh.settled = resolve; });
        fresh.workers = count;
        fresh.active = playing() ? 1 : count;
        const { maxIterations: target, deadlineMs } = fresh.bounds;
        // It is watched over from its own first word on, as a flop solve is (`startFlop`): the lock of this hold may stay for longer.
        started = ask(fresh, 'start', { spec: plan.spec, target, goal: limits.goalShare, deadlineMs, workers: count, active: fresh.active, maxBytes }).then(() => {
          if (fresh.retired) return;
          if (fresh.state === 'starting') { fresh.state = 'running'; watch(fresh); }
          if (flop) follow(fresh);
        });
        started.catch(() => {});
      });
      try { await started; } catch (error) {
        // (What a spot may be was judged as it was planned: what is too large here is so for this machine.)
        if (translate(error)?.code === 'LAB_TOO_LARGE') return unanswered('memory');
        throw error;
      }
      await over;
      standsStill(fresh);
      if (postflopCause(fresh.status) !== null) return postflopAnswer(plan, fresh.status);
      const { path: at, side, hole, action } = plan;
      // The grade is computed by the same threads: on one while a game is played, as everything asked of a solve.
      share(fresh);
      const { grade, status } = await ask(fresh, 'grade', { path: at, side, hand: hole, action, revision: fresh.status.revision });
      standsStill(fresh);
      return postflopAnswer(plan, status, grade);
    } finally {
      mine.solving = null;
      if (fresh) await retire(fresh, 'analysed');
      if (run === mine && owned.size) throw coded('LAB_STUCK', 'a solver could not be stopped');
    }
  }
  /** One solve of a push/fold decision, in chips or for the prizes: the lab's own, in a thread that answers what the decision lost. */
  async function analysePushFold(mine, plan) {
    // (The slot is made once and its threads are many: each tells the decision it was made for.)
    analysisPf ??= createPushFoldLab({ tablesDir: pushFoldTablesDir, limits: { ...PUSHFOLD_LIMITS, ...(limits.analysis ?? LAB_LIMITS.analysis) },
      makeThread: (options) => {
        const worker = makeAnalysisThread(options);
        const over = pushFoldOver;
        // (One the slot gives up on says nothing any more, and may not be seen to exit either: it is over as it is told to go.)
        const terminate = worker.terminate.bind(worker);
        worker.terminate = () => { over(); return terminate(); };
        worker.on('message', (message) => { if (message?.event === 'done' || message?.event === 'failed') over(); });
        worker.on('exit', () => over());
        return worker;
      } });
    const slot = analysisPf;
    const ended = new Promise((resolve) => { pushFoldOver = resolve; });
    try {
      let prepared;
      try { prepared = slot.check(plan.request); } catch (error) { if (error?.code === 'PFLAB_TOO_LARGE') return unanswered('memory'); throw error; }
      // (As above: the thread is made, and owned by the slot, inside the gate.)
      let started = null;
      await inGate(mine, () => { started = slot.start(plan.request, prepared); started.catch(() => {}); });
      const { id: solveId } = await started;
      await ended;
      const entry = slot.entryOf(solveId);
      const answer = await slot.grid(entry, { node: plan.node, cls: plan.cls, action: plan.action });
      standsStill(entry);
      return pushFoldAnswer(plan, answer);
    // (Its thread is seen to be gone, whatever became of the question, or the run ends: LAB_STUCK. The slot of a run that is over is
    // cleared by what ended it.)
    } finally { if (run === mine) await slot.clear('analysed'); }
  }
  /**
   * Puts the rows of a run on record. What is there is read again in the same hold: another listener of this store (a study server
   * started by itself has a lab too) may analyse the same game, and what it has settled is not undone by a row that is not.
   */
  async function commitRun(mine, { solveMs }) {
    await inGate(mine, (at) => {
      const there = readAnalysis(trainerRoot, mine.gameId);
      const doc = there.state === 'ok' ? there.doc : null;
      const rows = mergeRows(mine.rows, doc?.decisions);
      try {
        startable(there);
        writeAnalysis(trainerRoot, { gameId: mine.gameId, game: mine.game, decisions: rows,
          meta: { createdAt: doc?.meta.createdAt ?? at, updatedAt: at, savedAt: mine.savedAt, solveMs: (doc?.meta.solveMs ?? 0) + solveMs - mine.counted } });
      } catch { throw coded('LAB_ANALYSIS_UNWRITTEN', 'the analysis could not be put on record'); }
      mine.counted = solveMs;
      // (What another listener settled in the meantime is settled here too: it is not solved once more.)
      for (const [k, row] of rows.entries()) mine.rows[k] = row;
      mine.done = rows.filter((row) => row.status !== 'pending').length;
    });
  }
  async function driveRun(mine) {
    let end;
    try {
      end = await runAnalysis({ rows: mine.rows, plans: mine.plans, alive: () => run === mine, commit: (meta) => commitRun(mine, meta),
        solve: (plan) => (plan.kind === 'pushfold' ? analysePushFold(mine, plan) : analysePostflop(mine, plan)),
        onStep: (row) => { mine.current = row === null ? null : { id: row.id, street: row.street, kind: row.kind }; } });
    } catch { end = { state: 'failed', code: 'LAB_FAILED' }; }
    if (end !== null) endRun(mine, end.state, end.code);
  }
  const ANALYSIS_REFUSED = Object.freeze({ newer: 'LAB_ANALYSIS_NEWER', unavailable: 'LAB_ANALYSIS_UNAVAILABLE' });
  const startable = ({ state }) => { if (Object.hasOwn(ANALYSIS_REFUSED, state)) throw coded(ANALYSIS_REFUSED[state], 'the record on disk cannot be replaced'); };
  /** What a page is told of a tournament's prizes: the structure, and the host's own place with what it paid (a part of all). */
  async function termsToTell(gameId) {
    try {
      const { payouts, result } = await readTerms(gameId);
      return { shares: [...payouts.shares], result: result && { place: result.place, placeTo: result.placeTo, share: prizeForPlace(payouts, result.place, result.placeTo) / PAYOUT_SCALE } };
    } catch { return null; }
  }
  /** A finished tournament, read and planned: nothing of it is kept but what the analysis may know. */
  async function plannedGame(gameId, send) {
    const heard = () => { open(); if (send?.gone?.()) throw coded('CLIENT_GONE', 'nobody is waiting for the answer'); };
    if (!readGame || !readTerms) throw coded('NOT_FOUND');
    startable(readAnalysis(trainerRoot, gameId));
    // (The library's hands, with every card they show, are let go of here: what is planned is the reduced ones.)
    const { inputs, savedAt, game } = await (async () => {
      const { meta, hands, unreadable } = await readGame(gameId, { signal: reading.signal });
      heard();
      if (meta.mode !== 'tournament' || meta.status !== 'completed') throw coded('LAB_ANALYSIS_UNSUPPORTED', 'only a finished tournament is analysed');
      const reduced = analysisHands(hands);
      if (reduced.decisions > ANALYSIS_LIMITS.rows) throw coded('LAB_ANALYSIS_TOO_LARGE', 'too many decisions');
      return { inputs: reduced.inputs, savedAt: meta.savedAt, game: { seats: meta.seats, hands: hands.length + unreadable, unreadableHands: unreadable } };
    })();
    // (What it was played for is the whole game's: read once, and a game that does not say it is one that cannot be read.)
    const played = await readTerms(gameId);
    heard();
    if (played === null) throw coded('LAB_ANALYSIS_UNSUPPORTED', 'only a finished tournament is analysed');
    const terms = { shares: played.payouts.shares, antePercent: played.ante?.bbPercent ?? null };
    const pins = committedPins();
    const tables = { pair: pins.pair, triple: pins.triple, built: preflopTableStatus(tablesOptions()).triple === 'present' };
    const planned = await planRows(inputs, { chartOf, tables, terms }, async () => { await yieldTurn(); heard(); });
    return { planned, savedAt, game };
  }

  // ---- the preflop solve (#498 PR-B1, DESIGN §11.4–§11.9) ------------------------------------------------------
  // A solve of the preflop solver (training/preflop-solver/) in a solver child of its own. It meets the other kinds in three places
  // only: what holds the place (`occupied`), what clears it (`vacate`) and the end of the lab (`dispose`); and a flop start asks
  // the gate before it ends one. What it shows comes from a finished result, which is checked once, kept by its spec hash and never
  // changes: a live solve shows no value.
  const PREFLOP_PHASES = new Set(['preparing', 'iterating', 'encoding']);
  // What a child says of its solve, field by field: nothing else it says reaches what the service tells.
  function childStatus(status) {
    if (status === null || typeof status !== 'object') return null;
    const whole = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);
    const elapsed = typeof status.elapsedMs === 'number' && Number.isFinite(status.elapsedMs) && status.elapsedMs >= 0 ? status.elapsedMs : null;
    return { phase: PREFLOP_PHASES.has(status.phase) ? status.phase : null, iteration: whole(status.iteration), maxIterations: whole(status.maxIterations), elapsedMs: elapsed };
  }
  // The failures of a child that keep their code (DESIGN §11.5); any other is LAB_FAILED.
  const PREFLOP_FAILURES = new Set(['LAB_TIMEOUT', 'LAB_TOO_LARGE', 'PFLAB_TABLE_MISMATCH']);
  const cacheOptions = () => (preflopCacheDir === undefined ? {} : { dir: preflopCacheDir });
  const tablesOptions = () => (pushFoldTablesDir === undefined ? {} : { dir: pushFoldTablesDir });
  /** What anyone may be told of a preflop solve, live or over (a record): no gain, no value, no strategy. */
  function preflopMeta(entry) {
    const status = entry.status ?? {};
    return { solveId: entry.solveId, specHash: entry.specHash, state: entry.state, phase: status.phase ?? null, iteration: status.iteration ?? 0,
      maxIterations: status.maxIterations ?? null, elapsedMs: status.elapsedMs ?? null, limitMs: entry.limitMs ?? null, code: entry.code ?? null };
  }
  // The record of a solve that is over (the last few): the request it was solved for, read (a result does not carry the stacks
  // and the ante, DESIGN §11.5), and what became of it. A record does not change.
  function keepRecord(entry, state, code) {
    const status = entry.status ?? {};
    preRecords.set(entry.solveId, Object.freeze({ solveId: entry.solveId, specHash: entry.specHash, request: entry.request, identity: entry.identity, state, code,
      limitMs: entry.limitMs, status: Object.freeze({ phase: null, iteration: status.iteration ?? 0, maxIterations: status.maxIterations ?? null, elapsedMs: status.elapsedMs ?? null }) }));
    while (preRecords.size > preLimits.records) preRecords.delete(preRecords.keys().next().value);
  }
  /**
   * Ends the live preflop solve. Only while `entry` is the one in the place, and then all in this step: its deadline is let go of,
   * its record is kept (not when it was replaced: like a replaced postflop or push/fold solve, its id is then unknown), the place
   * is free and its child is retired (one that cannot be confirmed gone stays owned, and the next start is LAB_STUCK).
   */
  function endPreflop(entry, state, code = null) {
    if (entry !== pre) return entry.gone ?? Promise.resolve();
    clearTimeout(entry.watchdog);
    if (state !== 'replaced') keepRecord(entry, state, code);
    pre = null;
    return retire(entry, state);
  }
  // The finished solves this service holds, by spec hash (the most recent few; one not read for a while is let go of): each its result
  // and `losses`, what its nodes' decisions lose by themselves (#626), or null for a result that came without.
  function keepSolve(hash, solve) {
    const held = preKept.get(hash);
    if (held) clearTimeout(held.timer);
    preKept.delete(hash);
    const timer = setTimeout(() => { if (preKept.get(hash)?.timer === timer) preKept.delete(hash); }, preLimits.keptIdleMs);
    timer.unref?.();
    preKept.set(hash, { solve, timer });
    while (preKept.size > preLimits.kept) {
      const [oldest, { timer: old }] = preKept.entries().next().value;
      clearTimeout(old);
      preKept.delete(oldest);
    }
  }
  /**
   * The finished solve of a spec hash, { result, losses }: one held, or one of the cache (then held), or null. Its result is the one
   * asked for (checkResult), in the utility it was asked in (`utility`: the request's, undefined for chip EV; #498 PR-B2b).
   */
  function finishedSolve(hash, identity, seats, utility) {
    const held = preKept.get(hash);
    if (held) { keepSolve(hash, held.solve); return held.solve; }
    const read = readCachedSolve(hash, { expect: { identity, seats, utility }, ...cacheOptions() });
    if (read === null) return null;
    const { result, sha256 } = read;
    const solve = { result, losses: readCachedNodeLosses(hash, { resultSha256: sha256, nodes: result.nodes.length, ...cacheOptions() }) };
    keepSolve(hash, solve);
    return solve;
  }
  /** Its result alone, or null. */
  const finishedResult = (...asked) => finishedSolve(...asked)?.result ?? null;
  // A request read (DESIGN §11.1): its refusals are the lab's (an invalid one LAB_SPEC_INVALID; one not taken yet keeps its reason).
  // `utility`: the ICM utility of a request with prizes (#498 PR-B2b, DESIGN §13.2), undefined for chip EV.
  function preflopParsed(body) {
    try {
      const request = preflopLabRequest(body);
      const { spec, tables, hash, identity } = labSpecOf(request, { pins: committedPins(), gainTarget });
      return { request: Object.freeze({ ...request, stacks: Object.freeze([...request.stacks]), stacksBb: Object.freeze([...request.stacksBb]),
        ...(request.prizes === undefined ? {} : { prizes: Object.freeze([...request.prizes]) }) }), spec, tables, hash, identity, utility: labUtilityOf(request.prizes) };
    } catch (error) {
      if (error?.code === 'PREFLOP_SPEC_INVALID') throw coded('LAB_SPEC_INVALID', error.message);
      if (error?.code === 'PREFLOP_UNSUPPORTED') throw reasoned('PREFLOP_UNSUPPORTED', error.reason);
      throw error;
    }
  }
  // ---- a finished solve as where a postflop spot's ranges come from (#498 PR-C3, DESIGN §14.4): chip EV, solved to its gain target
  // (The tree of a result is made once and kept as long as the result is.)
  const preEnds = new WeakMap();
  /** A finished result with its request, its spec's tables and the ends of its tree (solved-ends.js `held`). `request`: a lab request as read. */
  function heldOf(request, result) {
    const { spec, tables } = labSpecOf(request, { pins: committedPins(), gainTarget });
    let ends = preEnds.get(result);
    if (ends === undefined) { ends = resultEnds({ spec, tables }, result); preEnds.set(result, ends); }
    return { request, result, tables, ends };
  }
  // The record of a solve that is done, of that id. (One that runs is not ready; a stopped one has no result; a failed one is told as it
  // failed: whoever else solved the same spec since, nothing of it is this one's.)
  function doneRecord(solveId) {
    const record = preRecords.get(solveId);
    if (!record) throw coded(pre?.solveId === solveId ? 'LAB_NOT_READY' : 'LAB_NOT_FOUND', 'no finished solve of that id');
    if (record.state !== 'done') throw coded(record.state === 'failed' ? record.code ?? 'LAB_FAILED' : 'LAB_NOT_FOUND', 'the solve has no result');
    return record;
  }
  function solveOfRecord(record) {
    const solve = finishedSolve(record.specHash, record.identity, record.request.seats, labUtilityOf(record.request.prizes));
    if (solve === null) throw reasoned('LAB_NOT_FOUND', 'gone');
    return solve;
  }
  /** The finished solves of two-seat games, as a played hand asks for them (training/solver/from-replay.js `solved`). None is started. */
  function preflopSolves() {
    const parsedOf = ({ stacksBb, anteBbPercent }) => preflopParsed({ seats: 2, stacksBb, anteBbPercent, payouts: null });
    return {
      treeOf(game) { const { spec, tables } = parsedOf(game); return buildTree(spec, tables); },
      find(game) {
        const { request, hash, identity } = parsedOf(game);
        const result = finishedResult(hash, identity, 2, undefined);
        if (result === null) return null;
        if (result.converged !== true) return { reason: 'preflop-unconverged' };
        const held = heldOf(request, result);
        return { reachOf: held.ends.reachOf, originOf: (history) => solvedOrigin(held, history) };
      },
    };
  }
  /** A preset spot from an end of a finished solve (`spot` with `preflop`). All of it is said inside the gate, whatever its street: a refusal is of the result. */
  async function spotOfSolve(input, send) {
    let parts;
    try {
      const record = doneRecord(input.preflop.id);
      if (record.request.prizes !== undefined) throw reasoned('LAB_SPEC_INVALID', 'preflop-icm');
      const source = solvedPresetSource(heldOf(record.request, solveOfRecord(record).result), input.preflop.history);
      if (source.reason !== undefined) throw reasoned('LAB_SPEC_INVALID', source.reason);
      parts = presetParts(solvedPresetSpot({ ...input, board: input.board ?? randomBoard(BOARD_CARDS[input.street] ?? 0) }, source));
      // (A range that the whole board leaves no hand of is refused before a spot is kept, as an edited one is; a flop's was prepared above.)
      if (parts.spec.street !== 'flop') prepareSpot(parts.spec);
    } catch (error) { return refuse(send, error); }
    return say([], send, () => presetSaid(parts));
  }

  // A finished result of the request, as a record of a new id (nothing is solved, nothing live is looked at), or null. `limitMs`: null
  // for a hit that took nothing; a start that took the place says the deadline it had (#498 PR-B2b review r5).
  function finishedRecord(parsed, limitMs = null) {
    const result = finishedResult(parsed.hash, parsed.identity, parsed.request.seats, parsed.utility);
    if (result === null) return null;
    const solveId = `${PREFLOP_MARK}${id()}`;
    keepRecord({ solveId, specHash: parsed.hash, request: parsed.request, identity: parsed.identity, limitMs,
      status: { iteration: result.iterations, maxIterations: parsed.spec.maxIterations, elapsedMs: null } }, 'done', null);
    return solveId;
  }
  const preflopMetaOf = (solveId) => {
    if (pre?.solveId === solveId) return preflopMeta(pre);
    const record = preRecords.get(solveId);
    if (!record) throw coded('LAB_NOT_FOUND', 'unknown solve');
    return preflopMeta(record);
  };
  // The tables a solve needs, by their size alone (nothing is read), before what it is let have is reckoned: a file of the wrong size
  // is never read (the read that follows reads only a file of the size the table has). The pair table comes with the repository (its
  // status says missing for a file of the wrong size too); the three-seat table is the user's to build.
  function preflopTablesThere(seats) {
    const { pair, triple } = preflopTableStatus(tablesOptions());
    if (pair !== 'present') throw Object.assign(coded('PFLAB_TABLE_MISSING', 'the two-seat all-in table is not there or is not of its size'), { table: 'pair' });
    if (seats < 3) return;
    if (triple === 'missing') throw Object.assign(coded('PFLAB_TABLE_MISSING', 'the three-seat all-in table is not there'), { table: 'triple' });
    if (triple !== 'present') throw Object.assign(coded('PFLAB_TABLE_MISMATCH', 'the three-seat all-in table is not the committed one'), { table: 'triple' });
  }
  const tableFileBytes = (table) => HEADER_BYTES + tableSpec(table).cells * tableSpec(table).recordBytes;
  // How a preflop start reads the tables (as tools/pushfold-tables.js reads them, through `readFileSync` alone): into a buffer of the
  // table's size, and no further. A file that is not of that size, though it was when its size was looked at, is read as no bytes
  // (PFLAB_TABLE_MISMATCH, as a file of the wrong size is): nothing past the table's size is ever read into this process.
  const tablesRead = {
    readFileSync(file) {
      const size = tableFileBytes(path.basename(file) === TRIPLE_FILE ? 3 : 2);
      const fd = fs.openSync(file, 'r');
      try {
        const bytes = Buffer.alloc(size);
        let length = 0;
        while (length < size) {
          const read = fs.readSync(fd, bytes, length, size - length, null);
          if (read === 0) break;
          length += read;
        }
        if (length < size || fs.readSync(fd, Buffer.alloc(1), 0, 1, null) > 0) return Buffer.alloc(0);
        return bytes;
      } finally { fs.closeSync(fd); }
    },
  };
  /**
   * What the solve is let have (PREFLOP_ALLOWANCE times its estimate) on the most threads it fits on and the factors it decomposes,
   * `{ threads, allowance, factors }`, or LAB_TOO_LARGE with what it needs on one: reckoned on a thread of its own
   * (tools/lab-preflop-admission.js, #614) from the memory and the threads there are, each read once, now. Other requests are answered
   * meanwhile, and a game is looked for on the live solve's timer (`follow`); this start keeps its turn, so no other takes the place.
   */
  async function preflopAdmit(parsed) {
    // (No thread is made while an earlier one, whose time was up, has not been confirmed gone: as for the solvers, `vacate`.)
    for (const earlier of admissions) {
      try { await earlier.end(); } catch { throw coded('LAB_STUCK', 'the thread of an earlier start could not be stopped'); }
      admissions.delete(earlier);
    }
    open(); // (the lab may have closed meanwhile, and waits only for the threads it knew of then)
    // (the model of an ICM solve holds more: the estimate counts it, as the child's does — #498 PR-B2b)
    const descriptor = labDescriptor(parsed.request.seats, { pair: tableFileBytes(2), triple: tableFileBytes(3) }, { icm: parsed.utility !== undefined });
    const limit = memory();
    const mine = makeAdmission({ spec: parsed.spec, tables: parsed.tables, descriptor, identity: parsed.identity, share: PREFLOP_ALLOWANCE, most: Math.max(1, threadsNow()), limit });
    admissions.add(mine);
    try {
      const admitted = await mine.answer;
      if (admitted.needed !== undefined) throw reasoned('LAB_TOO_LARGE', 'memory', { needed: admitted.needed, limit });
      return admitted;
    } finally { if (mine.gone) admissions.delete(mine); }
  }
  // What the child says. (A solve that is over was retired in the step that ended it: nothing it says after that is heard. A game is
  // looked for on the timer `follow` sets, as for a flop solve.)
  function attachPreflop(entry) {
    entry.worker.on('message', (message) => {
      if (entry.retired || !message || typeof message !== 'object') return;
      if (Number.isSafeInteger(message.notices) && message.notices > entry.heard && message.notices <= entry.notices) entry.heard = message.notices;
      if (message.event) {
        const status = childStatus(message.status);
        if (status) entry.status = status;
        if (message.event === 'done') collect(entry);
        else if (message.event === 'factors') keepFactors(entry, message);
        else if (message.event === 'failed') void endPreflop(entry, 'failed', failedAs(entry, PREFLOP_FAILURES.has(message.code) ? message.code : 'LAB_FAILED'));
        return;
      }
      const waiter = entry.pending.get(message.id);
      if (!waiter) return;
      entry.pending.delete(message.id);
      clearTimeout(waiter.timer);
      if (message.ok) {
        const status = childStatus(message.result?.status);
        if (status) entry.status = status;
        waiter.resolve(message.result);
      } else waiter.reject(coded('LAB_FAILED', 'the solver refused'));
    });
    const lost = () => { void endPreflop(entry, 'failed', failedAs(entry, 'LAB_FAILED')); };
    entry.worker.on('error', lost);
    entry.worker.on('exit', () => { entry.exited = true; entry.left?.(); lost(); });
    // Last: a listener added after unref() would hold the event loop again, and with it the study service.
    entry.worker.unref?.();
  }
  // The factors a solve decomposed, for the next that wants them (#614): what its child was asked for, once, and only the pinned bytes. A
  // write that fails is let be.
  function keepFactors(entry, { key, bytes }) {
    const { wanted } = entry;
    entry.wanted = null;
    if (wanted !== null && key === wanted) writeCachedFactors(key, bytes, factorsPin(key), cacheOptions());
  }
  // Owns a solver child for the solve and starts it. Nothing waits for the child: what becomes of the solve is told by its state.
  function startPreflop(parsed, admitted, tables, factors) {
    const deadlineMs = preflopDeadlineMs(preLimits, parsed.request.seats, parsed.utility);
    const entry = { solveId: `${PREFLOP_MARK}${id()}`, specHash: parsed.hash, request: parsed.request, identity: parsed.identity, utility: parsed.utility, worker: createWorker(),
      pending: new Map(), next: 0, state: 'starting', status: null, failed: null, retired: false, gone: null, exited: false, flop: false,
      // (No question to it waits longer than the solve may take: its own deadline comes first.)
      bounds: { replyMs: deadlineMs + preLimits.graceMs }, limitMs: deadlineMs, graceMs: preLimits.graceMs, startedAt: monotonic(),
      workers: admitted.threads, active: playing() ? 1 : admitted.threads, notices: 0, heard: 0, lookedAt: performance.now(),
      // (the factors its child is asked for, until it says them)
      wanted: factors !== null && factors.bytes === null ? factors.key : null };
    owned.add(entry);
    attachPreflop(entry);
    pre = entry;
    // One deadline for the whole solve, from now, whatever it says meanwhile.
    entry.watchdog = setTimeout(() => { void endPreflop(entry, 'failed', 'LAB_TIMEOUT'); }, deadlineMs + preLimits.graceMs);
    entry.watchdog.unref?.();
    // The start goes first: the child picks its job by its first message (tools/lab-solver-child.js). The utility only for a solve in
    // prize money (#498 PR-B2b, DESIGN §13.2): a chip start is B2a's message, the same bytes.
    const { seats, stacks, ante } = parsed.request;
    const request = { seats, stacks: [...stacks], ante, gainTarget, ...(parsed.utility === undefined ? {} : { utility: parsed.utility }) };
    ask(entry, 'preflopStart', { request, specHash: parsed.hash, tables, deadlineMs,
      workers: admitted.threads, active: entry.active, maxBytes: admitted.allowance, ...(factors === null ? {} : { factors }) })
      .then(() => { if (pre === entry && entry.state === 'starting') entry.state = 'running'; }, () => { void endPreflop(entry, 'failed', failedAs(entry, 'LAB_FAILED')); });
    // A game of this store is looked for from now on, as for a flop solve: from the request after it is noticed, one thread.
    follow(entry);
    return entry;
  }
  // Past the solve's absolute deadline: its start, deadline and grace, on the monotonic clock (a deadline whose timer has not run yet
  // counts all the same). A failure heard then is the solve's timeout, as a result heard then is not committed: whatever the child
  // said, or however it ended, it was heard after the solve had run out of time.
  const pastDeadline = (entry) => monotonic() - entry.startedAt > entry.limitMs + entry.graceMs;
  const failedAs = (entry, code) => (pastDeadline(entry) ? 'LAB_TIMEOUT' : code);
  // A solve that is done is asked for its result; what comes back is committed, or nothing is.
  function collect(entry) {
    entry.state = 'finishing';
    ask(entry, 'result').then((answer) => { commit(entry, answer); }, () => { void endPreflop(entry, 'failed', failedAs(entry, 'LAB_FAILED')); });
  }
  /**
   * The commit of a solve's result, in one synchronous step, only while it is the solve in the place and within its absolute
   * deadline (start, deadline and grace, on the monotonic clock: a deadline whose timer has not run yet counts all the same). The
   * result is checked (checkResult), written to the cache (a write that fails is let be), held, and the solve is done. A result
   * that fails a check is nowhere and the solve failed; one that comes after the solve was replaced, stopped or ended is nowhere.
   * (#626) The losses of its nodes, when the child gave them whole, are held and written beside it, under the hash of the bytes that
   * were written: the solve is done with them or without.
   */
  function commit(entry, answer) {
    if (entry !== pre) return;
    const bytes = answer?.bytes;
    if (pastDeadline(entry)) { void endPreflop(entry, 'failed', 'LAB_TIMEOUT'); return; }
    let result = null;
    try { result = decodeResult(bytes); } catch { result = null; }
    if (result === null || !checkResult(result, { hash: entry.specHash, identity: entry.identity, seats: entry.request.seats, utility: entry.utility })) { void endPreflop(entry, 'failed', 'LAB_FAILED'); return; }
    const seen = {};
    writeCachedResult(entry.specHash, bytes, { seen, ...cacheOptions() });
    let losses = null;
    try {
      // (a copy: what came may lie in the memory of the whole message, the result's bytes with it, and is held as long as the result)
      if (nodeLossesOk(answer.nodeLosses, result.nodes.length)) losses = answer.nodeLosses.slice();
    } catch { /* the result is whole without them */ }
    keepSolve(entry.specHash, { result, losses });
    // (a result that was not written has told no hash: nothing is written for it)
    if (losses !== null) writeCachedNodeLosses(entry.specHash, losses, { resultSha256: seen.sha256, ...cacheOptions() });
    void endPreflop(entry, 'done');
  }

  // ---- the surface ------------------------------------------------------------------------------------------
  const service = {
    /**
     * What the page needs to offer choices and to word its notices; no chart content. `solvedRanges`: the page asks whether a spot's ranges may come from
     * a finished preflop solve (#498 PR-C3): said only to who asks.
     */
    presets({ solvedRanges = false } = {}) {
      open();
      // (`labViews`: this service answers the lab's views, the flop's trainer and played flop decisions, and tournament spots from
      // the form — #445 PR-D. A page asks for none of it of a service that does not say so.)
      return { ...presetOptions(), boardCards: { ...BOARD_CARDS }, edit: true, trainerLog: true, labViews: 1,
        limits: { maxIterations: limits.maxIterations, defaultIterations: { ...limits.defaultIterations }, goalShare: limits.goalShare,
          convergedShare: CONVERGED_SHARE, supportShare: SOLUTION_LIMITS.supportShare, reachShare: SOLUTION_LIMITS.reachShare, bands: { ...DISPLAY_BANDS },
          maxPotBb: SPOT_LIMITS.maxPotBb, deadlineMs: limits.deadlineMs,
          // What a solve of each street may take, and what a flop solve may be asked to take of this machine.
          streets: Object.fromEntries(SOLVED_STREETS.map((street) => {
            const { deadlineMs, defaultIterations, maxIterations, replyMs } = boundsOf(street);
            return [street, { deadlineMs, defaultIterations, maxIterations, replyMs }];
          })),
          memory: { bytes: memory(), total: totalMemory(), defaultShare: MEMORY_SHARES.least, maxShare: MEMORY_SHARES.most },
          threads: { default: Math.min(threadsNow(), maxThreads), max: maxThreads },
          flopShape: { maxActions: FLOP_MAX_ACTIONS, deepFrom: FLOP_DEEP_FROM }, queueMs: limits.queueMs },
        limitsVersion: LIMITS_VERSION,
        replay: readHand !== null,
        // Locks set by hand on a node (#487 PR-C): a page offers them only to a service that says so (an older one refuses `locks`).
        locks: 1,
        // An opponent seat's observed tendencies (#487 PR-C): offered where played games are (said only there: elsewhere the
        // presets are main's and `locks`).
        ...(readHand !== null && replays !== null ? { tendency: true } : {}),
        // The push/fold and ICM tabs: which all-in tables there are (a size check; nothing is read). No chart content.
        pushFold: { tables: pushFoldTablesStatus({ ...(pushFoldTablesDir === undefined ? {} : { dir: pushFoldTablesDir }) }) },
        // The large-field ICM tab: the deadlines the page waits for (no chart content).
        fieldIcm: { fieldMs: ICM_LIMITS.fieldMs, fgsMs: ICM_LIMITS.fgsMs },
        // The bots a turn or river solve may be asked against (#487): personas of the catalog, by name.
        exploit: { policies: [...EXPLOIT_POLICY_IDS] },
        // Spots of three players (#521): what one may be made of, and how long its solve may last. A service without it makes none.
        threeway: { ...threewayPresetOptions(), deadlineMs: { ...THREEWAY_DEADLINES }, takes: THREEWAY_TAKES },
        // The preflop tab (#498 PR-B1): what a request may name and how long a solve may take. A service without it has no tab.
        preflop: { seats: { min: 2, max: 9 }, stacksBb: { min: LAB_STACK_BB.min, max: LAB_STACK_BB.max }, ante: { min: LAB_ANTE_PERCENT.min, max: LAB_ANTE_PERCENT.max },
          deadlines: { headsUp: preLimits.deadlineMs.headsUp, more: preLimits.deadlineMs.more, graceMs: preLimits.graceMs } },
        ...(solvedRanges ? { solvedRanges: 1 } : {}) };
    },

    /** Whether lab content may be shown right now. Writes nothing. */
    async gate() {
      open();
      try { await patient(() => gate(storeDir, { clock: () => new Date(now()).toISOString() })); } catch (error) {
        if (error.code === 'GRID_LOCKED' || error.code === 'STUDY_BUSY') return { locked: true, code: error.code };
        // The drill lock is held by something else right now: nothing is known, ask again later.
        if (error.code === 'LOCKED') return { locked: false, retry: true };
        throw error;
      }
      return { locked: false };
    },

    /**
     * A preset spot. The chart views it rests on are recorded before its ranges are sent. A flop spot is made only when its
     * tree is one the lab solves (training/solver/flop-limits.js), and comes with what a solve of it takes (`estimate`).
     */
    async spot(input, send) {
      open();
      if (input.players !== undefined) return threewaySpot(input, send);
      // (`preflop: { id, history }`, #498 PR-C3: its ranges come from that end of a finished preflop solve, and no chart is read.)
      if (input.preflop !== undefined) return spotOfSolve(input, send);
      const flop = input.street === 'flop';
      let parts;
      try {
        parts = presetParts(preset({ ...input, board: input.board ?? randomBoard(BOARD_CARDS[input.street] ?? 0) }, chartOf));
      } catch (error) { if (flop) return refuse(send, error); throw translate(error); }
      const { spotKeys } = parts.made;
      if (flop) return say(spotKeys, send, () => presetSaid(parts));
      let payload;
      await release(spotKeys, handing(send, () => { payload = presetSaid(parts); send(payload); }));
      return payload;
    },

    /**
     * A new spot that is a preset spot with other starting ranges (the range editor). The spot asked about is never
     * changed: an edit always makes a spot of its own, whose solve is a solve of its own. Its content passes the gate
     * with the charts of the spot it came from (the editor starts from them).
     */
    async editSpot(input, send) {
      open();
      const { spotId, ranges } = requestFields(input, ['spotId', 'ranges']);
      const flop = namesFlop(spotId);
      let base;
      let spec;
      let digest;
      let kernelSpot;
      try {
        const copies = editedRanges(ranges, namesThreeway(spotId) ? 3 : 2);
        base = spotFor(spotId);
        if (!editable(base)) throw coded('LAB_SPEC_INVALID', 'only a preset spot is edited');
        const three = ofThree(base.spec);
        // (Of three, whether a side pot is played for depends on the ranges too: it is asked again, as of the spot itself.)
        if (three) ({ spec, spot: kernelSpot } = threewayPlan({ ...base.spec, ranges: copies }));
        else spec = normalizeSpec({ ...base.spec, ranges: copies });
        digest = three ? null : digestOf(spec);
        // Refused here, before anything is kept or written: ranges that cannot be dealt together on the board, or a
        // spot past the memory limit. The tree is built again when the solve starts. (A flop's tree is the one its spot
        // was made with, so its shape is taken already; whether its solve fits in memory, the solve says.)
        if (flop) kernelSpot ??= kernelSpotOf(spec); else prepareSpot(spec);
      } catch (error) { if (flop) return refuse(send, error); throw translate(error); }
      const edited = spec.ranges.map((range, side) => !sameRange(range, base.defaults[side]));
      const context = ofThree(spec) ? editedThreewayContext(base.context, edited) : { ...base.context, edited };
      if (flop) {
        return say(base.spotKeys, send, () => {
          const estimate = estimateOf({ spec, context }, kernelSpot, settingsOf(true, {}));
          return { spotId: keep({ spec, digest, context, hero: null, spotKeys: base.spotKeys, defaults: base.defaults }),
            spec: handed(spec), context: handed(context), defaults: handed(base.defaults), estimate };
        });
      }
      let payload;
      await release(base.spotKeys, handing(send, () => {
        payload = { spotId: keep({ spec, digest, context, hero: null, spotKeys: base.spotKeys, defaults: base.defaults }),
          spec: handed(spec), context: handed(context), defaults: handed(base.defaults) };
        send(payload);
      }));
      return payload;
    },

    /** The starting ranges of a preset spot and the ones it was made with, for the range editor. */
    async spotRanges(input, send) {
      open();
      const { spotId } = requestFields(input, ['spotId']);
      let entry;
      try {
        entry = spotFor(spotId);
        if (!editable(entry)) throw coded('LAB_SPEC_INVALID', 'only a preset spot is edited');
      } catch (error) { if (namesFlop(spotId)) return refuse(send, error); throw error; }
      if (namesFlop(spotId)) return say(entry.spotKeys, send, () => ({ spotId, ranges: handed(entry.spec.ranges), defaults: handed(entry.defaults) }));
      let payload;
      await release(entry.spotKeys, handing(send, () => {
        payload = { spotId, ranges: handed(entry.spec.ranges), defaults: handed(entry.defaults) };
        send(payload);
      }));
      return payload;
    },

    /**
     * Refuses a request that names a flop, with `error`, as everything about a flop is said: inside the gate. One that was
     * refused there already, or by the gate itself, is not refused again.
     */
    async refuse(error, send) {
      if (said.has(error)) throw error;
      return refuse(send, error);
    },
    /** Whether a trainer answer now would be one to a flop solve (which asked nothing). It is known of a closed lab too. */
    answersFlop: () => lastWasFlop,
    /**
     * Asks the gate before anything is done for a request that names a flop. What keeps it out is said there (`send.refuse`),
     * and thrown. Its place among the requests to go on and to stop is where it was told apart (`send.turn`), however long it waits here.
     */
    async enter(send) { open(); arrive(send); await passes(send, () => {}); },
    arrive,

    /**
     * What a solve of a spot takes with these settings, and whether it is one the machine may give (`fits`). Its numbers
     * come from the spot's ranges, so they are worked out and handed over inside the gate; no chart view is recorded (the
     * ranges were shown when the spot was made).
     */
    async estimate({ spotId, threads: count = null, memoryShare = null }, send) {
      open();
      let entry;
      let kernelSpot;
      let settings;
      try {
        entry = spotFor(spotId);
        const flop = namesFlop(spotId);
        settings = settingsOf(flop, { threads: count, memoryShare });
        if (!flop) prepareSpot(entry.spec);
        kernelSpot = kernelSpotOf(entry.spec);
      } catch (error) { return refuse(send, error); }
      // (Of a spot that is still there as it is said: one let go of while the gate was asked is not found any more.)
      return say([], send, () => { spotFor(spotId); return { estimate: estimateOf(entry, kernelSpot, settings) }; });
    },

    /**
     * The host's postflop decisions of a played hand and whether each can be solved. No chart content. `ante`: those of a hand
     * with a big-blind ante may be (#587); without it every one of them is refused for it.
     */
    async hand({ gameId, handNo, ante = false }) {
      open();
      if (!readHand) throw coded('NOT_FOUND');
      const dto = await readHand(gameId, handNo);
      open();
      // The list is worked out on the listener's thread, one decision at a time, with a turn for everything else
      // between two (#360): a decision costs at most its own ranges and tree.
      const decisions = [];
      for (const row of replayDecisionRows(dto.replay, chartOf, { ante })) {
        decisions.push(row);
        await yieldTurn();
        open();
      }
      return { gameId, handNo, bigBlind: Number.isInteger(dto.replay?.blinds?.[1]) ? dto.replay.blinds[1] : null, decisions };
    },

    /**
     * A played hand's flop decisions, each with whether the lab can solve it (`street=flop`, #445 PR-D): said inside the gate,
     * which was passed as the request came in, with what the hand's replay could not be read for. (The list of its turn and
     * river decisions is what it always was: `hand`.) `ante` as there.
     */
    async handFlop({ gameId, handNo, ante = false }, send) {
      open();
      let list;
      try {
        if (!readHand) throw coded('NOT_FOUND');
        const dto = await readHand(gameId, handNo);
        open();
        const decisions = [];
        for (const row of replayDecisionRows(dto.replay, chartOf, { streets: FLOP_STREETS, ante })) {
          if (row.street === 'flop') decisions.push(row);
          await yieldTurn();
          open();
        }
        // (Whether the hand is of a tournament: what a decision of it is solved for, its spot says.)
        list = { gameId, handNo, bigBlind: Number.isInteger(dto.replay?.blinds?.[1]) ? dto.replay.blinds[1] : null, decisions, tournament: dto.game?.mode === 'tournament' };
      } catch (error) { return refuse(send, error); }
      return say([], send, () => list);
    },

    /**
     * A played hand's flop, turn and river decisions, each with whether it may be asked for with the ranges of a finished preflop solve (`ranges=preflop`,
     * #498 PR-C3): a two-seat table's, with or without an ante. Whether there is such a solve is not looked at (the request for a
     * decision without one is answered `preflop-unsolved`). Said inside the gate, as `handFlop`. A larger table has none: `table: 'more'`.
     */
    async handSolved({ gameId, handNo }, send) {
      open();
      let list;
      try {
        if (!readHand) throw coded('NOT_FOUND');
        const dto = await readHand(gameId, handNo);
        open();
        const more = Object.keys(dto.replay?.startStacks ?? {}).length > 2;
        const decisions = [];
        if (!more) for (const row of replayDecisionRows(dto.replay, chartOf, { streets: [...FLOP_STREETS, ...REPLAY_STREETS], solved: { treeOf: preflopSolves().treeOf } })) {
          decisions.push(row);
          await yieldTurn();
          open();
        }
        list = { gameId, handNo, bigBlind: Number.isInteger(dto.replay?.blinds?.[1]) ? dto.replay.blinds[1] : null, decisions, tournament: dto.game?.mode === 'tournament', ...(more ? { table: 'more' } : {}) };
      } catch (error) { return refuse(send, error); }
      return say([], send, () => list);
    },

    /**
     * The spot of one played decision, or why there is none. `street: 'flop'` asks for a flop decision's (#445 PR-D): said
     * inside the gate, which was passed as the request came in, in the same order (the tree, the replay, the decision), the
     * hand's replay read in there too. Without it, what it always was: a turn or river decision's, whatever the id says.
     * `prizes`: a tournament hand's is solved for what it was played for, and `context.prizes` says what that is (playedFor).
     * `ante`: a hand with a big-blind ante is solved too, the ante dead money in its pot and the ranges those of the chart, which
     * knows none (`context.ranges.projection` names it); without it such a hand is refused for it.
     */
    async handSpot({ gameId, handNo, decisionId, tree = 'standard', street = null, prizes = false, ante = false, ranges = null }, send) {
      open();
      // (`ranges: 'preflop'`, #498 PR-C3: with the ranges of a finished preflop solve of the hand's own game, in chips.)
      if (ranges === 'preflop') return handSpotInside({ gameId, handNo, decisionId, tree, flop: street === 'flop', preflop: true }, send);
      if (street === 'flop') return handSpotInside({ gameId, handNo, decisionId, tree, prizes, ante }, send);
      if (!readHand) throw coded('NOT_FOUND');
      if (!Object.hasOwn(TREE_PRESETS, tree)) throw coded('LAB_SPEC_INVALID', 'tree preset');
      const dto = await readHand(gameId, handNo);
      let made;
      try { made = replaySpot(dto.replay, decisionId, chartOf, { tree, ante }); } catch (error) { throw translate(error); }
      if (!made.eligible) {
        // Why a decision cannot be solved says nothing a chart holds.
        const refusal = { eligible: false, reason: made.reason };
        open();
        send(refusal);
        return refusal;
      }
      const { spec, context } = await playedFor({ gameId, decisionId, prizes, ante }, dto, made);
      // Before the gate, as for a preset spot.
      let digest;
      try { digest = digestOf(spec); } catch (error) { throw translate(error); }
      let payload;
      await release(made.spotKeys, handing(send, () => {
        payload = { eligible: true, spotId: keep({ spec, digest, context, hero: made.hero, spotKeys: made.spotKeys }),
          spec: handed(spec), context: handed(context), hero: handed(made.hero) };
        send(payload);
      }));
      return payload;
    },

    /**
     * Starts or continues the solve of a spot. One solve lives at a time. Asking for more iterations of the live
     * solve continues it. A different spot takes its place only when the caller names the live solve in `replace`
     * (the solve it started itself): another tab's solve is not evicted behind its back (LAB_OCCUPIED).
     *
     * A flop solve may be asked for with settings (`threads`, `memoryShare`), which stay with it: the same spot with others,
     * or with none (the lab's own), is another solve. It is said to be `starting` inside the gate that admitted it; how it went, its status says.
     *
     * A turn or river solve may be asked against a bot (`exploit: { policyId, side }`, #487): the same spot with another
     * bot, or with none, is another solve too, so a solve goes on only when the spot and the bot are both its own. Every
     * request about it names the same bot (the page sends it with each).
     */
    async solve({ spotId, iterations, replace = null, threads: count = null, memoryShare = null, solveId = null, exploit: given = null, locks: lockGiven = null, basis = null }, send) {
      open();
      if (namesFlop(spotId)) return solveFlop({ spotId, iterations, replace, solveId, threads: count, memoryShare, exploit: given, locks: lockGiven, basis }, send);
      // (Only a flop solve goes on by its id.)
      if (solveId !== null) throw coded('USAGE', 'a flop solve goes on by its id and its target alone');
      const entry = spotFor(spotId);
      settingsOf(false, { threads: count, memoryShare });
      const exploit = readExploit(given);
      // Counted before the live solve is touched: a request refused here changes nothing.
      if (lockGiven === null && basis !== null) throw reasoned('LAB_SPEC_INVALID', 'locks');
      const manual = lockGiven === null ? null : readManualLocks(entry, lockGiven, basis, exploit);
      const bot = exploit === null ? null : botOf(entry, exploit);
      const target = Math.min(limits.maxIterations, iterations ?? limits.defaultIterations[entry.spec.street]);
      const forFlop = namesFlop(replace);
      if (!forFlop) flopInTheWay(replace);
      const turn = () => turnOf(forFlop, send, async () => {
        open();
        const live = alive();
        // A solve goes on when it is the one asked for: the same spot, the same bot or none, and no locks set by hand — or,
        // asked with locks all kept, the very solve named in `replace` with those locks (design §4.3: its locks are what the
        // request keeps, and another tab may have put others in its place).
        const same = live && live.spotId === spotId && (manual === null ? sameBot(live.bot, exploit) && live.locks === null
          : manual.fresh < 0 && replace === live.solveId && live.locks !== null && sameLocks(live.locks, manual.items));
        if (same) {
          touch();
          if (goesOn(live, target)) await goOn(live, target);
          return progress(live);
        }
        // Locks set by hand: made and admitted from the solve in `replace` before it goes (lockPlan).
        const plan = manual === null ? null : await lockPlan(entry, manual, replace, send);
        // (One against a bot that would not fit ends nothing; one that fits is started with the limit it was let in with.)
        const admitted = bot ? fitsBot(entry.spec, bot) : plan ? plan.limit : null;
        await clearPlace(replace, send);
        // (The flop's solver took its time to be gone.)
        if (forFlop) await passes(send, () => {});
        // (Looked at in the very step in which the solver is made: a lab that closes owns none it does not know of.)
        open();
        const fresh = own(spotId, entry, 'running', bot);
        if (plan) fresh.locks = heldLocks(plan);
        try {
          fresh.workers = threadsNow();
          fresh.active = playing() ? 1 : fresh.workers;
          const started = await ask(fresh, 'start', { spec: entry.spec, target, goal: limits.goalShare, deadlineMs: limits.deadlineMs, workers: fresh.workers, active: fresh.active, maxBytes: admitted ?? memory(),
            ...(bot ? { exploit: handed(bot.request) } : {}), ...(plan ? { locks: plan.list } : {}) });
          // A solver that took the start of a solve against a bot says so, with the digest of what it was asked and how many
          // decisions it locks: one that answers otherwise (main's, which would solve the spot without the bot) is let go of.
          if (bot) {
            const locked = lockedOf(started?.locked);
            if (!locked || locked.nodes !== bot.nodes || locked.hash !== bot.hash) throw coded('LAB_FAILED', 'the solver did not take the bot');
          }
          // So does one that took locks set by hand, and every content answer of it says the same (answered).
          if (plan) {
            const locked = lockedOf(started?.locked);
            if (!locked || locked.nodes !== plan.nodes || locked.hash !== plan.hash) throw coded('LAB_FAILED', 'the solver did not take the locks');
            fresh.locked = locked;
          }
        } catch (error) {
          await retire(fresh, 'failed to start');
          throw translate(error);
        }
        if (closed || fresh.retired) { await retire(fresh, 'closed'); throw coded(closed ? 'LAB_NOT_FOUND' : 'LAB_FAILED', 'the solve did not start'); }
        solve = fresh;
        lastWasFlop = false;
        watch(fresh);
        touch();
        return progress(fresh);
      });
      if (!forFlop) return turn();
      // It took a flop's place, or asked for it: that is said as everything of a flop is, from the solve as it is by then.
      const made = await turn();
      return (await say([], send, () => ({ solve: progress(standing(made.solveId), true) }))).solve;
    },

    /**
     * Progress of the live solve: iterations, how far from equilibrium, whether it still runs. No content; of a flop solve
     * all the same it is said through the gate (a promise, and `send` is called).
     */
    status(solveId, send) {
      open();
      const known = () => { if (!solve || solve.solveId !== solveId) throw coded('LAB_NOT_FOUND', 'unknown solve'); return progress(solve, namesFlop(solveId)); };
      if (solve?.solveId === solveId) touch();
      if (namesFlop(solveId)) return say([], send, () => ({ solve: known() })).then((payload) => payload.solve);
      return known();
    },

    /** Stops the solve after the iteration in hand: a flop's during a measurement run too, though that is not said then. */
    async stop(solveId, send) {
      open();
      if (namesFlop(solveId)) {
        try {
          const entry = liveSolve(solveId);
          entry.stopTurn = send?.turn ?? (turns += 1);
          if (entry.state === 'starting') { await entry.started; liveSolve(solveId); }
          await askToStop(entry);
        } catch (error) { return refuse(send, error, () => { standing(solveId); }); }
        return (await say([], send, () => ({ solve: progress(standing(solveId), true) }))).solve;
      }
      const entry = liveSolve(solveId);
      await ask(entry, 'stop');
      return progress(entry);
    },

    /**
     * One node of the solution. `extra` and `equity` (each true when asked for; with them `revision` is required by the
     * route) add what the lab's views read besides (training/solver/views.js): computed afresh, never kept, and said
     * beside the node, which is the same node.
     */
    node({ solveId, path, side = null, hand = null, detail = null, revision = null, extra = false, equity = false }, send) {
      const more = extra === true || equity === true;
      if (namesThreeway(solveId)) {
        open();
        if (more) return refuseThree(solveId, 'threeway-views', send);
        // (A read of three waits for the one before it: its time is counted from when it is sent.)
        return flopContent(solveId, 'node', { path, side, hand, detail, revision }, send, (result) => ({ node: result.node }), { long: true, revision });
      }
      const body = { path, side, hand, detail, revision, ...(more ? { extra: extra === true, equity: equity === true } : {}) };
      return content(solveId, 'node', body, (result) => ({ node: result.node, ...(extra === true ? { extra: result.extra } : {}),
        ...(equity === true ? { equity: result.equity } : {}) }), send, { long: equity === true || (hand !== null && namesFlop(solveId)), revision: more ? revision : null, views: more });
    },

    /** One action of one hand against the solution, with the node it was taken at. Nothing is recorded. */
    grade({ solveId, path, side, hand, action, revision = null }, send) {
      if (namesThreeway(solveId)) { open(); return refuseThree(solveId, 'threeway-trainer', send); }
      // (A loss of the whole pool is worked out of the solver's unrounded one: an answer without that is none.)
      const said = (result, entry) => ({ grade: publicGrade(result.grade, entry.entry) });
      return content(solveId, 'grade', { path, side, hand, action, revision }, said, send, { long: namesFlop(solveId), revision: namesFlop(solveId) ? revision : null, sound: said });
    },

    /**
     * A training question from the solution: a hand, the play so far and the actions on offer. A question of a preset
     * spot's solve the record can describe (`recordable`) carries a `questionId`, issued as it leaves: the one the lab
     * takes an answer to (`answer`). So does one of a flop solve's, and one of a tournament spot's when the page asks for it
     * (`apart`, a page of the lab's views): their answers are kept apart (`recordableApart`). Asked without it, a tournament
     * spot's question is what it was before #445 PR-D, byte for byte: graded, with no id.
     */
    async deal({ solveId, side = null, revision = null, apart = false }, send) {
      open();
      if (namesThreeway(solveId)) return refuseThree(solveId, 'threeway-trainer', send);
      // A flop solve's question is drawn one strategy at a time (a long read), at the revision asked for.
      if (namesFlop(solveId)) {
        return flopContent(solveId, 'deal', { side, seed: dealSeed(), revision }, send, (result, entry) => {
          const question = handed(result.question);
          // (Asked without a revision, which the route does not let through, it is of the revision it was drawn at.)
          if (recordableApart(entry.entry)) question.questionId = issue(entry, result.question, revision ?? result.status.revision);
          return { question };
        }, { long: true, revision });
      }
      const entry = liveSolve(solveId);
      const result = await answered(entry, 'deal', { side, seed: dealSeed(), revision });
      const asked = result.status.revision;
      let payload;
      await release(entry.entry.spotKeys, handing(send, () => {
        const question = handed(result.question);
        // (An answer against a bot is not one of the trainer record's: its question has no id to answer it by.)
        // (Nor is one of a solve with locks set by hand, whatever spot it is of.)
        if (((recordable(entry.entry) && !entry.bot) || (apart === true && recordableApart(entry.entry))) && !entry.locks) question.questionId = issue(entry, result.question, asked);
        payload = { question, ...botFacts(entry, result), solve: progress(entry, true) };
        send(payload);
      }), unchanged(entry, asked));
      return payload;
    },

    /**
     * The answer to a question this lab issued, graded against the solution it came from (the lab's own record of the
     * question: nothing the caller says about it is used). The first answer is recorded in the trainer record as it
     * leaves; the same answer again gets the same reply and no other row, another action LAB_ANSWERED.
     */
    async answer({ questionId, action } = {}, send) {
      open();
      if (namesFlop(questionId)) return flopAnswer(questionId, action, send);
      // A flop solve's questions have flop ids: a bare one is none of them; which of the two refusals it is, the gate decides.
      if (lastWasFlop) {
        return say([], send, () => {
          if (!alive()) throw coded('LAB_NOT_FOUND', 'no live solve');
          throw coded('LAB_QUESTION_GONE', 'that question can no longer be answered');
        });
      }
      const entry = solve;
      if (!entry || entry.retired || entry.failed) throw coded('LAB_NOT_FOUND', 'no live solve');
      const asked = typeof questionId === 'string' ? entry.questions.get(questionId) : undefined;
      if (!asked) throw coded('LAB_QUESTION_GONE', 'that question can no longer be answered');
      touch();
      const same = unchanged(entry, asked.revision);
      same();
      // Inside the lock, before anything is written: the solve has not moved, the question is still on the table, and
      // an answer that got there first decides (the same action is sent its reply, another refused).
      const still = () => {
        same();
        if (entry.questions.get(questionId) !== asked) throw coded('LAB_QUESTION_GONE', 'that question can no longer be answered');
        if (asked.outcome && asked.outcome.action !== action) throw coded('LAB_ANSWERED', 'that question has been answered');
      };
      if (asked.outcome) {
        if (asked.outcome.action !== action) throw coded('LAB_ANSWERED', 'that question has been answered');
        let again;
        await release(entry.entry.spotKeys, handing(send, () => { again = handed(asked.outcome.reply); send(again); }), still);
        return again;
      }
      let result;
      try {
        result = await ask(entry, 'grade', { path: asked.path, side: asked.side, hand: asked.hand, action, revision: asked.revision });
      } catch (error) {
        // A worker that ended (or stopped answering) while it graded: what became of the solve says what to tell.
        same();
        throw translate(error);
      }
      let reply;
      const deliver = handing(send, (at) => {
        if (asked.outcome) { reply = handed(asked.outcome.reply); send(reply); return; }
        // What the record adds to the hold (#363), and of it (#378) the CPU time this process spent (the work that
        // grows with the record: read, check, cut, serialize, copy and compare; waiting on the disk is not in it) and
        // the wall time of each step of the write. Platform diagnostics only, like the hold itself: none of it can
        // stop the reply (a CPU time that cannot be read is null). The wall time is the record call alone; the CPU is
        // read just outside it.
        const timing = {};
        const cpuBefore = cpuMs();
        const started = performance.now();
        const recorded = record(at, entry, asked, result, timing);
        deliver.trainerMs = performance.now() - started;
        const cpuAfter = cpuMs();
        deliver.trainerCpuMs = cpuBefore === null || cpuAfter === null || cpuAfter < cpuBefore ? null : cpuAfter - cpuBefore;
        deliver.trainerSteps = timing;
        reply = { grade: publicGrade(result.grade), recorded, solve: progress(entry, true) };
        asked.outcome = { action, reply: handed(reply) };
        send(reply);
      });
      await release(entry.entry.spotKeys, deliver, still);
      return reply;
    },

    /** The trends of the trainer record (no chart content: nothing is recorded as viewed). */
    /**
     * An opponent seat's observed tendencies (#487 PR-C, design §4.7): the public actions of the chosen seats (`[{ gameId,
     * playerId }]`, 1–20, never the host's), counted from the host's replay of every completed hand of their games, each game
     * read once with one budget for the request (the play report's). A game whose loop may be running is refused, as it is
     * found before the reading, just before and just after each game is read (a game may run and stop between two looks at
     * the others: c2), after the reading, and as the answer leaves. Nothing is written, and no chart is read: what leaves, a
     * refusal included, passes the gate as content does. One reading at a time.
     */
    async tendency({ seats } = {}, send) {
      open();
      let games = [];
      const still = () => { if (games.some(gameLive)) throw reasoned('LAB_SPEC_INVALID', 'tendency-running'); };
      let answer;
      let mine = false;
      try {
        if (!replays || !readHand) throw coded('NOT_FOUND', 'played games are not offered');
        const chosen = readSeats(seats);
        games = [...new Set(chosen.map((seat) => seat.gameId))];
        still();
        if (tendencyReading) throw coded('LAB_BUSY', 'another reading of played games is under way');
        tendencyReading = true;
        mine = true;
        const library = await replays();
        // One budget for the request, the play report's: what the roster's one hand may read of each game (its state and that
        // hand, at their largest) is held from it before anything is read (cd2), so all the request reads stays within it.
        const budget = { used: games.length * ROSTER_READ_BYTES, limit: library.reportReadBytes };
        if (budget.used > budget.limit) throw reasoned('LAB_TOO_LARGE', 'tendency-size');
        const counts = emptyTendency();
        const names = new Map();
        for (const gameId of games) {
          still();
          let read;
          try { read = await library.readReportGame(gameId, { budget }); } catch (error) { throw unreadable(error); }
          still();
          const replaysOf = read.hands.map((hand) => hand.replay);
          const roster = await rosterOf(gameId, replaysOf[0]?.handNo);
          const ofGame = chosen.filter((one) => one.gameId === gameId);
          for (const seat of ofGame) {
            const known = roster.find((one) => one.playerId === seat.playerId);
            if (!known) throw reasoned('LAB_SPEC_INVALID', 'tendency-seat');
            names.set(seat, known.name);
          }
          // Each hand once, whatever seats of it are chosen; a hand the library could not read is one not counted (cd3).
          observeTendency(replaysOf, ofGame.map((seat) => seat.playerId), counts);
          if (Number.isSafeInteger(read.unreadable) && read.unreadable > 0) counts.skipped += read.unreadable;
          await yieldTurn();
        }
        still();
        answer = { seats: chosen.map((seat) => ({ name: names.get(seat) })), games: games.length, ...tendencyView(counts) };
      } catch (error) {
        if (said.has(error)) throw error;
        return refuse(send, error, still);
      } finally {
        if (mine) tendencyReading = false;
      }
      return say([], send, () => answer, still);
    },

    /** The seats of a played game one may count (all but the host's), by their names in its replay; whether its loop may run. */
    async tendencySeats({ gameId } = {}, send) {
      open();
      let answer;
      try {
        if (!replays || !readHand) throw coded('NOT_FOUND', 'played games are not offered');
        if (!GAME_ID.test(gameId ?? '')) throw reasoned('LAB_SPEC_INVALID', 'tendency');
        const library = await replays();
        const handNos = [];
        let completed = 0;
        for (let offset = 0; offset < TENDENCY_ROSTER_HANDS && handNos.length === 0; offset += 100) {
          let page;
          try { page = await library.listHands(gameId, { offset, limit: 100 }); } catch (error) { throw unreadable(error); }
          completed = page.game.completedHandCount ?? 0;
          handNos.push(...page.hands.filter((hand) => hand.available).map((hand) => hand.handNo));
          if (page.nextOffset === null) break;
        }
        answer = { gameId, seats: await rosterOf(gameId, handNos[0]), hands: completed, running: gameLive(gameId) };
      } catch (error) {
        if (said.has(error)) throw error;
        return refuse(send, error);
      }
      return say([], send, () => ({ ...answer, running: gameLive(gameId) }));
    },

    async trainerHistory({ period } = {}, send) {
      open();
      if (!TRAINER_PERIODS.includes(period)) throw coded('LAB_SPEC_INVALID', 'period');
      let summary;
      await release([], handing(send, () => {
        const asked = { now: now(), period, current: { chart: chartOf } };
        summary = summarizeTrainer(readTrainerLog(trainerRoot, { limits: trainerLimits }), asked);
        // The answers kept apart are not mixed with these: they are summed by themselves, and only when there are any.
        const apart = summarizeApart(readTrainerLog(trainerRoot, { limits: trainerLimits, kind: APART_KIND }), asked);
        if (apart !== null) summary = { ...summary, flopIcm: apart };
        send(summary);
      }));
      return summary;
    },

    // ---- ICM and push/fold (#413 PR-C) ----------------------------------------------------------------------
    // Nothing of these is written or recorded: they use no chart of the reference table, so there is no chart view to record.
    // What leaves does so through the same gate (a measurement run that is open locks it: GRID_LOCKED), with no spot keys.

    /** The ICM calculator: expected prize shares of the stacks, and the bubble factors. */
    async icm(body, send) {
      open();
      let answer;
      try { answer = icmCalculator({ stacks: body.stacks, payouts: body.payouts }); } catch (error) { throw coded(error?.code === 'ICM_INVALID' || error?.code === 'PAYOUTS_INVALID' ? error.code : 'PFLAB_INVALID', String(error?.message ?? 'the calculation is not valid')); }
      const payload = { icm: answer };
      await release([], handing(send, () => send(payload)));
      return payload;
    },

    /**
     * Starts a push/fold solve: `{ seats, stacksBb, ante, payouts, replace }`. One solve of either kind lives at a time: the
     * live one (this page's, or another tab's) is replaced only when `replace` names it. The request is checked before
     * anything is replaced, so a refused one leaves the live solve alone.
     */
    async pushfoldSolve({ replace = null, ...request }, send) {
      open();
      const forFlop = namesFlop(replace);
      // (Before its tables are read.)
      if (!forFlop) flopInTheWay(replace);
      const turn = () => turnOf(forFlop, send, async () => {
        open();
        const prepared = pf.check(request);
        await clearPlace(replace, send);
        if (forFlop) await passes(send, () => {});
        open();
        return { pushfold: await pf.start(request, prepared) };
      });
      if (!forFlop) return turn();
      const { pushfold } = await turn();
      return say([], send, () => ({ pushfold: pf.progress(pf.entryOf(pushfold.id)) }));
    },

    /** Progress of the live push/fold solve; its result too once it is over (content: through the gate). */
    async pushfoldStatus(solveId, send) {
      open();
      const entry = pf.entryOf(solveId);
      const progress = pf.progress(entry);
      if (entry.state !== 'done') { const payload = { pushfold: progress }; send(payload); return payload; }
      const payload = { pushfold: progress, result: structuredClone(entry.result) };
      await release([], handing(send, () => send(payload)), pushingStill(entry));
      return payload;
    },

    /** The grid of one decision node of a finished push/fold solve. */
    async pushfoldNode({ id: solveId, key }, send) {
      open();
      const entry = pf.entryOf(solveId);
      let grid;
      try { grid = await pf.grid(entry, key); } catch (error) { throw error; }
      const payload = { grid };
      await release([], handing(send, () => send(payload)), pushingStill(entry));
      return payload;
    },

    /** Stops the push/fold solve after the iteration in hand. */
    pushfoldStop(solveId) {
      open();
      return { pushfold: pf.stop(solveId) };
    },
    // ---- The preflop solve (#498 PR-B1) -------------------------------------------------------------------------
    // Chip EV, every seat the same stack. A start, a stop and the state of a live, stopped or failed solve are metadata, said outside
    // the gate (a start that takes a flop's place says it inside, as everything of a flop is said). The summary and the nodes of a
    // finished result leave through the gate with no spot keys: a measurement run that is open locks them (GRID_LOCKED).

    /**
     * Starts a preflop solve: `{ seats, stacksBb, anteBbPercent, payouts, replace }` (DESIGN §11.4). A request whose result is held
     * or in the cache is answered with a record of it, done, and nothing live is looked at; a live solve of the same spec is that
     * solve. (The result is looked for again after each wait: once the start has its turn, once what it is let have is reckoned, and
     * once the place is cleared: #498 PR-B2b reviews r4, r5, #614.) Otherwise its tables are checked, then what it is let have is
     * reckoned (`preflopAdmit`: other requests are answered meanwhile), then the tables are read, and only then is the place cleared
     * (when `replace` names what holds it). Nothing waits for the child.
     */
    async preflopSolve({ replace = null, ...body }, send) {
      open();
      const parsed = preflopParsed(body);
      const forFlop = namesFlop(replace);
      if (!forFlop) {
        const done = finishedRecord(parsed);
        if (done !== null) return { preflop: preflopMetaOf(done) };
        flopInTheWay(replace);
      }
      const turn = () => turnOf(forFlop, send, async () => {
        open();
        // (a result of the same spec committed while this start waited for its turn: a flop's or not — #498 PR-B2b review r4)
        const done = finishedRecord(parsed);
        if (done !== null) return done;
        if (pre && pre.specHash === parsed.hash) return pre.solveId;
        preflopTablesThere(parsed.request.seats);
        // (That wants a processor as the solve after it does: the library's batch is told to go before it. That its child has gone is
        // seen where the place is cleared, before the solve: waiting for it here would only begin both later.)
        shelf?.wanted();
        let refusal = null;
        const admitted = await preflopAdmit(parsed).catch((error) => { refusal = error; });
        // (That took its time: a flop's request passes the gate again, and is told in there that it may not start.)
        const mayStart = () => { open(); if (refusal) throw refusal; };
        if (forFlop) await passes(send, mayStart);
        mayStart();
        // (A result of the same spec committed meanwhile, by the service of another store: nothing in the place is ended for it.)
        const since = finishedRecord(parsed);
        if (since !== null) return since;
        const tables = loadPreflopTables({ seats: parsed.request.seats, ...tablesOptions(), fsApi: tablesRead });
        // (What an earlier solve decomposed of these tables, #614: none is no trouble, the child decomposes them then. Those that are not
        // the pinned bytes are none; for a key without a pin nothing is asked of the child.)
        const pin = admitted.factors === null ? undefined : factorsPin(admitted.factors);
        const factors = pin === undefined ? null : { key: admitted.factors, bytes: readCachedFactors(admitted.factors, pin, cacheOptions()) };
        await clearPlace(replace, send);
        // (The flop's solver took its time to be gone.)
        if (forFlop) await passes(send, () => {});
        open();
        // A result of the same spec committed while the place was cleared (by the service of another store, on the same cache) is
        // that result: no child is made for it. It is told as a start that took the place and was over at once, its deadline said,
        // so that what the place held is let go of on the page as for any start (#498 PR-B2b review r5).
        const late = finishedRecord(parsed, preflopDeadlineMs(preLimits, parsed.request.seats, parsed.utility));
        if (late !== null) return late;
        return startPreflop(parsed, admitted, tables, factors).solveId;
      });
      if (!forFlop) return { preflop: preflopMetaOf(await turn()) };
      // It took a flop's place, or asked for it: that is said as everything of a flop is.
      const solveId = await turn();
      return say([], send, () => ({ preflop: preflopMetaOf(solveId) }));
    },

    /** The state of a preflop solve; once it is done, the summary of its result too (content: through the gate). */
    async preflopStatus(solveId, send) {
      open();
      const record = pre?.solveId === solveId ? null : preRecords.get(solveId);
      if (record === undefined) throw coded('LAB_NOT_FOUND', 'unknown solve');
      if (record === null || record.state !== 'done') { const payload = { preflop: preflopMetaOf(solveId) }; send(payload); return payload; }
      const result = finishedResult(record.specHash, record.identity, record.request.seats, labUtilityOf(record.request.prizes));
      if (result === null) throw reasoned('LAB_NOT_FOUND', 'gone');
      const payload = { preflop: preflopMeta(record), summary: summaryOf(result, record.request) };
      await release([], handing(send, () => send(payload)));
      return payload;
    },

    /** One decision node of a finished preflop result (content: through the gate). */
    async preflopNode({ id: solveId, node, ends = false }, send) {
      open();
      const record = doneRecord(solveId);
      const { result, losses } = solveOfRecord(record);
      let view;
      // (`ends`, #498 PR-C3: each action says the flop end it leads to besides.)
      // (`reach` and `loss`, #626: only of a result that came with them.)
      try { view = nodeOf(result, node, record.request.seats, { nodeLosses: losses, ...(ends ? { endOf: heldOf(record.request, result).ends.endOf } : {}) }); } catch (error) {
        if (error instanceof RangeError) throw coded('LAB_SPEC_INVALID', 'no such node');
        throw translate(error);
      }
      const payload = { node: view };
      await release([], handing(send, () => send(payload)));
      return payload;
    },

    /** Stops a preflop solve: its child is ended, and it is over with no value. One that is over is told as it is. */
    preflopStop(solveId) {
      open();
      if (pre?.solveId === solveId) void endPreflop(pre, 'stopped');
      return { preflop: preflopMetaOf(solveId) };
    },

    // ---- The analysis of a finished tournament (#545) -----------------------------------------------------------
    // Everything said of it is said inside the gate (GRID_LOCKED while a measurement run is open), how far it got included.

    /**
     * Starts the analysis of a finished tournament, or goes on with it: `{ gameId, replace }`. What was solved before for the
     * very same input stands. A start that is refused ends nothing.
     */
    async analysisStart({ gameId, replace = null }, send) {
      open();
      let mine = null;
      try {
        // What holds the place is told inside the gate its turn passes, as it stands then: a solve with locks set by hand that
        // failed while this waited for the gate has nothing it measured to say (#487 PR-C design 4.3).
        const free = () => { const held = occupied(replace); if (held) throw held; };
        return await turnOf(true, send, async () => {
          open();
          const { planned, savedAt, game } = await plannedGame(gameId, send);
          await clearPlace(replace, send, true);
          return say([], send, () => {
            // (Asked again because its lock stayed: the run is there already.)
            if (mine !== null) return { run: runRecord(mine) };
            // The run that was here may have put more on record since the game was planned; it writes nothing any more.
            const earlier = readAnalysis(trainerRoot, gameId);
            startable(earlier);
            const doc = earlier.state === 'ok' ? earlier.doc : null;
            const rows = mergeRows(planned.map(({ row }) => row), doc?.decisions);
            const plans = new Map(planned.filter(({ plan }) => plan !== null).map(({ row, plan }) => [row.id, plan]));
            // Done is what is on record and stays as it is: what only the new plan has settled is not, before the first writing.
            const kept = new Map((doc?.decisions ?? []).map((row) => [row.id, row]));
            // (`counted`: how much of the time its solves took is in the file.)
            mine = { id: `${FLOP_MARK}${id()}`, gameId, state: 'running', code: null, done: rows.filter((row) => !toSolve(row) && isDeepStrictEqual(row, kept.get(row.id))).length, total: rows.length, current: null,
              rows, plans, game, savedAt, counted: 0 };
            run = mine;
            return { run: runRecord(mine) };
          });
        }, free);
      } finally { if (mine !== null) void driveRun(mine); }
    },

    /** Ends an analysis: what is on record stays, the decision in hand is not kept. One that is over is told as it is. */
    async analysisStop(runId, send) {
      open();
      if (run?.id === runId) {
        endRun(run, 'stopped', 'USER');
        // (Whether the solver is gone is asked again by whatever is started next.)
        void Promise.allSettled([clearWorkers('replaced'), analysisPf?.clear('replaced')]);
      }
      return say([], send, () => ({ run: runOf(runId) }));
    },

    /** How far an analysis got: no value, no reason, no loss. */
    async analysisRun(runId, send) {
      open();
      return say([], send, () => ({ run: runOf(runId) }));
    },

    /**
     * What is on record of a game's analysis, with its sums. The views of the charts behind the postflop values it carries go on
     * record as it leaves, as every content of the lab's. Everything is made of one reading of the file, but for what the
     * tournament paid and where the host finished (`terms`): that is the game's own, and null when it cannot be read any more.
     */
    async analysis(gameId, send) {
      open();
      const { state, doc } = readAnalysis(trainerRoot, gameId);
      // (Of the moment the record was read: one that goes on while this waits for the gate is not told beside older rows.)
      const about = [run, lastRun].find((one) => one?.gameId === gameId);
      const told = about ? runRecord(about) : null;
      if (state === 'corrupt') throw coded('LAB_ANALYSIS_CORRUPT', 'the record on disk is broken');
      startable({ state });
      const spotKeys = new Set();
      let content = { analysis: null, summary: null };
      if (state === 'outdated') content = { analysis: { gameId, outdated: true }, summary: null };
      if (state === 'ok') {
        const decisions = doc.decisions.map(({ input: _input, value, ...row }) => {
          if (value === null) return { ...row, value };
          const { spotKeys: keys = [], ...shown } = value;
          for (const key of keys) spotKeys.add(key);
          return { ...row, value: shown };
        });
        content = { analysis: { gameId, outdated: false, meta: doc.meta, game: doc.game, decisions }, summary: { totals: totalsOf(doc.decisions), leaks: leaksOf(doc.decisions) } };
      }
      const terms = state === 'ok' ? await termsToTell(gameId) : null;
      open();
      return say([...spotKeys], send, () => ({ ...content, terms, rules: ANALYSIS_RULES, run: told }));
    },

    /**
     * What is on record of every game's analysis, as one sum: which games there are, and the sums of those that can be added. No
     * decision is told, nor the largest loss of a cell: a decision is named within its game only. The views that go on record are
     * those of the charts behind the losses that are in the sum; the other decisions have no value here.
     */
    async analyses(send) {
      open();
      const { read, unread } = await readAnalyses(trainerRoot, limits.analyses ?? LAB_LIMITS.analyses, async () => {
        await yieldTurn();
        open();
        if (send?.gone?.()) throw coded('CLIENT_GONE', 'nobody is waiting for the answer');
      }).catch((error) => { throw error?.code === 'UNAVAILABLE' ? coded('LAB_ANALYSIS_UNAVAILABLE', 'the records on disk cannot be listed') : error; });
      const docs = read.filter(({ state }) => state === 'ok').map(({ doc }) => doc);
      const rows = docs.flatMap(({ decisions }) => decisions);
      const spotKeys = new Set(rows.filter(counts).flatMap(({ value }) => value.spotKeys ?? []));
      const summary = docs.length === 0 ? null : { totals: totalsOf(rows),
        leaks: Object.fromEntries(Object.entries(leaksOf(rows)).map(([axis, cells]) => [axis, cells.map(({ largest: _within, ...cell }) => cell)])),
        unreadableHands: docs.reduce((sum, { game }) => sum + game.unreadableHands, 0) };
      const games = read.map(({ gameId, state, doc }) => ({ gameId, state, savedAt: doc?.meta.savedAt ?? null }));
      return say([...spotKeys], send, () => ({ games, summary, unread, rules: ANALYSIS_RULES }));
    },

    // ---- Large-field ICM and the game simulation (#472 PR-C) -----------------------------------------------
    // Computed in a child process of their own, one at a time (LAB_BUSY), whatever solve is live: none is replaced, none is
    // asked. Nothing is written or recorded. The answer leaves through the same gate (a measurement run that is open locks it:
    // GRID_LOCKED), with no spot keys; a refusal that says what the input did (the history was not reached) leaves the same way.

    /** The estimators of expected prize shares for a field of many players: `{ players, totalChips, table, prizes, ... }`. */
    async fieldIcm(body, send) {
      open();
      const { kind, request } = fieldRequest(body);
      return computed(kind, request, send, 'fieldIcm');
    },

    /** The game simulation of the forced-hero first choice or of a whole deal: `{ stacks, prizes, blinds, button, depth, ... }`. */
    async fgs(body, send) {
      open();
      const { kind, request } = fgsRequest(body);
      return computed(kind, request, send, 'fgs');
    },

    /**
     * Whether a solve of any kind or an analysis is under way: what keeps a study service nobody asks anything of from ending as idle
     * (#613). Told to that service and to no client. A solve that stands, failed or is being ended is not under way; one told to go on
     * is, though it says it stands until its solver has answered (`moving`). (A push/fold thread that has not answered its start is not
     * in its place yet: at most half a minute, and the start is a request.)
     */
    working() {
      const solving = solve !== null && !solve.failed && (solve.moving || solve.state === 'starting' || solve.state === 'running');
      return solving || pf.live()?.state === 'running' || pre !== null || run !== null;
    },

    // ---- The precomputed library (#577) ---------------------------------------------------------------------
    // Everything said of it is said inside the gate, and a stop is done whatever the gate says. What says a value (a report, a flop)
    // records the views of the charts its ranges come from; the rest names no value and no flop.

    /** Which items there are, and the batch. */
    async library(send) {
      await theShelf().prepare();
      const told = theShelf().overview();
      return say([], send, () => ({ ...told, run: shelf.run() }));
    },

    /** Solves what a bundle has not got: `{ bundle, replace }`. The place is asked for as any solve asks for it. */
    async libraryStart({ bundle, replace = null }, send) {
      // (The addresses are counted before the place is asked for: whoever wants it does not wait for that.)
      await theShelf().prepare();
      // (Of what is in the way, which it is and no more.)
      const free = () => {
        const held = occupied(replace);
        if (held) throw Object.assign(held, { solve: { solveId: held.solve.solveId, ...(held.solve.kind ? { kind: held.solve.kind } : {}) } });
      };
      return turnOf(true, send, async () => {
        open();
        if (shelf.ready(bundle) === null) {
          await passes(send, free);
          // What is live was named, and makes room. A solve that failed is no solve in the way, and is told of as before: the batch
          // waits until it has left. (Of what was told to go, the end is seen before anything is begun: LAB_STUCK when it is not.)
          if (occupied() === null) await guest.place.settle(); else await vacate();
        }
        // Begun inside the gate: none while a measurement run is open. (Asked twice when the lock stayed: it is the same run then.)
        return say([], send, () => ({ run: shelf.ready(bundle) ?? shelf.begin(bundle) }));
      });
    },

    /** Ends the batch. What was solved stays. */
    async libraryStop(send) {
      await theShelf().stop();
      return say([], send, () => ({ run: shelf.run() }));
    },

    /** The report of a configuration over the largest set of flops that is whole, of `most` at the most; of the imported file `from`, if one is named. */
    async libraryReport({ config, most, from }, send) {
      const told = await theShelf().report(config, { most, from });
      return say(told.source.spotKeys, send, () => told);
    },

    /** One solved flop of a configuration, every decision of it. */
    async libraryFlop({ config, board, from }, send) {
      const told = theShelf().flop(config, board, { from });
      return say(told.source.spotKeys, send, () => told);
    },

    /**
     * A request that wants the place, or the machine, has come: until what this returns is called the library's batch makes no child. (Its
     * own method says so from when it is called; one that names a flop waits at the gate before that.)
     */
    expect: () => guest?.expect() ?? (() => {}),

    /** Whether the service is needed for the library's sake, though nobody asks it anything. */
    libraryNeeded: () => shelf?.needed() ?? false,

    /** Stops everything: no new request is taken, waiting ones fail, the worker is terminated. */
    dispose() {
      // Every caller waits for the same closing. One that could not confirm a worker gone is not kept: the next call
      // looks again (the worker may have exited since).
      if (closing) return closing;
      const attempt = (async () => {
        closed = true;
        shelf?.close();
        // The large-field slot is closed in this step (a computation that waits for a stuck child must not start one after it) and
        // ends beside the retirement of the solves, whatever that takes; its failure is read with the others below.
        const icmEnded = Promise.allSettled([icmWork.dispose()]);
        // (So is what a preflop start waits for, #614: one that ended without an answer would be reckoned here otherwise.)
        const reckoned = Promise.allSettled([...admissions].map((one) => one.end()));
        lookup.abort();
        if (idle) clearTimeout(idle);
        solve = null;
        spots.clear();
        // A live preflop solve ends as replaced (its child is retired below with the others); what is kept of the past ones goes.
        if (pre) void endPreflop(pre, 'replaced');
        reading.abort();
        if (run) endRun(run, 'stopped', 'CLOSED');
        preRecords.clear();
        for (const { timer } of preKept.values()) clearTimeout(timer);
        preKept.clear();
        // Every worker this lab ever spawned and has not seen exit, one that is still starting included. None is added
        // once the lab is closed, and each is waited for once: the study service's end waits for this.
        const retired = await Promise.allSettled([...owned].map((entry) => retire(entry, 'closed')));
        // Independent owners: each is asked to end whatever the others say; the first failure is reported after all have tried.
        const ended = [...retired, ...await Promise.allSettled([pf.dispose(), analysisPf?.dispose()]), ...await icmEnded, ...await reckoned];
        await chain;
        const failed = ended.find((result) => result.status === 'rejected');
        if (failed) throw failed.reason;
        // Rejects when a worker could not be confirmed gone: the caller is told, not reassured.
        if (owned.size) throw coded('LAB_FAILED', 'a solver could not be stopped');
      })();
      closing = attempt;
      attempt.catch(() => { if (closing === attempt) closing = null; });
      return attempt;
    },
  };
  // From when one of these is asked for until it is answered the batch takes no place: a solve has not got its child yet for part of it.
  if (guest) for (const name of ['solve', 'pushfoldSolve', 'preflopSolve', 'analysisStart']) { const ask = service[name]; service[name] = (...given) => guest.during(() => ask(...given)); }
  return service;
}
