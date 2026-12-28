// What the analysis of a finished tournament says of one host decision, and how the decisions add up (#545; pure).
//
// A row is one decision: solved (with a value), excluded (with one reason of a closed list), not solved (with a cause: no
// value, whatever was computed) or pending. A value is the loss of the action taken against the best action of the solved
// game — an approximate equilibrium of a simplified game whose ranges are estimates — in chips and in prize money. It is no
// proof of a GTO answer, of skill or of winnings, and the accuracy beside it is the whole game's, not a bound on this decision's loss.
//
// Values are made here from what the solvers answer, field by field: a range, a strategy table or anything else an answer
// carries never reaches a row.
import { classOfCards } from '../../shared/poker-eval.js';
import { PAYOUT_SCALE } from '../../shared/payouts.js';
import { PRIZE_BASES, prizeLoss } from './analysis-prizes.js';
import { CONVERGED_SHARE } from './solution.js';

// 2: a row says what the hand was played for, and which of its two solves a value is missing from. (1 is solved again.)
export const ANALYSIS_SCHEMA_VERSION = 2;
export const ANALYSIS_KIND = 'lab-analysis';
// Raised whenever what a value means changes: the solver's discounting, a tree's defaults, how far a solve is taken and what is
// close enough, the support thresholds, how ranges are estimated, how stacks are rounded, what a loss is. A record of other rules is not compared, it is solved again.
// 2: decisions of ante hands and of tournaments that pay several places are solved, and a loss of prize money is one of its own.
export const ANALYSIS_RULES = '2';
export const ANALYSIS_LIMITS = Object.freeze({ rows: 2000, rowBytes: 2048 });

// Why a decision has no value: of several that hold, the first that is asked. That is this order before the flop, and after it
// from-replay.js' own, in which a player who is all in already (line-not-in-tree) and the stacks come before the chart. The list
// is closed (#545, the coordinator's ruling).
//   legacy-record       the hand was recorded before the engine's rules v2
//   unreadable          the record does not add up, the host's own snapshot of the decision is missing or there are two, or what
//                       the hand says of the ante or the snapshot of the places paid is not what the game was set to
//   forced              the engine acted for a player, here or before
//   multiway            more than two players saw the flop
//   stack-range         stacks no solver here takes (before the flop; after it, next to nothing behind)
//   ante                before the flop, in a game whose ante was set to less than the whole big blind
//   no-preflop-range    the reference chart does not cover the preflop line
//   line-not-in-tree    what was done before is not part of the solved game
//   action-not-in-tree  what the host did is not part of the solved game
//   hand-outside-range  on the flop, a hand the estimated range does not hold
//   payouts             several places are paid, and these stacks and prizes make no spot that can be solved for prize money
//   table-missing       the three-seat all-in table was not built on this machine
//   rarely-played       the solve hardly plays this action or this line, so it has no value to give (no value is not no loss)
export const ANALYSIS_REASONS = Object.freeze(['legacy-record', 'unreadable', 'forced', 'multiway', 'stack-range', 'ante', 'no-preflop-range',
  'line-not-in-tree', 'action-not-in-tree', 'hand-outside-range', 'payouts', 'table-missing', 'rarely-played']);
// Which refusal of the grading a rarely played decision met (training/solver/solution.js grade).
export const RARE_DETAILS = Object.freeze(['action-not-supported', 'line-not-reached', 'hand-not-possible']);
// Why a decision was not solved. The first two come out the same however often it is tried.
export const NOT_SOLVED_CAUSES = Object.freeze(['accuracy', 'too-large', 'deadline', 'memory', 'failed']);

const mbb = (bb) => Math.round(bb * 1000);
const milli = (bb) => mbb(bb) / 1000;
const step = ({ kind, to }) => ({ kind, to: to ?? null });

/**
 * A row as it is before anything is solved: `plan` is what analysis-plan.js planDecision made of action `at` of the hand. Its
 * id is the action's place in the game: a record may name a decision by no id, or by the same one twice.
 *   prizes    what the hand was played for (analysis-prizes.js prizesOf), of every decision a solve was settled for
 *   side      whose solve a decision without a value lacks one for: the chips' ('chip'), or the prizes' ('prize')
 *   measured  how well a solve that came to its end was solved, whether it gave a value or not (null: none did). Its `prize`
 *             says the same of the prizes' own solve
 */
