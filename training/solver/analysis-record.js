// What the analysis of a finished tournament says of one host decision, and how the decisions add up (#545; pure).
//
// A row is one decision: solved (with a value), excluded (with one reason of a closed list), not solved (with a cause: no
// value, whatever was computed) or pending. A value is the loss of the action taken against the best action of the solved
// game — an approximate equilibrium of a simplified game whose ranges are estimates. It is no proof of a GTO answer, of
// skill or of winnings, and the accuracy beside it is the whole game's, not a bound on this decision's loss.
//
// Values are made here from what the solvers answer, field by field: a range, a strategy table or anything else an answer
// carries never reaches a row.
import { classOfCards } from '../../shared/poker-eval.js';
import { CONVERGED_SHARE } from './solution.js';

export const ANALYSIS_SCHEMA_VERSION = 1;
export const ANALYSIS_KIND = 'lab-analysis';
// Raised whenever what a value means changes: the solver's discounting, a tree's defaults, how far a solve is taken and what is
// close enough, the support thresholds, how ranges are estimated, how stacks are rounded, what a loss is. A record of other rules is not compared, it is solved again.
export const ANALYSIS_RULES = '1';
export const ANALYSIS_LIMITS = Object.freeze({ rows: 2000, rowBytes: 2048 });

// Why a decision has no value: of several that hold, the first that is asked. That is this order before the flop, and after it
// from-replay.js' own, in which a player who is all in already (line-not-in-tree) and the stacks come before the chart. The list
// is closed (#545, the coordinator's ruling).
//   legacy-record       the hand was recorded before the engine's rules v2
//   ante                a big-blind ante was played
//   unreadable          the record does not add up, or the host's own snapshot of the decision is missing or there are two
//   payouts             the tournament pays more than one place: chips are not what is won
//   forced              the engine acted for a player, here or before
//   multiway            more than two players saw the flop
//   stack-range         stacks no solver here takes (before the flop; after it, next to nothing behind)
//   no-preflop-range    the reference chart does not cover the preflop line
//   line-not-in-tree    what was done before is not part of the solved game
//   action-not-in-tree  what the host did is not part of the solved game
//   hand-outside-range  on the flop, a hand the estimated range does not hold
//   table-missing       the three-seat all-in table was not built on this machine
//   rarely-played       the solve hardly plays this action or this line, so it has no value to give (no value is not no loss)
export const ANALYSIS_REASONS = Object.freeze(['legacy-record', 'ante', 'unreadable', 'payouts', 'forced', 'multiway', 'stack-range', 'no-preflop-range',
  'line-not-in-tree', 'action-not-in-tree', 'hand-outside-range', 'table-missing', 'rarely-played']);
// Which refusal of the grading a rarely played decision met (training/solver/solution.js grade).
export const RARE_DETAILS = Object.freeze(['action-not-supported', 'line-not-reached', 'hand-not-possible']);
// Why a decision was not solved. The first two come out the same however often it is tried.
export const NOT_SOLVED_CAUSES = Object.freeze(['accuracy', 'too-large', 'deadline', 'memory', 'failed']);

const mbb = (bb) => Math.round(bb * 1000);
const milli = (bb) => mbb(bb) / 1000;
const step = ({ kind, to }) => ({ kind, to: to ?? null });

/**
 * A row as it is before anything is solved: `plan` is what analysis-plan.js planDecision made of action `at` of the hand. Its
 * id is the action's place in the game: a record may name a decision by no id, or by the same one twice. `measured` says how
 * well a solve that came to its end was solved, whether it gave a value or not; it is null when there was none.
 */
export function rowOf(hand, at, decisionId, plan) {
  return { id: `${hand}:${at}`, hand, at, decisionId: decisionId ?? null, street: plan.street, status: plan.status, reason: plan.reason, detail: null, cause: plan.cause ?? null, kind: plan.kind,
    input: plan.input, shown: plan.shown, measured: null, value: null };
}
const settled = (row, fields) => ({ ...row, status: 'solved', reason: null, detail: null, cause: null, measured: null, value: null, ...fields });
/** `measured` goes with `accuracy` alone: what a solve that was cut short had reached is no result. */
export const notSolved = (row, cause, measured = null) => {
  if (!NOT_SOLVED_CAUSES.includes(cause) || (measured !== null) !== (cause === 'accuracy')) throw new TypeError(`unknown cause ${cause}`);
  return settled(row, { status: 'not-solved', cause, measured });
};
const rare = (row, detail, measured) => {
  if (!RARE_DETAILS.includes(detail)) throw new TypeError(`unknown refusal ${detail}`);
  return settled(row, { status: 'excluded', reason: 'rarely-played', detail, measured });
};
// A winner-take-all tournament's prize equity is a player's share of the chips, so a loss of chips is the same loss of prize
// money, said in big blinds of it.
const lossOf = (bb) => ({ lossBb: { chip: milli(bb), prize: milli(bb) }, prizeBasis: 'winner-take-all' });

