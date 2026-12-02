// The solver lab's trainer record: one row per answer to a trainer question, kept in `<store>/.training/lab-trainer.json`.
//
// Only the lab reads, sums up and writes this file (tools/lab-service.js is the one module that imports this one). It is
// a tally of its own: no score, goal, spaced review, learning-effect evaluation or play report reads it, and it is not
// a learning ledger. A row is an allow-listed projection — the spot's kind, the versions it was solved under, the
// question's own hand and the grade of the answer — never a strategy, a range or the value of another hand.
//
// What the trends compare is an answer with the model of a simplified game (estimated ranges, fixed bet sizes): an
// approximate equilibrium, not a proof of skill, winnings or a GTO answer.
import { isDeepStrictEqual } from 'node:util';
import { openContained, writeContained } from './training-store.js';
import { cardInt, classOfCards } from '../shared/poker-eval.js';
import { PRESET_SEATED, STREET_LINES, TREE_PRESETS, postflopOrder } from '../training/solver/presets.js';
import { POT_TYPES, situationKeys } from '../training/solver/preflop.js';
import { normalizeTreeConfig } from '../training/solver/tree.js';
import { CONVERGED_SHARE, DISPLAY_BANDS } from '../training/solver/solution.js';
import { COACH_RANGE_METHOD } from '../training/ranges/coach-estimate.js';

// Raised whenever what a row means changes: the solver's discounting, how a tree is built (normalizeTreeConfig's
// defaults included), grading (support, bands), the preset inputs (pot, stack, lines, how ranges are made and which
// chart keys a preset reads) or how a question is drawn. Rows of other rules are counted, never compared.
export const LAB_TRAINER_RULES = '1';
export const TRAINER_FILE = 'lab-trainer.json';
export const TRAINER_SCHEMA_VERSION = 1;
export const TRAINER_LIMITS = Object.freeze({ rows: 2000, bytes: 2 * 1024 * 1024, readBytes: 4 * 1024 * 1024 });
export const TRAINER_PERIODS = Object.freeze(['7d', '30d', 'all']);
const KIND = 'lab-trainer';
const DAY_TABLE = Object.freeze({ '7d': 7, '30d': 30, all: 30 });
const REASONS = new Set(['line-not-reached', 'hand-not-possible', 'action-not-supported']);
const ACTION_KINDS = new Set(['fold', 'check', 'call', 'bet', 'raise', 'allin']);
// The most actions a node of a preset tree offers: check, the bet sizes and all-in; or fold, call, the raise sizes
// and all-in.
export const TRAINER_ACTION_LIMIT = Math.max(...Object.values(TREE_PRESETS).flatMap((tree) => [tree.bet.length + 2, tree.raise.length + 3]));
const STREET_KINDS = Object.freeze(['turn', 'river']);
const SEATS = Object.freeze(['ip', 'oop']);
const TREE_NAMES = Object.freeze(Object.keys(TREE_PRESETS));