export function rowOf(hand, at, decisionId, plan) {
  return { id: `${hand}:${at}`, hand, at, decisionId: decisionId ?? null, street: plan.street, status: plan.status, reason: plan.reason, detail: null, cause: plan.cause ?? null, side: null, kind: plan.kind,
    input: plan.input, prizes: plan.prizes && structuredClone(plan.prizes), shown: plan.shown, measured: null, value: null };
}

// ---- what one solve answers --------------------------------------------------------------------------------------
// A decision is solved in chips and, where prize money is no share of the chips, once more for the prizes: the same game with
// another utility. What came of either is said in one shape, whichever solver it was: { cause, detail, measured, value }.
//   cause     why the solve came to no end that gives a value (NOT_SOLVED_CAUSES), or null
//   detail    why a solve that did says nothing of this decision (RARE_DETAILS), or null
//   measured  how well it was solved: with a value, with `detail`, and with `accuracy` alone of the causes (what a solve that
//             was cut short had reached is no result)
//   value     what is said of the decision; `gap` is the loss as it was computed, not rounded
const answerOf = (fields) => ({ cause: null, detail: null, measured: null, value: null, ...fields });
/** A solve that gave no value, and was not solved to its end but too roughly (which its answer says). */
export function unanswered(cause) {
  if (!NOT_SOLVED_CAUSES.includes(cause) || cause === 'accuracy') throw new TypeError(`unknown cause ${cause}`);
  return answerOf({ cause });
}
const rare = (detail, measured) => {
  if (!RARE_DETAILS.includes(detail)) throw new TypeError(`unknown refusal ${detail}`);
  return answerOf({ detail, measured });
};
// (A loss that is no number is an error, never nothing lost: a solver child of before it said one is not believed.)
function gapOf(gap) {
  if (typeof gap !== 'number' || !Number.isFinite(gap) || gap < 0) throw Object.assign(new Error('a loss that is no number'), { code: 'LAB_FAILED' });
  return gap;
}

/** Whether a postflop solve that is over gives a value: it met its goal, or ran its iterations and is close enough. */
export function postflopCause(status) {
  const share = status?.exploitabilityShare;
  if (status?.stopped === 'goal') return null;
  if (status?.stopped === 'target') return typeof share === 'number' && share <= CONVERGED_SHARE ? null : 'accuracy';
  return status?.stopped === 'deadline' ? 'deadline' : 'failed';
}

const postflopMeasured = (plan, status) => ({ tree: plan.tree, exploitability: status.exploitabilityShare, iterations: status.iteration, stopped: status.stopped });

/** What a postflop solve that is over says: `status` is the solver child's, `grade` its answer (when postflopCause is null). */
export function postflopAnswer(plan, status, grade = null) {
  const cause = postflopCause(status);
  if (cause !== null) return cause === 'accuracy' ? answerOf({ cause, measured: postflopMeasured(plan, status) }) : unanswered(cause);
  const measured = postflopMeasured(plan, status);
  if (!grade.comparable) return rare(grade.reason, measured);
  const { actions, hand } = grade.node;
  return answerOf({ measured, value: {
    gap: gapOf(grade.exact?.gap), chosen: step(actions[grade.action]), best: step(actions[grade.bestAction]), compared: grade.alternatives, actions: actions.length,
    frequency: grade.frequency, outside: grade.outside, evBb: { chosen: hand.ev[grade.action], best: grade.best }, spotKeys: [...plan.spotKeys],
  } });
}

/** What a push/fold solve says: `answer` is the analysis thread's (training/solver/analysis-pushfold.js). */
export function pushFoldAnswer(plan, answer) {
  const measured = { model: { kind: answer.model.kind, maxIn: answer.model.maxIn, tables: { ...answer.model.tables } }, maxGainBb: answer.maxGainBb, iterations: answer.iterations,
    stacks: structuredClone(plan.stacks) };
  if (!answer.accurate) return answerOf({ cause: 'accuracy', measured });
  if (answer.refused !== null) return rare(answer.refused, measured);
  const kinds = ['fold', plan.enter];
  return answerOf({ measured, value: {
    gap: gapOf(answer.lossBb), chosen: step({ kind: kinds[plan.action] }), best: step({ kind: kinds[answer.best] }), compared: answer.compared, actions: 2,
    frequency: Math.round(answer.frequency * 1e4) / 1e4, outside: false, marginBb: milli(answer.marginBb),
  } });
}