/** Whether a postflop solve that is over gives a value: it met its goal, or ran its iterations and is close enough. */
export function postflopCause(status) {
  const share = status?.exploitabilityShare;
  if (status?.stopped === 'goal') return null;
  if (status?.stopped === 'target') return typeof share === 'number' && share <= CONVERGED_SHARE ? null : 'accuracy';
  return status?.stopped === 'deadline' ? 'deadline' : 'failed';
}

const postflopMeasured = (plan, status) => ({ tree: plan.tree, exploitability: status.exploitabilityShare, iterations: status.iteration, stopped: status.stopped });

/** The row of a postflop decision whose solve is over without a value (postflopCause). */
export const postflopUnsolved = (row, plan, status, cause) => notSolved(row, cause, cause === 'accuracy' ? postflopMeasured(plan, status) : null);

/** The row of a postflop decision whose solve gives a value: `grade` and `status` are the solver child's answer. */
export function postflopRow(row, plan, grade, status) {
  const measured = postflopMeasured(plan, status);
  if (!grade.comparable) return rare(row, grade.reason, measured);
  const { actions, hand } = grade.node;
  return settled(row, { measured, value: {
    ...lossOf(grade.gap), chosen: step(actions[grade.action]), best: step(actions[grade.bestAction]), compared: grade.alternatives, actions: actions.length,
    frequency: grade.frequency, evBb: { chosen: hand.ev[grade.action], best: grade.best }, outside: grade.outside, spotKeys: [...plan.spotKeys],
  } });
}

/** The row of a push/fold decision: `answer` is what the analysis thread says (training/solver/analysis-pushfold.js). */
export function pushFoldRow(row, plan, answer) {
  const measured = { model: { kind: answer.model.kind, maxIn: answer.model.maxIn, tables: { ...answer.model.tables } }, maxGainBb: answer.maxGainBb, iterations: answer.iterations,
    stacks: structuredClone(plan.stacks) };
  if (!answer.accurate) return notSolved(row, 'accuracy', measured);
  if (answer.refused !== null) return rare(row, answer.refused, measured);
  const kinds = ['fold', plan.enter];
  return settled(row, { measured, value: {
    ...lossOf(answer.lossBb), chosen: step({ kind: kinds[plan.action] }), best: step({ kind: kinds[answer.best] }), compared: answer.compared, actions: 2,
    frequency: Math.round(answer.frequency * 1e4) / 1e4, marginBb: milli(answer.marginBb), outside: false,
  } });
}

/** A row that need not be solved again when its input is the same. (A row told apart by what was read has no input.) */
export const standsAsSolved = (row) => row.input !== null && (row.status === 'solved' || row.reason === 'rarely-played' || row.cause === 'accuracy');

// ---- sums --------------------------------------------------------------------------------------------------------
// Whole thousandths of a big blind: the same sum in whatever order the rows come.

const hypothetical = (row) => row.status === 'solved' && row.value.outside;
const uncompared = (row) => row.status === 'solved' && !row.value.outside && row.value.compared < 2;
export const counts = (row) => row.status === 'solved' && !row.value.outside && row.value.compared >= 2;
const sumOf = (rows) => {
  const sum = { chip: 0, prize: 0 };
  for (const { value } of rows) { sum.chip += mbb(value.lossBb.chip); sum.prize += mbb(value.lossBb.prize); }
  return { chip: sum.chip / 1000, prize: sum.prize / 1000 };
};

/** How many decisions there are of each kind, and what the counted ones lost. Every decision is in exactly one number. */
export function totalsOf(rows) {
  const of = (test) => rows.filter(test).length;
  return { decisions: rows.length, counted: of(counts), hypothetical: of(hypothetical), uncompared: of(uncompared),
    excluded: Object.fromEntries(ANALYSIS_REASONS.map((reason) => [reason, of((row) => row.status === 'excluded' && row.reason === reason)])),
    notSolved: of((row) => row.status === 'not-solved'), pending: of((row) => row.status === 'pending'), lossBb: sumOf(rows.filter(counts)) };
}