function coded(code, message, cause) {
  const error = new Error(message ?? code);
  error.code = code;
  if (cause !== undefined) error.cause = cause;
  return error;
}

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
const isoOk = (value) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) && new Date(Date.parse(value)).toISOString() === value;
const text = (value) => typeof value === 'string' && value.length > 0;
const int = (value, min, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(value) && value >= min && value <= max;
const share = (value, max) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max;
const card = (value) => typeof value === 'string' && cardInt(value) >= 0;

// ---- the file ----------------------------------------------------------------------------------------------------

function documentOk(doc) {
  return keysAre(doc, ['schemaVersion', 'kind', 'createdAt', 'dropped', 'lastDroppedAt', 'rows']) && doc.schemaVersion === TRAINER_SCHEMA_VERSION
    && doc.kind === KIND && isoOk(doc.createdAt) && int(doc.dropped, 0) && (doc.lastDroppedAt === null || isoOk(doc.lastDroppedAt)) && Array.isArray(doc.rows);
}

// The file's bytes and what they are (the bytes go with every outcome that has them: a corrupt file is kept as it was
// read, and a write first makes sure the file is still those bytes).
function readRaw(root, limits) {
  let bytes;
  try { bytes = openContained(root, [TRAINER_FILE], { maxBytes: limits.readBytes }); } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unavailable', code: typeof error?.code === 'string' ? error.code : 'READ_FAILED' };
  }
  let doc;
  // Strict UTF-8: a damaged byte is not read as U+FFFD (which a rewrite would then make permanent).
  try { doc = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { return { status: 'corrupt', code: 'BAD_JSON', bytes }; }
  // The version before anything else: a later format is left to the build that knows it.
  if (plain(doc) && typeof doc.schemaVersion === 'number' && doc.schemaVersion > TRAINER_SCHEMA_VERSION) return { status: 'newer', bytes };
  if (!documentOk(doc)) return { status: 'corrupt', code: 'BAD_SHAPE', bytes };
  return { status: 'ok', doc, bytes };
}

/**
 * The file as it is, one of five ways: `absent`; `ok` (with `doc`); `newer` (a later format, never read as this one);
 * `corrupt` (read within the bound, but not UTF-8 JSON or not this shape); `unavailable` (too large, an unsafe path,
 * an input error). Reading changes nothing. No copy is kept between calls: every caller sees the bytes on disk.
 */
export function readTrainerLog(root, { limits = TRAINER_LIMITS } = {}) {
  const { bytes: _bytes, ...read } = readRaw(root, limits);
  return read;
}

const fresh = (at) => ({ schemaVersion: TRAINER_SCHEMA_VERSION, kind: KIND, createdAt: at, dropped: 0, lastDroppedAt: null, rows: [] });

// The document with the oldest rows cut off, all at once, until it is within both bounds; the row just added always
// stays. Rows keep the order they arrived in, whatever their times say (a clock set back does not move them).
function bounded(doc, limits) {
  const texts = doc.rows.map((row) => JSON.stringify(row));
  const n = texts.length;
  const suffix = new Array(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) suffix[i] = suffix[i + 1] + Buffer.byteLength(texts[i]);
  // The time of the last row with one among the first `start` rows (one pass: each cut tried is looked up, not searched).
  const lastAt = new Array(n + 1);
  lastAt[0] = doc.lastDroppedAt;
  for (let i = 0; i < n; i += 1) lastAt[i + 1] = isoOk(doc.rows[i]?.at) ? doc.rows[i].at : lastAt[i];
  const lastDropped = (start) => lastAt[start];
  const head = (start) => `{"schemaVersion":${TRAINER_SCHEMA_VERSION},"kind":"${KIND}","createdAt":${JSON.stringify(doc.createdAt)},`
    + `"dropped":${doc.dropped + start},"lastDroppedAt":${JSON.stringify(start ? lastDropped(start) : doc.lastDroppedAt)},"rows":[`;
  const size = (start) => Buffer.byteLength(head(start)) + suffix[start] + Math.max(0, n - start - 1) + 2;
  let start = Math.max(0, n - limits.rows);
  while (start < n - 1 && size(start) > limits.bytes) start += 1;
  return { bytes: Buffer.from(`${head(start)}${texts.slice(start).join(',')}]}`), rows: n - start, dropped: doc.dropped + start, cut: start };
}

/**
 * Adds one row, in one atomic publication (called inside the drill lock, which every write of the lab's takes). A
 * missing file is made, and only if it is still missing (create-only); a corrupt one is first kept, as the very bytes
 * that were found corrupt, under another name (never over an existing file) and a new one is started — if it cannot be
 * kept, nothing is written. A newer or unreadable file is never written over. Just before an existing file is replaced
 * it is read again: if it is no longer the bytes this row was added to (another process put a file there — a restore,
 * a newer build), nothing is written. (What a process outside the drill lock does between that look and the rename
 * itself is beyond any check; a restore is done with the study service stopped.) Throws with a code when the row is
 * not recorded; returns what the file now holds. `beforePublish` is a test seam, called once the new bytes are ready.
 */
export function appendTrainerRow(root, row, { at, limits = TRAINER_LIMITS, beforePublish } = {}) {
  if (!isoOk(at)) throw coded('TRAINER_BAD_TIME', 'the record time must be a canonical ISO string');
  const current = readRaw(root, limits);
  let doc;
  if (current.status === 'ok') doc = current.doc;
  else if (current.status === 'absent') doc = fresh(at);
  else if (current.status === 'corrupt') {
    const preservedAs = `lab-trainer.corrupt-${at.replace(/[:.]/g, '-')}.json`;
    try { writeContained(root, [preservedAs], current.bytes, { mode: 'create' }); } catch (error) {
      throw coded('TRAINER_PRESERVE_FAILED', 'the record is damaged and could not be kept aside', error);
    }
    doc = fresh(at);
  } else throw coded(current.status === 'newer' ? 'TRAINER_NEWER' : 'TRAINER_UNAVAILABLE', `the record is ${current.status}`);
  // A document of its own: what was read is not what is written, and nothing is kept once this returns.
  const next = bounded({ ...doc, rows: [...doc.rows, row] }, limits);
  beforePublish?.();
  if (current.status === 'absent') {
    try { writeContained(root, [TRAINER_FILE], next.bytes, { mode: 'create' }); } catch (error) {
      if (error?.code === 'EXISTS') throw coded('TRAINER_CHANGED', 'a record appeared while the row was being added', error);
      throw error;
    }
  } else {
    let now;
    try { now = openContained(root, [TRAINER_FILE], { maxBytes: limits.readBytes }); } catch (error) {
      throw coded('TRAINER_CHANGED', 'the record changed while the row was being added', error);
    }
    if (!now.equals(current.bytes)) throw coded('TRAINER_CHANGED', 'the record changed while the row was being added');
    writeContained(root, [TRAINER_FILE], next.bytes, { mode: 'replace' });
  }
  return { rows: next.rows, dropped: next.dropped, cut: next.cut, bytes: next.bytes.length };
}

// ---- a row -------------------------------------------------------------------------------------------------------

/**
 * The row of one graded answer. `entry` is the lab's kept spot ({ spec, context, spotKeys }); `question` the lab's
 * own record of the question it issued ({ street, side, hand, depth }); `grade` the solution's grade (with its
 * unrounded `exact.gapShare`); `status` the solve's status at that grade; `chartOf(spotKey)` the chart now in use.
 */
export function trainerRow({ at, entry, question, grade, status, chartOf }) {
  const { context, spec } = entry;
  const comparable = grade.comparable === true;
  const edited = Array.isArray(context.edited) && context.edited.length === 2 ? context.edited.map((value) => value === true) : [false, false];
  return {
    at,
    spot: { street: spec.street, potType: context.potType, seated: context.seated, opener: context.opener, positions: [...context.positions],
      lines: context.lines.map(({ street, line }) => ({ street, line })), tree: context.tree, edited },
    versions: {
      charts: entry.spotKeys.map((spotKey) => {
        const source = chartOf(spotKey)?.source ?? {};
        return { spotKey, id: source.id ?? null, version: source.version ?? null, contentSha256: source.contentSha256 ?? null };
      }),
      method: { id: COACH_RANGE_METHOD.id, version: COACH_RANGE_METHOD.version },
      tree: structuredClone(spec.tree),
      rules: LAB_TRAINER_RULES,
    },
    solve: { exploitabilityShare: status.exploitabilityShare, iteration: status.iteration },
    question: { street: question.street, side: question.side, position: context.positions[question.side], inPosition: question.side === 1,
      hand: [...question.hand], cls: classOfCards(question.hand), depth: question.depth },
    answer: { action: grade.action, kind: grade.node?.actions?.[grade.action]?.kind ?? null, frequency: comparable ? grade.frequency ?? null : null },
    grade: { comparable, reason: comparable ? null : grade.reason, outside: grade.outside === true, alternatives: comparable ? grade.alternatives : null,
      gapShare: comparable ? grade.exact?.gapShare ?? null : null },
  };
}

const sizes = (value, least) => Array.isArray(value) && value.length >= least && value.every((size) => typeof size === 'number' && Number.isFinite(size) && size > 0);
// A normalized tree configuration as v1 writes it (normalizeTreeConfig's shape): the five keys and their types.
function treeOk(tree) {
  return keysAre(tree, ['bet', 'raise', 'maxRaises', 'allInThreshold', 'allInMaxSpr']) && sizes(tree.bet, 1) && sizes(tree.raise, 0)
    && int(tree.maxRaises, 0) && share(tree.allInThreshold, 1) && share(tree.allInMaxSpr, 100);
}
// The most actions a node of this tree offers: check, its bet sizes and all-in; or fold, call, its raise sizes and
// all-in. (An answer's `action` is its index in the node's menu; `alternatives` counts the supported actions of it.)
export const menuLimit = (tree) => Math.max(tree.bet.length + 2, tree.raise.length + 3);

// 1. The v1 wire format, which no change of rules ever changes: the exact keys, the types, the ranges.
function formatOk(row) {
  if (!keysAre(row, ['at', 'spot', 'versions', 'solve', 'question', 'answer', 'grade']) || !isoOk(row.at)) return false;
  const { spot, versions, solve, question, answer, grade } = row;
  if (!keysAre(spot, ['street', 'potType', 'seated', 'opener', 'positions', 'lines', 'tree', 'edited'])) return false;
  if (!text(spot.street) || !text(spot.potType) || !int(spot.seated, 0) || !text(spot.opener) || !text(spot.tree)) return false;
  if (!Array.isArray(spot.positions) || spot.positions.length !== 2 || !spot.positions.every(text)) return false;
  // A turn solve has the flop's line before it, a river solve the flop's and the turn's (what a line is called is the
  // rules' word; which streets came before is the format).
  if (spot.street !== 'turn' && spot.street !== 'river') return false;
  const before = spot.street === 'river' ? ['flop', 'turn'] : ['flop'];
  if (!Array.isArray(spot.lines) || spot.lines.length !== before.length
    || !spot.lines.every((line, at) => keysAre(line, ['street', 'line']) && line.street === before[at] && text(line.line))) return false;
  if (!Array.isArray(spot.edited) || spot.edited.length !== 2 || !spot.edited.every((value) => typeof value === 'boolean')) return false;
  if (!keysAre(versions, ['charts', 'method', 'tree', 'rules']) || !text(versions.rules) || !treeOk(versions.tree)) return false;
  if (!Array.isArray(versions.charts) || !versions.charts.every((chart) => keysAre(chart, ['spotKey', 'id', 'version', 'contentSha256'])
    && text(chart.spotKey) && text(chart.id) && text(chart.version) && text(chart.contentSha256))) return false;
  if (!keysAre(versions.method, ['id', 'version']) || !text(versions.method.id) || !int(versions.method.version, 0)) return false;
  if (!keysAre(solve, ['exploitabilityShare', 'iteration']) || !share(solve.exploitabilityShare, 100) || !int(solve.iteration, 1)) return false;
  if (!keysAre(question, ['street', 'side', 'position', 'inPosition', 'hand', 'cls', 'depth'])) return false;
  if (!text(question.street) || (question.side !== 0 && question.side !== 1) || !text(question.position) || typeof question.inPosition !== 'boolean'
    || !text(question.cls) || !int(question.depth, 0)) return false;
  if (!Array.isArray(question.hand) || question.hand.length !== 2 || !question.hand.every(card) || cardInt(question.hand[0]) === cardInt(question.hand[1])) return false;
  if (!keysAre(answer, ['action', 'kind', 'frequency']) || !int(answer.action, 0) || !text(answer.kind)) return false;
  if (answer.frequency !== null && !share(answer.frequency, 1)) return false;
  if (!keysAre(grade, ['comparable', 'reason', 'outside', 'alternatives', 'gapShare'])) return false;
  if (typeof grade.comparable !== 'boolean' || typeof grade.outside !== 'boolean') return false;
  if (grade.reason !== null && !text(grade.reason)) return false;
  if (grade.alternatives !== null && !int(grade.alternatives, 0)) return false;
  if (grade.gapShare !== null && !share(grade.gapShare, 100)) return false;
  return true;
}

// 3–4. What the row says under the rules of this build: a spot a preset makes, the sides in the order the tree puts
// them, a question and a grade the trainer can give, and the chart keys the preset reads, in order.
function meaningOk(row) {
  const { spot, versions, question, answer, grade } = row;
  if (!PRESET_SEATED.includes(spot.seated) || !POT_TYPES.includes(spot.potType) || !STREET_KINDS.includes(spot.street) || !TREE_NAMES.includes(spot.tree)) return false;
  if (spot.lines.some((line) => !Object.hasOwn(STREET_LINES, line.line))) return false;
  const [first, second] = spot.positions;
  if (first === second || (spot.opener !== first && spot.opener !== second)) return false;
  const defender = spot.opener === first ? second : first;
  const keys = situationKeys({ seated: spot.seated, potType: spot.potType, opener: spot.opener, defender });
  const order = postflopOrder(spot.seated);
  if (!keys || !order || order.indexOf(spot.opener) < 0 || order.indexOf(defender) < 0) return false;
  const sides = order.indexOf(spot.opener) < order.indexOf(defender) ? [spot.opener, defender] : [defender, spot.opener];
  if (first !== sides[0] || second !== sides[1]) return false;
  if (question.position !== spot.positions[question.side] || question.inPosition !== (question.side === 1)) return false;
  if (spot.street === 'river' ? question.street !== 'river' : !STREET_KINDS.includes(question.street)) return false;
  if (question.cls !== classOfCards(question.hand)) return false;
  const menu = menuLimit(versions.tree);
  if (!ACTION_KINDS.has(answer.kind) || answer.action >= menu) return false;
  // A trainer's question is drawn from the solved ranges: its hand is never outside them.
  if (grade.outside !== false) return false;
  if (grade.comparable) {
    if (grade.reason !== null || answer.frequency === null || !int(grade.alternatives, 1, menu) || grade.gapShare === null) return false;
    if (grade.alternatives === 1 && grade.gapShare !== 0) return false;
  } else if (!REASONS.has(grade.reason) || answer.frequency !== null || grade.alternatives !== null || grade.gapShare !== null) return false;
  return versions.charts.length === keys.length && versions.charts.every((chart, at) => chart.spotKey === keys[at]);
}

/**
 * How one row is counted: `skip` (not a row of this format, or not one these rules could have written), or its one
 * reason to be left out, in this order — `otherVersion` (other rules, other charts, another method or tree), `edited`,
 * `incomparable`, `unconverged` — or `comparable`.
 */
export function classifyRow(row, { chart, rules = LAB_TRAINER_RULES, method = COACH_RANGE_METHOD } = {}) {
  try {
    if (!formatOk(row)) return 'skip';
    // Other rules: not measured against this build's vocabulary at all (a line name may have been retired).
    if (row.versions.rules !== rules) return 'otherVersion';
    if (!meaningOk(row)) return 'skip';
    const charts = row.versions.charts.every((kept) => {
      const source = chart(kept.spotKey)?.source;
      return Boolean(source) && source.id === kept.id && source.version === kept.version && source.contentSha256 === kept.contentSha256;
    });
    if (!charts || row.versions.method.id !== method.id || row.versions.method.version !== method.version
      || !isDeepStrictEqual(row.versions.tree, normalizeTreeConfig(TREE_PRESETS[row.spot.tree]))) return 'otherVersion';
    if (row.spot.edited.some(Boolean)) return 'edited';
    if (!row.grade.comparable || row.grade.outside || row.grade.alternatives < 2) return 'incomparable';
    if (row.solve.exploitabilityShare > CONVERGED_SHARE) return 'unconverged';
    return 'comparable';
  } catch { return 'skip'; }
}

// ---- the trends ----------------------------------------------------------------------------------------------------

const localDate = (ms) => {
  const day = new Date(ms);
  return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
};
// The start of the local day `back` days before the day of `ms` (calendar days: a day with a clock change is still one
// day). The date is chosen first and its start resolved after, so a day whose midnight is skipped starts when it does.
const midnight = (ms, back = 0) => { const day = new Date(ms); return new Date(day.getFullYear(), day.getMonth(), day.getDate() - back).getTime(); };

function tally() { return { answers: 0, comparable: 0, gaps: 0, close: 0 }; }
function cell(t) {
  return { answers: t.answers, comparable: t.comparable, closeShare: t.comparable ? t.close / t.comparable : null, meanGapShare: t.comparable ? t.gaps / t.comparable : null };
}

/**
 * The trends of the record (pure). `read` is readTrainerLog's answer; `period` one of TRAINER_PERIODS; `now` the
 * service's clock; `current.chart(spotKey)` the chart in use now. Days are the service's local days: `7d` is today
 * and the six days before it, `30d` thirty days, `all` everything kept (its day table is thirty days too).
 */
export function summarizeTrainer(read, { now, period, current }) {
  if (!TRAINER_PERIODS.includes(period)) throw coded('LAB_SPEC_INVALID', 'period');
  if (read.status !== 'ok' && read.status !== 'absent') return { available: false, reason: read.status };
  const rows = read.status === 'ok' ? read.doc.rows : [];
  const days = DAY_TABLE[period];
  // `all` is everything kept, whatever its time says (a clock set back leaves rows "tomorrow"); the other periods are
  // their days, today included. The day table is its own days in every period.
  const end = period === 'all' ? Infinity : midnight(now, -1);
  const from = period === 'all' ? -Infinity : midnight(now, days - 1);
  const tableFrom = midnight(now, days - 1);
  const tableEnd = midnight(now, -1);
  const totals = { answers: 0, comparable: 0, excluded: { otherVersion: 0, edited: 0, incomparable: 0, unconverged: 0 } };
  const overall = tally();
  const bands = { close: 0, clear: 0, wide: 0 };
  const byDay = new Map();
  for (let back = days - 1; back >= 0; back -= 1) byDay.set(localDate(midnight(now, back)), tally());
  const byKind = new Map(STREET_KINDS.flatMap((street) => POT_TYPES.flatMap((pot) => SEATS.map((seat) => [`${street}|${pot}|${seat}`, tally()]))));
  const byTree = new Map(TREE_NAMES.map((name) => [name, tally()]));
  const rules = current?.rules ?? LAB_TRAINER_RULES;
  let skippedRows = 0;
  let oldest = null;
  for (const row of rows) {
    const kind = classifyRow(row, current);
    if (kind === 'skip') { skippedRows += 1; continue; }
    const ms = Date.parse(row.at);
    if (oldest === null || ms < oldest) oldest = ms;
    if (!(ms >= from && ms < end)) continue;
    totals.answers += 1;
    if (kind !== 'comparable') totals.excluded[kind] += 1; else totals.comparable += 1;
    // Where it falls: the day (any rules), and — for a row of this build's rules only, whose words they are and which
    // were checked against them — its kind of spot and its bet sizes.
    const counted = [];
    if (ms >= tableFrom && ms < tableEnd) counted.push(byDay.get(localDate(ms)));
    if (row.versions.rules === rules) {
      counted.push(byKind.get(`${row.question.street}|${row.spot.potType}|${row.question.inPosition ? 'ip' : 'oop'}`), byTree.get(row.spot.tree));
    }
    for (const t of [overall, ...counted]) {
      t.answers += 1;
      if (kind !== 'comparable') continue;
      t.comparable += 1;
      t.gaps += row.grade.gapShare;
      if (row.grade.gapShare <= DISPLAY_BANDS.close) t.close += 1;
    }
    if (kind === 'comparable') bands[row.grade.gapShare <= DISPLAY_BANDS.close ? 'close' : row.grade.gapShare <= DISPLAY_BANDS.clear ? 'clear' : 'wide'] += 1;
  }
  const metrics = { answers: overall.comparable, meanGapShare: cell(overall).meanGapShare, closeShare: cell(overall).closeShare, bands };
  return {
    available: true, period, totals, metrics,
    byDay: [...byDay].map(([date, t]) => ({ date, ...cell(t) })),
    byKind: [...byKind].map(([key, t]) => { const [street, potType, seat] = key.split('|'); return { street, potType, seat, ...cell(t) }; }),
    byTree: [...byTree].map(([tree, t]) => ({ tree, ...cell(t) })),
    retention: { kept: rows.length, dropped: read.status === 'ok' ? read.doc.dropped : 0, lastDroppedAt: read.status === 'ok' ? read.doc.lastDroppedAt : null,
      oldestKeptAt: oldest === null ? null : new Date(oldest).toISOString(), skippedRows },
  };
}