// Of the prizes' solve, what is not the chips' as well: a push/fold decision is one of the same model and the same stacks.
const PRIZE_MEASURED = Object.freeze({ postflop: (measured) => measured, pushfold: ({ maxGainBb, iterations }) => ({ maxGainBb, iterations }) });
// Parts of the whole prize pool a loss is, in ten-billionths: what losses at different blinds have in common. One that is there is
// never none.
const POOL_PARTS = 1e10;

/**
 * The row of a decision from what its solves say: `chip` is the chips' answer, `prize` the prizes' (null when there was no such
 * solve). It has a value when every solve it needs gave one: a loss of chips alone is not told. A loss of prize money is
 * in big blinds of the whole pool (prizeLoss), and rounded once, as it is written.
 */
export function pairedRow(row, plan, chip, prize = null) {
  const side = chip.value === null ? 'chip' : prize !== null && prize.value === null ? 'prize' : null;
  const measured = chip.measured && { ...chip.measured, prize: prize?.measured ? PRIZE_MEASURED[plan.kind](prize.measured) : null };
  const made = { ...row, status: 'solved', reason: null, detail: null, cause: null, side, measured, value: null };
  if (side !== null) {
    const { cause, detail } = side === 'chip' ? chip : prize;
    return cause !== null ? { ...made, status: 'not-solved', cause } : { ...made, status: 'excluded', reason: 'rarely-played', detail };
  }
  const { gap, ...value } = chip.value;
  const lost = prizeLoss((prize ?? chip).value.gap, plan.prizes);
  return { ...made, value: { lossBb: { chip: milli(gap), prize: milli(lost) }, lossPool: lost > 0 ? Math.max(1, Math.round((lost / plan.chipsBb) * POOL_PARTS)) : 0, ...value,
    prize: prize && { best: prize.value.best, compared: prize.value.compared, frequency: prize.value.frequency } } };
}

/** A row that need not be solved again when its input is the same. (A row told apart by what was read has no input.) */
export const standsAsSolved = (row) => row.input !== null && (row.status === 'solved' || row.reason === 'rarely-played' || row.cause === 'accuracy');

// ---- sums --------------------------------------------------------------------------------------------------------
// Whole thousandths of a big blind: the same sum in whatever order the rows come.

const hypothetical = (row) => row.status === 'solved' && row.value.outside;
// (With something to compare the action with, in either solve.)
export const counts = (row) => row.status === 'solved' && !row.value.outside && row.value.compared >= 2 && (row.value.prize === null || row.value.prize.compared >= 2);
const uncompared = (row) => row.status === 'solved' && !row.value.outside && !counts(row);
const sumOf = (rows) => {
  const sum = { chip: 0, prize: 0 };
  for (const { value } of rows) { sum.chip += mbb(value.lossBb.chip); sum.prize += mbb(value.lossBb.prize); }
  return { chip: sum.chip / 1000, prize: sum.prize / 1000 };
};

/**
 * How many decisions there are of each kind, and what the counted ones lost. Every decision is in exactly one number of the first
 * eight. Of the counted ones: `lossPool` is their loss in parts of a whole prize pool, `by` how many there are of each
 * prize basis, `anteRanges` how many were solved with the ranges of a chart that knows no ante.
 */
export function totalsOf(rows) {
  const of = (test) => rows.filter(test).length;
  const counted = rows.filter(counts);
  return { decisions: rows.length, counted: of(counts), hypothetical: of(hypothetical), uncompared: of(uncompared),
    excluded: Object.fromEntries(ANALYSIS_REASONS.map((reason) => [reason, of((row) => row.status === 'excluded' && row.reason === reason)])),
    notSolved: of((row) => row.status === 'not-solved'), pending: of((row) => row.status === 'pending'), lossBb: sumOf(counted),
    lossPool: counted.reduce((sum, { value }) => sum + value.lossPool, 0), by: Object.fromEntries(PRIZE_BASES.map((basis) => [basis, counted.filter(({ prizes }) => prizes.basis === basis).length])),
    anteRanges: counted.filter(({ shown }) => shown.projected.includes('ante')).length };
}