const AGGRESSIVE = new Set(['bet', 'raise', 'allin']);
function shiftOf({ lossBb, chosen, best }) {
  if (lossBb.chip === 0) return 'none';
  if (chosen.kind === 'fold') return 'folded-too-much';
  if (AGGRESSIVE.has(chosen.kind)) return AGGRESSIVE.has(best.kind) ? 'sizing' : 'too-aggressive';
  if (AGGRESSIVE.has(best.kind)) return 'too-passive';
  // A call that should have been a fold. (A check loses to a bet only, a call to a fold or a raise.)
  return 'called-too-much';
}
const banded = (bounds, names) => (value) => names[bounds.findIndex((bound) => value <= bound)] ?? names.at(-1);
const depthBand = banded([10, 15, 25, 50], ['0-10', '10-15', '15-25', '25-50', '50+']);
const seatBand = banded([2, 3, 6], ['2', '3', '4-6', '7-9']);
// The hand that was dealt, whatever the street: the first of these that holds.
function handGroup(hole) {
  const cls = classOfCards(hole);
  if (cls.length === 2) return 'pair';
  if (/^[AKQJT]{2}/.test(cls)) return 'broadway';
  if (cls.startsWith('A')) return 'ace';
  return cls.endsWith('s') ? 'suited' : 'offsuit';
}
export const LEAK_AXES = Object.freeze({
  street: Object.freeze({ names: Object.freeze(['preflop', 'flop', 'turn', 'river']), of: (row) => row.street }),
  position: Object.freeze({ names: null, of: (row) => row.shown.position }),
  depth: Object.freeze({ names: Object.freeze(['0-10', '10-15', '15-25', '25-50', '50+']), of: (row) => depthBand(row.shown.depthBb) }),
  seats: Object.freeze({ names: Object.freeze(['2', '3', '4-6', '7-9']), of: (row) => seatBand(row.shown.seats) }),
  shift: Object.freeze({ names: Object.freeze(['folded-too-much', 'called-too-much', 'too-passive', 'too-aggressive', 'sizing', 'none']), of: (row) => shiftOf(row.value) }),
  hand: Object.freeze({ names: Object.freeze(['pair', 'broadway', 'ace', 'suited', 'offsuit']), of: (row) => handGroup(row.shown.hole) }),
});

/** Where the counted losses are, along each axis: only cells with a decision, in the axis' own order. */
export function leaksOf(rows) {
  const counted = rows.filter(counts);
  return Object.fromEntries(Object.entries(LEAK_AXES).map(([axis, { names, of }]) => {
    const cells = new Map();
    for (const row of counted) { const name = of(row); if (!cells.has(name)) cells.set(name, []); cells.get(name).push(row); }
    const order = names ?? [...cells.keys()].sort();
    return [axis, order.filter((name) => cells.has(name)).map((name) => {
      const mine = cells.get(name);
      // (Of two that lost the same, the earlier one, however the rows come.)
      const later = (a, b) => a.hand - b.hand || a.at - b.at;
      const [largest] = [...mine].sort((a, b) => b.value.lossBb.chip - a.value.lossBb.chip || later(a, b));
      return { name, decisions: mine.length, lossBb: sumOf(mine), largest: { id: largest.id, lossBb: { ...largest.value.lossBb } } };
    })];
  }));
}

// ---- the record --------------------------------------------------------------------------------------------------
// One document per game. Times are in `meta` and nowhere else: `game` and `decisions` depend on the hands, the rules and the
// tables alone (a decision that ran out of time or memory is not solved, whatever it had computed).

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isoOk = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const whole = (value, min = 0) => Number.isSafeInteger(value) && value >= min;
const number = (value) => typeof value === 'number' && Number.isFinite(value);
const orNull = (ok) => (value) => value === null || ok(value);
const text = (value) => typeof value === 'string' && value.length > 0 && value.length <= 200;
const list = (ok) => (value) => Array.isArray(value) && value.every(ok);
const sha = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const loss = (value) => number(value) && value >= 0;
const shape = (fields) => (value) => keysAre(value, Object.keys(fields)) && Object.entries(fields).every(([key, ok]) => ok(value[key]));
const actionOk = shape({ kind: text, to: orNull(number) });
const common = { lossBb: shape({ chip: loss, prize: loss }), prizeBasis: (value) => value === 'winner-take-all', chosen: actionOk, best: actionOk,
  compared: (value) => whole(value, 1), actions: (value) => whole(value, 1), frequency: orNull(number), outside: (value) => typeof value === 'boolean' };
const flag = (value) => typeof value === 'boolean';
const positive = (value) => whole(value, 1);
const VALUES = Object.freeze({
  postflop: shape({ ...common, evBb: shape({ chosen: number, best: number }), spotKeys: list(text) }),
  pushfold: shape({ ...common, marginBb: number }),
});
const MEASURES = Object.freeze({
  postflop: shape({ tree: text, exploitability: orNull(loss), iterations: (value) => whole(value), stopped: text }),
  pushfold: shape({ model: shape({ kind: text, maxIn: (value) => whole(value, 2), tables: (value) => plain(value) && Object.entries(value).every(([name, digest]) => text(name) && sha(digest)) }),
    maxGainBb: loss, iterations: (value) => whole(value), stacks: shape({ played: list(positive), bb: positive, solved: list(positive), rounded: flag, tied: flag }) }),
});
const shownOk = shape({ position: orNull(text), seats: (value) => whole(value), potBb: orNull(number), toCallBb: orNull(number), depthBb: orNull(number), hole: orNull(list(text)),
  board: list(text), action: text, toBb: orNull(number), potType: orNull(text), projected: list(text) });
