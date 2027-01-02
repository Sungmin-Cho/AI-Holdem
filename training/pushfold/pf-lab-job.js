// One push/fold solve of the lab (#413 PR-C), self-contained and pure: it is given the bytes of the all-in tables
// (a service reads them; nothing here touches a file), makes the model, iterates in small turns and answers with what a
// page shows. It never writes anything and shows no reference-table chart: the strategies are this solver's own.
//
//   request  { seats: 2..9, stacksBb: one stack per seat in big blinds (5..25, at most two decimals), ante: boolean (a big
//            blind ante of one big blind), payouts: null (chip EV) | a payout preset id | a share list (parts of 10000),
//            contested?: with it, `payouts` is what is left of each place above what every player has already (#545 PR-C):
//            two places or more, as they are, adding up to `contested`, 1 to 9999. The gains are of that money alone. No page
//            asks for it: only the tournament analysis makes such a request (training/solver/analysis-prizes.js) }
//   tables   { pair: { bytes, sha256 }, triple?: { bytes, sha256 } }: bytes of training/data/allin2-v1.bin and
//            allin3-v1.bin and the committed digests they must have. 3 or more seats need the triple table.
//
//   job.advance({ budgetMs })  iterates until the budget is spent, the solve is done or it was stopped; returns progress()
//   job.progress()             { phase: 'running'|'done'|'stopped', iterations, maxIterations, converged, done }
//   job.stop()                 stops after the iteration in hand; the solve stays as it is
//   job.result()               the page's view of the solve (see below); the gains are known when it is done or stopped
//   job.grid(key)              the 13x13 view of one decision node
import { HAND_CLASSES } from '../../shared/poker-eval.js';
import { PAYOUT_SCALE, normalizePayouts, snapshotShares } from '../../shared/payouts.js';
import { openAllin2, openAllin3 } from './allin-tables.js';
import { buildIndependentModel } from './pf-model.js';
import { createIndependentSolver } from './pf-indep.js';
import { createSolver } from './pf-solver.js';
import { pairSource, tripleSource } from './pf-source.js';

export class PushFoldLabError extends Error {
  /** `table` ('pair' or 'triple') names the table a PFLAB_TABLE_* refusal is about, so that a page marks only that one. */
  constructor(code, message, table = null) {
    super(message);
    this.name = 'PushFoldLabError';
    this.code = code;
    this.table = table;
  }
}
const invalid = (message) => new PushFoldLabError('PFLAB_INVALID', message);

const BB = 100;
const SB = 50;
export const MIN_STACK_BB = 5;
export const MAX_STACK_BB = 25;
/** Where a solve stops if the gain target is not met: a solve that reached it earlier has converged. */
const MAX_ITERATIONS_BY_SEATS = Object.freeze({ small: 500, many: 100 });
/** The cap on seats in a pot of a solve with 4 or more seats (the independent-seats model, B2c). */
export const LAB_MAX_IN = 3;
export const GAIN_CLAIM_BB = 0.01;