const AGGRESSIVE = new Set(['bet', 'raise', 'allin']);
// Which way a decision was off, for the prizes. (Nothing on record as lost of them, it was not: it may have lost chips.)
function shiftOf({ lossBb, chosen, best: ofChips, prize }) {
  const best = prize?.best ?? ofChips;
  if (lossBb.prize === 0) return 'none';
  if (chosen.kind === 'fold') return 'folded-too-much';
  if (AGGRESSIVE.has(chosen.kind)) return AGGRESSIVE.has(best.kind) ? 'sizing' : 'too-aggressive';
  if (AGGRESSIVE.has(best.kind)) return 'too-passive';
  // A call that should have been a fold. (A check loses to a bet only, a call to a fold or a raise.)
  return 'called-too-much';
}
const banded = (bounds, names) => (value) => names[bounds.findIndex((bound) => value <= bound)] ?? names.at(-1);
const depthBand = banded([10, 15, 25, 50], ['0-10', '10-15', '15-25', '25-50', '50+']);
const seatBand = banded([2, 3, 6], ['2', '3', '4-6', '7-9']);
// How far the paid places were: `seats` players were dealt into the hand, and `paid` places are paid.
function pressureOf({ seats, paid }) {
  if (paid === 1) return 'winner-take-all';
  return seats > paid + 1 ? 'before-bubble' : seats === paid + 1 ? 'bubble' : 'in-the-money';
}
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
  pressure: Object.freeze({ names: Object.freeze(['before-bubble', 'bubble', 'in-the-money', 'winner-take-all']), of: (row) => pressureOf(row.shown) }),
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
      // (By the loss of prize money, as the page's list. Of two that lost the same, the earlier one, however the rows come.)
      const later = (a, b) => a.hand - b.hand || a.at - b.at;
      const [largest] = [...mine].sort((a, b) => b.value.lossBb.prize - a.value.lossBb.prize || b.value.lossBb.chip - a.value.lossBb.chip || later(a, b));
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
const common = { lossBb: shape({ chip: loss, prize: loss }), lossPool: (value) => whole(value), chosen: actionOk, best: actionOk,
  compared: (value) => whole(value, 1), actions: (value) => whole(value, 1), frequency: orNull(number), outside: (value) => typeof value === 'boolean',
  prize: orNull(shape({ best: actionOk, compared: (value) => whole(value, 1), frequency: orNull(number) })) };
const flag = (value) => typeof value === 'boolean';
const positive = (value) => whole(value, 1);
const VALUES = Object.freeze({
  postflop: shape({ ...common, evBb: shape({ chosen: number, best: number }), spotKeys: list(text) }),
  pushfold: shape({ ...common, marginBb: number }),
});
const solvedTo = { tree: text, exploitability: orNull(loss), iterations: (value) => whole(value), stopped: text };
const gained = { maxGainBb: loss, iterations: (value) => whole(value) };
const MEASURES = Object.freeze({
  postflop: shape({ ...solvedTo, prize: orNull(shape(solvedTo)) }),
  pushfold: shape({ model: shape({ kind: text, maxIn: (value) => whole(value, 2), tables: (value) => plain(value) && Object.entries(value).every(([name, digest]) => text(name) && sha(digest)) }),
    ...gained, prize: orNull(shape(gained)), stacks: shape({ played: list(positive), bb: positive, solved: list(positive), rounded: flag, tied: flag }) }),
});
// (The prizes are what prizesOf makes: how many of them there are says which basis they are, but for the first.)
const PRIZES = shape({ basis: (value) => PRIZE_BASES.includes(value), contested: (value) => whole(value) && value <= PAYOUT_SCALE, rest: list(positive) });
const prizesOk = (value) => PRIZES(value) && value.rest.reduce((sum, share) => sum + share, 0) === value.contested && value.rest.length <= 9
  && (value.basis === 'winner-take-all' ? value.rest.length === 1 && value.contested === PAYOUT_SCALE : value.basis === ['flat', 'linear'][value.rest.length] || (value.basis === 'icm' && value.rest.length >= 2));