const ROW = shape({ id: text, hand: (value) => whole(value, 1), at: (value) => whole(value), decisionId: orNull(text), street: orNull(text), status: text, reason: orNull(text), detail: orNull(text), cause: orNull(text), kind: orNull(text),
  input: orNull(sha), shown: shownOk, measured: () => true, value: () => true });
/** Whether a row is one this module makes: its state, its reason or cause, how it was measured and its value go together. */
export function rowOk(row) {
  if (!ROW(row)) return false;
  const { status, reason, detail, cause, kind, input, measured, value } = row;
  if (row.id !== `${row.hand}:${row.at}` || (kind !== null && !Object.hasOwn(VALUES, kind))) return false;
  // An action that names no street is told as one that cannot be read.
  if (row.street === null && (status !== 'excluded' || kind !== null)) return false;
  const over = status === 'solved' || reason === 'rarely-played' || cause === 'accuracy';
  if (over ? kind === null || input === null || !MEASURES[kind](measured) : measured !== null) return false;
  if (status === 'solved') return reason === null && detail === null && cause === null && VALUES[kind](value);
  if (value !== null) return false;
  if (status === 'pending') return reason === null && detail === null && cause === null && kind !== null && input !== null;
  if (status === 'not-solved') return reason === null && detail === null && NOT_SOLVED_CAUSES.includes(cause) && kind !== null;
  return status === 'excluded' && ANALYSIS_REASONS.includes(reason) && cause === null && (reason === 'rarely-played' ? RARE_DETAILS.includes(detail) : detail === null);
}
const metaOk = shape({ createdAt: isoOk, updatedAt: isoOk, savedAt: orNull(isoOk), solveMs: (value) => whole(value) });
const gameOk = shape({ seats: (value) => whole(value, 2), hands: (value) => whole(value), unreadableHands: (value) => whole(value) });
/** 'ok', 'newer' (a later format: left alone), 'outdated' (of other rules: solved again) or 'corrupt'. */
export function documentState(doc, gameId) {
  if (plain(doc) && typeof doc.schemaVersion === 'number' && doc.schemaVersion > ANALYSIS_SCHEMA_VERSION) return 'newer';
  if (!keysAre(doc, ['schemaVersion', 'kind', 'rules', 'gameId', 'meta', 'game', 'decisions']) || doc.schemaVersion !== ANALYSIS_SCHEMA_VERSION || doc.kind !== ANALYSIS_KIND
    || !text(doc.rules) || doc.gameId !== gameId || !metaOk(doc.meta) || !gameOk(doc.game) || !Array.isArray(doc.decisions)) return 'corrupt';
  if (doc.rules !== ANALYSIS_RULES) return 'outdated';
  return doc.decisions.length <= ANALYSIS_LIMITS.rows && doc.decisions.every(rowOk) ? 'ok' : 'corrupt';
}
/** The document's text. A row over its bound, or not of this module's making, is a defect of what made it: it is thrown. */
export function documentText({ gameId, meta, game, decisions }) {
  if (decisions.length > ANALYSIS_LIMITS.rows) throw new RangeError('too many decisions');
  for (const row of decisions) {
    if (!rowOk(row)) throw new TypeError(`row ${row?.id} is not a row of the analysis`);
    if (new TextEncoder().encode(JSON.stringify(row)).length > ANALYSIS_LIMITS.rowBytes) throw new RangeError(`row ${row.id} is too long`);
  }
  return JSON.stringify({ schemaVersion: ANALYSIS_SCHEMA_VERSION, kind: ANALYSIS_KIND, rules: ANALYSIS_RULES, gameId, meta, game, decisions });
}
/** Rows with what a record has already settled for the very same input in the place of what is not: to be solved, cut off, or without its table. */
export function mergeRows(rows, recorded) {
  const known = new Map((recorded ?? []).filter(standsAsSolved).map((row) => [row.id, row]));
  return rows.map((row) => {
    const open = row.input !== null && !standsAsSolved(row);
    const old = open ? known.get(row.id) : undefined;
    return old && old.input === row.input ? { ...row, status: old.status, reason: old.reason, detail: old.detail, cause: old.cause, measured: old.measured, value: old.value } : row;
  });
}