const NAMES = Object.freeze({
  2: ['SB', 'BB'],
  3: ['BTN', 'SB', 'BB'],
  4: ['UTG', 'BTN', 'SB', 'BB'],
  5: ['UTG', 'CO', 'BTN', 'SB', 'BB'],
  6: ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  7: ['UTG', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  8: ['UTG', 'UTG+1', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
  9: ['UTG', 'UTG+1', 'UTG+2', 'LJ', 'HJ', 'CO', 'BTN', 'SB', 'BB'],
});

/** Position names of seats 0..players-1 (the last seat is the big blind; heads-up, seat 0 is the small blind and button). */
export function positionNames(players) {
  if (!Number.isInteger(players) || players < 2 || players > 9) throw invalid('two to nine seats');
  return [...NAMES[players]];
}

// What is left of the prizes: positive whole parts, none more than the place above it, that add up to what is contested.
function contestedPrizes(payouts, contested, seats) {
  if (!Number.isInteger(contested) || contested < 1 || contested >= PAYOUT_SCALE) throw invalid(`contested is a whole number from 1 to ${PAYOUT_SCALE - 1}`);
  if (!Array.isArray(payouts) || payouts.length < 2 || payouts.length > seats) throw invalid('what is contested is two places or more, at most one per seat');
  const prizes = snapshotShares(payouts);
  let total = 0;
  prizes.forEach((prize, place) => {
    if (!Number.isSafeInteger(prize) || prize <= 0 || (place > 0 && prize > prizes[place - 1])) throw invalid('payouts: positive whole parts, none more than the place above');
    total += prize;
  });
  if (total !== contested) throw invalid('payouts: they add up to what is contested');
  return prizes;
}

function requestOf(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw invalid('the request is an object');
  for (const key of Object.keys(input)) if (!['seats', 'stacksBb', 'ante', 'payouts', 'contested'].includes(key)) throw invalid(`unknown field ${key}`);
  const { seats, stacksBb, ante, payouts, contested } = input;
  if (!Number.isInteger(seats) || seats < 2 || seats > 9) throw invalid('seats is a whole number from 2 to 9');
  if (!Array.isArray(stacksBb) || stacksBb.length !== seats) throw invalid('one stack per seat');
  const stacks = [];
  for (let seat = 0; seat < seats; seat += 1) {
    const stack = stacksBb[seat];
    if (typeof stack !== 'number' || !Number.isFinite(stack) || stack < MIN_STACK_BB || stack > MAX_STACK_BB) {
      throw invalid(`every stack is from ${MIN_STACK_BB} to ${MAX_STACK_BB} big blinds`);
    }
    const chips = Math.round(stack * BB);
    if (Math.abs(chips - stack * BB) > 1e-6) throw invalid('a stack has at most two decimals');
    stacks.push(chips);
  }
  if (typeof ante !== 'boolean') throw invalid('ante is true or false');
  if (contested !== undefined) return { seats, stacks, ante, utility: { kind: 'icm', prizes: contestedPrizes(payouts, contested, seats) }, contested };
  let utility = { kind: 'chip' };
  if (payouts !== null && payouts !== undefined) {
    let normalized;
    try { normalized = normalizePayouts(payouts, { seats }); } catch (error) { throw invalid(`payouts: ${error.message}`); }
    utility = { kind: 'icm', prizes: normalized.shares };
  }
  return { seats, stacks, ante, utility };
}

/** Checks a request as the job does and returns its normalized form ({ seats, stacks (chips), ante, utility }, and `contested` where it has one); PFLAB_INVALID when it is not one. */
export const validatePushFoldRequest = requestOf;

/**
 * What a solve of this (normalized) request may take, in MB, from what a request is allowed to ask: seats 2 to 9, stacks 5 to
 * 25 BB (at most 500 iterations up to three seats and 100 above, none of which keeps anything per iteration), the pot cap
 * of three of the independent-seats model, and the three result views (a node grid is 13 x 13 numbers, at most 128 nodes).
 *
 * `heap` is the V8 heap of the solve's thread (what its `resourceLimits` are set from: two times this). `external` is the
 * typed arrays the model holds (the all-in tables and what is built from them): they are outside the V8 heap, so a thread's
 * heap limit does not cap them; they follow from the table sizes and the model's pot cap alone and do not grow with the
 * request's stacks or iterations. The figures are the measured peaks of the largest request of each model kind (the design
 * memo, "memory bound"), rounded up with room: heads-up 15.3 / 21.9 MB, three seats 64.2 / 385.3, four to nine seats 72.4 / 598.6.
 */
export const LAB_MEMORY_BOUNDS_MB = Object.freeze({
  pair: Object.freeze({ heap: 32, external: 64 }),
  triple: Object.freeze({ heap: 96, external: 512 }),
  independent: Object.freeze({ heap: 128, external: 768 }),
});

export function labMemoryBoundMb(request) {
  return request.seats === 2 ? LAB_MEMORY_BOUNDS_MB.pair : request.seats === 3 ? LAB_MEMORY_BOUNDS_MB.triple : LAB_MEMORY_BOUNDS_MB.independent;
}

/** The V8 heap bound of a solve, in MB: the part a thread's `resourceLimits` follow. */
export function labHeapBoundMb(request) {
  return labMemoryBoundMb(request).heap;
}

/** The kind of showdown model a solve with this many seats runs in. */
export const modelKindOf = (seats) => (seats === 2 ? 'exact-pair' : seats === 3 ? 'table-triple' : 'independent-seats');

function tableEntry(tables, key, required) {
  const entry = tables?.[key];
  if (entry === undefined || entry === null) {
    if (required) throw new PushFoldLabError('PFLAB_TABLE_MISSING', `the ${key === 'pair' ? 'two' : 'three'}-seat all-in table is not there`, key);
    return null;
  }
  if (!ArrayBuffer.isView(entry.bytes) || typeof entry.sha256 !== 'string') throw invalid(`the ${key} table needs bytes and a digest`);
  return entry;
}

function readers(options) {
  return { pair: options?.open?.pair ?? openAllin2, triple: options?.open?.triple ?? openAllin3 };
}

function openTable(open, entry, key) {
  try { return open(entry.bytes, entry.sha256); } catch (error) {
    throw new PushFoldLabError('PFLAB_TABLE_MISMATCH', `the ${key === 'pair' ? 'two' : 'three'}-seat all-in table is not the committed one: ${error.message}`, key);
  }
}

const cell = (cls) => HAND_CLASSES.indexOf(cls);
const RANK_ORDER = 'AKQJT98765432';
/** The 13x13 chart position of each hand class: pairs on the diagonal, suited above it, offsuit below. */
const LAYOUT = (() => {
  const rows = [];
  for (let r = 0; r < 13; r += 1) {
    const row = [];
    for (let c = 0; c < 13; c += 1) {
      const hi = RANK_ORDER[Math.min(r, c)];
      const lo = RANK_ORDER[Math.max(r, c)];
      const name = r === c ? `${hi}${hi}` : `${hi}${lo}${r < c ? 's' : 'o'}`;
      row.push({ cls: name, index: cell(name) });
    }
    rows.push(row);
  }
  return rows;
})();

/**
 * createPushFoldJob(request, tables, { open, lendModel }): makes the model (this takes a few seconds with 4 or more seats: it
 * reads the three-seat table) and the solver. `open` swaps the table readers (tests). With `lendModel` a job has `game`, the
 * request as it was read, and, of 2 or 3 seats, `analyzer()`, its solver's (the analysis asks for both; a page's job keeps
 * its model to itself).
 */
export function createPushFoldJob(rawRequest, tables, options = {}) {
  const request = requestOf(rawRequest);
  const { seats } = request;
  const open = readers(options);
  const pair = tableEntry(tables, 'pair', true);
  const triple = tableEntry(tables, 'triple', seats >= 3);
  const kind = modelKindOf(seats);
  const maxIterations = seats <= 3 ? MAX_ITERATIONS_BY_SEATS.small : MAX_ITERATIONS_BY_SEATS.many;
  const spec = {
    players: seats, sb: SB, bb: BB, ante: request.ante ? BB : 0, stacks: request.stacks, utility: request.utility, maxIterations,
  };
  let solver;
  if (kind === 'exact-pair') {
    solver = createSolver(spec, pairSource(openTable(open.pair, pair, 'pair')));
  } else if (kind === 'table-triple') {
    solver = createSolver(spec, tripleSource(openTable(open.triple, triple, 'triple')));
  } else {
    const pairTable = openTable(open.pair, pair, 'pair');
    const tripleTable = openTable(open.triple, triple, 'triple');
    const identity = { pair: { file: 'allin2-v1.bin', sha256: pair.sha256 }, triple: { file: 'allin3-v1.bin', sha256: triple.sha256 } };
    const model = buildIndependentModel({ pairTable, tripleTable, tables: identity });
    solver = createIndependentSolver({ ...spec, maxIn: LAB_MAX_IN }, model);
  }
  // The files the strategies are exact in (a heads-up solve reads the pair table only, a three-seat solve the triple table only).
  const tablesNamed = {
    ...(kind === 'exact-pair' || kind === 'independent-seats' ? { pair: { file: 'allin2-v1.bin', sha256: pair.sha256 } } : {}),
    ...(kind !== 'exact-pair' ? { triple: { file: 'allin3-v1.bin', sha256: triple.sha256 } } : {}),
  };
  let stopped = false;
  let frozen = null;

  const progress = () => {
    const state = solver.progress();
    return {
      phase: state.done ? 'done' : stopped ? 'stopped' : 'running',
      iterations: state.iterations, maxIterations, converged: state.converged, done: state.done,
    };
  };

  function advance({ budgetMs = 300, now = Date.now } = {}) {
    const started = now();
    while (!stopped && !solver.progress().done) {
      solver.step(1);
      if (now() - started >= budgetMs) break;
    }
    return progress();
  }

  // The solver's result is taken once the solve is over (done, or stopped by the user): before that its gains would cost a
  // full pass over the game each time they are asked for, and a running solve shows its progress only.
  function raw() {
    if (frozen === null && (solver.progress().done || stopped)) frozen = solver.result();
    return frozen;
  }

  function nodesOf(result) {
    const names = positionNames(seats);
    return result.nodes.map((node) => {
      const facing = [];
      for (let j = 0; j < node.history.length; j += 1) if (node.history[j] === '1') facing.push(names[j]);
      return {
        key: node.key,
        seat: node.seat,
        position: names[node.seat],
        kind: facing.length === 0 ? 'push' : 'call',
        facing,
        reach: node.reach.length === 0 ? 0 : Math.max(...node.reach),
      };
    });
  }

  function result() {
    const out = raw();
    const state = progress();
    const known = out !== null;
    const maxGain = known && out.gains.length > 0 ? Math.max(...out.gains) : 0;
    return {
      request: { seats, stacksBb: request.stacks.map((chips) => chips / BB), ante: request.ante, payouts: request.utility.kind === 'icm' ? [...request.utility.prizes] : null,
        ...(request.contested === undefined ? {} : { contested: request.contested }) },
      modelKind: kind,
      // (a fresh copy every time, nested objects too: what a page does to a result does not reach the next one)
      model: kind === 'independent-seats' && known
        ? structuredClone(out.model)
        : { name: kind === 'exact-pair' ? 'exact-table' : kind === 'table-triple' ? 'sampled-table' : 'independent-seats', maxIn: kind === 'independent-seats' ? LAB_MAX_IN : seats,
          tables: structuredClone(tablesNamed) },
      phase: state.phase,
      iterations: state.iterations,
      maxIterations,
      done: state.done,
      converged: state.converged === true,
      gains: known ? [...out.gains] : null,
      maxGain: known ? maxGain : null,
      claim: known && out.converged === true && maxGain <= GAIN_CLAIM_BB,
      tableStdErrBound: known ? (out.tableStdErrBound ?? 0) : 0,
      positions: positionNames(seats),
      nodes: known ? nodesOf(out) : [],
    };
  }

  function grid(key) {
    const out = raw();
    if (out === null) throw new PushFoldLabError('PFLAB_NOT_READY', 'the solve is still running');
    const node = out.nodes.find((n) => n.key === key);
    if (node === undefined) throw invalid('no such decision');
    const rows = LAYOUT.map((row) => row.map((slot) => ({ cls: slot.cls, p: node.act[slot.index] })));
    return { key, seat: node.seat, rows };
  }

  return { advance, progress, stop() { stopped = true; return progress(); }, result, grid,
    ...(options.lendModel === true ? { analyzer: solver.analyzer, game: request } : {}) };
}