const shownOk = shape({ position: orNull(text), seats: (value) => whole(value), potBb: orNull(number), toCallBb: orNull(number), depthBb: orNull(number), hole: orNull(list(text)),
  board: list(text), action: text, toBb: orNull(number), potType: orNull(text), projected: list(text), paid: positive, anteBb: orNull(number) });
const ROW = shape({ id: text, hand: (value) => whole(value, 1), at: (value) => whole(value), decisionId: orNull(text), street: orNull(text), status: text, reason: orNull(text), detail: orNull(text), cause: orNull(text), side: orNull((value) => value === 'chip' || value === 'prize'), kind: orNull(text),
  input: orNull(sha), prizes: orNull(prizesOk), shown: shownOk, measured: () => true, value: () => true });
/** Whether a row is one this module makes: its state, its reason or cause, how it was measured and its value go together. */
export function rowOk(row) {
  if (!ROW(row)) return false;
  const { status, reason, detail, cause, side, kind, input, prizes, measured, value } = row;
  if (row.id !== `${row.hand}:${row.at}` || (kind !== null && !Object.hasOwn(VALUES, kind))) return false;
  // An action that names no street is told as one that cannot be read.
  if (row.street === null && (status !== 'excluded' || kind !== null)) return false;
  if ((input === null) !== (prizes === null)) return false;
  // What was solved: a value has every solve the prizes ask for; without one, `side` says which gave none, and what is said of
  // the other. A solve that came to its end says how well it was solved, one that was cut short does not.
  const over = status === 'solved' || reason === 'rarely-played' || cause === 'accuracy';
  const tried = over || ['deadline', 'memory', 'failed'].includes(cause);
  if (tried ? kind === null || input === null || (side === null) !== (status === 'solved') : side !== null) return false;
  const twice = prizes?.basis === 'icm';
  if (side === 'prize' && !twice) return false;
  const [chips, second] = side === 'chip' ? [over, false] : side === 'prize' ? [true, over] : [over, over && twice];
  if (chips ? !MEASURES[kind](measured) || (measured.prize !== null) !== second : measured !== null) return false;
  if (status === 'solved') return reason === null && detail === null && cause === null && VALUES[kind](value) && (value.prize !== null) === twice;
  if (value !== null) return false;
  if (status === 'pending') return reason === null && detail === null && cause === null && kind !== null && input !== null;
  if (status === 'not-solved') return reason === null && detail === null && NOT_SOLVED_CAUSES.includes(cause) && kind !== null;
  return status === 'excluded' && ANALYSIS_REASONS.includes(reason) && cause === null && (reason === 'rarely-played' ? RARE_DETAILS.includes(detail) : detail === null);
}
const metaOk = shape({ createdAt: isoOk, updatedAt: isoOk, savedAt: orNull(isoOk), solveMs: (value) => whole(value) });
const gameOk = shape({ seats: (value) => whole(value, 2), hands: (value) => whole(value), unreadableHands: (value) => whole(value) });
/** 'ok', 'newer' (a later format: left alone), 'outdated' (of an earlier format or other rules: solved again) or 'corrupt'. */
export function documentState(doc, gameId) {
  if (plain(doc) && typeof doc.schemaVersion === 'number' && doc.schemaVersion > ANALYSIS_SCHEMA_VERSION) return 'newer';
  if (!keysAre(doc, ['schemaVersion', 'kind', 'rules', 'gameId', 'meta', 'game', 'decisions']) || !(whole(doc.schemaVersion, 1) && doc.schemaVersion <= ANALYSIS_SCHEMA_VERSION) || doc.kind !== ANALYSIS_KIND
    || !text(doc.rules) || doc.gameId !== gameId || !metaOk(doc.meta) || !gameOk(doc.game) || !Array.isArray(doc.decisions)) return 'corrupt';
  if (doc.schemaVersion !== ANALYSIS_SCHEMA_VERSION || doc.rules !== ANALYSIS_RULES) return 'outdated';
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
    return old && old.input === row.input ? { ...row, status: old.status, reason: old.reason, detail: old.detail, cause: old.cause, side: old.side, measured: old.measured, value: old.value } : row;
  });
}
