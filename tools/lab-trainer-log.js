// The solver lab's trainer record: one row per answer to a trainer question, kept in `<store>/.training/lab-trainer.json`.
// The answers to the questions of a flop spot or of a tournament spot are kept apart, in `lab-trainer-flop-icm.json`
// (#445 PR-D): the same envelope of another kind, written and kept by the same code, never read by the trends of the
// first (a build that knows only the first never sees them, and its trends and what it keeps are the same). Their own
// trends are summed by the same code as the first's, the flop (chips) and the tournament answers each by themselves (#543).
//
// Only the lab reads, sums up and writes this file (tools/lab-service.js is the one module that imports this one). It is
// a tally of its own: no score, goal, spaced review, learning-effect evaluation or play report reads it, and it is not
// a learning ledger. A row is an allow-listed projection — the spot's kind, the versions it was solved under, the
// question's own hand and the grade of the answer — never a strategy, a range or the value of another hand.
//
// What the trends compare is an answer with the model of a simplified game (estimated ranges, fixed bet sizes): an
// approximate equilibrium, not a proof of skill, winnings or a GTO answer.
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { lstatExact } from '../shared/exact-stat.js';
import { openContained, readContained, writeContained } from './training-store.js';
import { cardInt, classOfCards } from '../shared/poker-eval.js';
import { FLOP_TREE_PRESETS, PRESET_SEATED, STREET_LINES, TREE_PRESETS, postflopOrder, treePreset } from '../training/solver/presets.js';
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
/** The record kept apart: the answers to the questions of a flop spot or of a tournament spot (apartRow). */
export const APART_FILE = 'lab-trainer-flop-icm.json';
export const APART_KIND = 'lab-trainer-flop-icm';
// What a record is: its file, its kind (in the envelope), and the name a damaged one is kept aside under
// (`<stem>.corrupt-<time>.json`). Everything else of a record — how it is read, written, cut and looked at again — is
// the same code for both.
const DOCUMENTS = new Map([KIND, APART_KIND].map((kind, at) => {
  const file = at === 0 ? TRAINER_FILE : APART_FILE;
  return [kind, Object.freeze({ file, kind, stem: file.slice(0, -'.json'.length) })];
}));
function documentOf(kind) {
  const found = typeof kind === 'string' ? DOCUMENTS.get(kind) : undefined;
  if (!found) throw coded('TRAINER_BAD_KIND', 'no record of that kind');
  return found;
}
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

function documentOk(doc, record) {
  return keysAre(doc, ['schemaVersion', 'kind', 'createdAt', 'dropped', 'lastDroppedAt', 'rows']) && doc.schemaVersion === TRAINER_SCHEMA_VERSION
    && doc.kind === record.kind && isoOk(doc.createdAt) && int(doc.dropped, 0) && (doc.lastDroppedAt === null || isoOk(doc.lastDroppedAt)) && Array.isArray(doc.rows);
}

// The file's bytes and what they are (the bytes go with every outcome that has them: a corrupt file is kept as it was
// read, and a write first makes sure the file is still those bytes).
function readRaw(root, limits, record) {
  let bytes;
  try { bytes = openContained(root, [record.file], { maxBytes: limits.readBytes }); } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'absent' };
    return { status: 'unavailable', code: typeof error?.code === 'string' ? error.code : 'READ_FAILED' };
  }
  let doc;
  // Strict UTF-8: a damaged byte is not read as U+FFFD (which a rewrite would then make permanent). A leading UTF-8
  // signature (an editor's BOM) is not part of the text: the version behind it is read as it is (the bytes, BOM and
  // all, are what a write compares with and what a corrupt file is kept as).
  try { doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return { status: 'corrupt', code: 'BAD_JSON', bytes }; }
  // The version before anything else: a later format is left to the build that knows it.
  if (plain(doc) && typeof doc.schemaVersion === 'number' && doc.schemaVersion > TRAINER_SCHEMA_VERSION) return { status: 'newer', bytes };
  if (!documentOk(doc, record)) return { status: 'corrupt', code: 'BAD_SHAPE', bytes };
  return { status: 'ok', doc, bytes };
}

/**
 * The file as it is, one of five ways: `absent`; `ok` (with `doc`); `newer` (a later format, never read as this one);
 * `corrupt` (read within the bound, but not UTF-8 JSON or not this shape); `unavailable` (too large, an unsafe path,
 * an input error). Reading changes nothing. No copy is kept between calls: every caller sees the bytes on disk.
 * `kind` names the record (APART_KIND: the one kept apart).
 */
export function readTrainerLog(root, { limits = TRAINER_LIMITS, kind = KIND } = {}) {
  const { bytes: _bytes, ...read } = readRaw(root, limits, documentOf(kind));
  return read;
}

const fresh = (at, record) => ({ schemaVersion: TRAINER_SCHEMA_VERSION, kind: record.kind, createdAt: at, dropped: 0, lastDroppedAt: null, rows: [] });

// A kept row as it is written again. One that JSON cannot write back as it was read — a number it cannot hold (1e400
// reads as Infinity and would be written as null), a nesting too deep to write — is written as a marker no format
// accepts: a rewrite never turns a row that was not counted into one that is, and one such row never stops the others
// from being written. (It stays one of the rows that cannot be read.)
const UNREADABLE_ROW = '{"unreadable":true}';
const UNWRITABLE = new Error('a number JSON cannot hold');
function keptText(row) {
  try {
    return JSON.stringify(row, (_key, value) => {
      if (typeof value === 'number' && !Number.isFinite(value)) throw UNWRITABLE;
      return value;
    });
  } catch { return UNREADABLE_ROW; }
}

// The document with the oldest rows cut off, all at once, until it is within both bounds; the row just added always
// stays. Rows keep the order they arrived in, whatever their times say (a clock set back does not move them).
function bounded(doc, added, limits, record) {
  const texts = [...doc.rows.map(keptText), JSON.stringify(added)];
  const rows = [...doc.rows, added];
  const n = texts.length;
  const suffix = new Array(n + 1).fill(0);
  for (let i = n - 1; i >= 0; i -= 1) suffix[i] = suffix[i + 1] + Buffer.byteLength(texts[i]);
  // The time of the last row with one among the first `start` rows (one pass: each cut tried is looked up, not searched).
  const lastAt = new Array(n + 1);
  lastAt[0] = doc.lastDroppedAt;
  for (let i = 0; i < n; i += 1) lastAt[i + 1] = isoOk(rows[i]?.at) ? rows[i].at : lastAt[i];
  const lastDropped = (start) => lastAt[start];
  const head = (start) => `{"schemaVersion":${TRAINER_SCHEMA_VERSION},"kind":${JSON.stringify(record.kind)},"createdAt":${JSON.stringify(doc.createdAt)},`
    + `"dropped":${doc.dropped + start},"lastDroppedAt":${JSON.stringify(start ? lastDropped(start) : doc.lastDroppedAt)},"rows":[`;
  const size = (start) => Buffer.byteLength(head(start)) + suffix[start] + Math.max(0, n - start - 1) + 2;
  let start = Math.max(0, n - limits.rows);
  while (start < n - 1 && size(start) > limits.bytes) start += 1;
  // A count this format cannot hold is not written (the file would not read back): the file stays as it is.
  if (!Number.isSafeInteger(doc.dropped + start)) throw coded('TRAINER_FULL', 'the count of dropped rows cannot be written');
  return { bytes: Buffer.from(`${head(start)}${texts.slice(start).join(',')}]}`), rows: n - start, dropped: doc.dropped + start, cut: start };
}

// The record's name as it is now, not followed if it is a link: null when nothing is there.
function nameNow(root, record) {
  try { return lstatExact(path.join(root, record.file)); } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}
// The same file, unwritten: a file renamed into place or written in place changes one of these.
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
const changed = (message, cause) => coded('TRAINER_CHANGED', message, cause);

// The last look, right before the rename: the record is still what the row was added to. A missing file is still
// missing; an existing one is still the very bytes read, and the file they were read from is the one its name stood
// for before the read and after it, unwritten, with that one name (a file renamed into place or written in place once
// the read had the old one open, a directory swapped under the read, a second name made meanwhile: all seen). The
// name is looked at the second time while the file read is still open, so that its identity cannot have passed to
// another file meanwhile.
function lastLook(root, current, limits, record) {
  let before;
  try { before = nameNow(root, record); } catch (error) { throw changed('the record could not be looked at again', error); }
  if (current.status === 'absent') {
    if (before) throw changed('a record appeared while the row was being added');
    return;
  }
  let now;
  let after;
  let afterError = null;
  const lookAgain = () => { try { after = nameNow(root, record); } catch (error) { afterError = error; } };
  try { now = readContained(root, [record.file], { maxBytes: limits.readBytes, whileOpen: lookAgain }); } catch (error) {
    throw changed('the record changed while the row was being added', error);
  }
  if (afterError) throw changed('the record could not be looked at again', afterError);
  // (All of the file is read: a read that ends before its size — the file cut short for a moment — compares nothing.)
  if (!before || !after || !sameFile(before, now.stat) || !sameFile(after, now.stat) || after.nlink !== 1 || now.bytes.length !== now.stat.size
    || !now.bytes.equals(current.bytes)) {
    throw changed('the record changed while the row was being added');
  }
}

// The wall time of each step of a write, added to `steps[step]` in ms (an object of the write's own): `start(step)`
// ends the step in progress and starts another, `stop()` ends it. A step that throws keeps the time it ran
// (appendTrainerRow stops the clock however the write ends). A clock that cannot be read never throws into the write:
// it stops for good, and the write reports no step at all (`failed`).
function stopwatch(steps) {
  let step = null;
  let since = 0;
  let failed = false;
  const now = () => {
    if (failed) return null;
    try {
      const ms = performance.now();
      if (Number.isFinite(ms)) return ms;
    } catch { /* below */ }
    failed = true;
    return null;
  };
  const stop = () => {
    if (step !== null) {
      const ms = now();
      if (ms !== null) steps[step] = (steps[step] ?? 0) + ms - since;
    }
    step = null;
  };
  return {
    start(name) { stop(); const ms = now(); if (ms !== null) { step = name; since = ms; } },
    stop,
    failed: () => failed,
  };
}
// The step times, handed to the caller's `timing` once the write is over: nothing of it is read or written before,
// and a `timing` that cannot be read or written, or that is the row or the options themselves, gets nothing.
function report(options, row, steps) {
  let out;
  try { out = options.timing; } catch { return; }
  if (out === null || typeof out !== 'object' || out === row || out === options) return;
  for (const [step, ms] of Object.entries(steps)) {
    try { out[step] = (out[step] ?? 0) + ms; } catch { /* a diagnostic never changes the record */ }
  }
}

/**
 * Adds one row, in one atomic publication (called inside the drill lock, which every write of the lab's takes). A
 * corrupt file is first kept, as the very bytes that were found corrupt, under another name (never over an existing
 * file) and a new one is started — if it cannot be kept, nothing is written. A newer or unreadable file is never
 * written over. The new document is staged under a fresh name and synced, then put in place by a rename — a first
 * record too: nothing but the record's own name is ever left linked to it, and nothing is removed but this row's own
 * staged file. Right before the rename the record is looked at again (`lastLook`): if it is no longer what this row was
 * added to (another process put a file there — a restore, a newer build), nothing is written. What a process outside
 * the drill lock does between that look and the rename itself is beyond any check, and so is what it does to the
 * record afterwards: a restore is done with the study service stopped. (Nor is a process that races this one inside
 * the store directory — replacing its staged file, swapping directories — a case the record defends against: one that
 * can do that can write the record itself. The checks fail closed where they see such a thing.) Throws with a code
 * when the row is not recorded; returns what the file now holds (the row is in it). `afterRead` and `beforePublish`
 * are test seams: called once the file has been read, and once the new bytes are staged. `timing`, when given, is an
 * object the wall time of each step is added to, in ms, once the write is over (a platform diagnostic, #378; nothing the
 * record does depends on it, and it is never read before): `read` (the file read and checked), `keep` (a corrupt file kept aside), `build` (cut and serialized), `stage`
 * (the staged file made, written, synced and read back), `look` (the last look), `publish` (the staged file looked
 * at once more, renamed into place and closed) and, when the last look refuses the write, `cleanup` (the staged file
 * removed). A write that fails has the steps it began, the failing one included; a staging or a publication that
 * fails removes the staged file within its own step. The test seams run between steps and are not timed. `kind` names
 * the record (APART_KIND: the one kept apart; a damaged one is kept aside under its own name).
 */
export function appendTrainerRow(root, row, options = {}) {
  const { at, limits = TRAINER_LIMITS, afterRead, beforePublish, kind = KIND } = options;
  const record = documentOf(kind);
  const steps = {};
  const clock = stopwatch(steps);
  try { return appendRow(root, row, { at, limits, afterRead, beforePublish }, clock, record); } finally {
    clock.stop();
    if (!clock.failed()) report(options, row, steps);
  }
}
function appendRow(root, row, { at, limits, afterRead, beforePublish }, clock, record) {
  if (!isoOk(at)) throw coded('TRAINER_BAD_TIME', 'the record time must be a canonical ISO string');
  clock.start('read');
  const current = readRaw(root, limits, record);
  clock.stop();
  afterRead?.();
  let doc;
  if (current.status === 'ok') doc = current.doc;
  else if (current.status === 'absent') doc = fresh(at, record);
  else if (current.status === 'corrupt') {
    const preservedAs = `${record.stem}.corrupt-${at.replace(/[:.]/g, '-')}.json`;
    clock.start('keep');
    try { writeContained(root, [preservedAs], current.bytes, { mode: 'create' }); } catch (error) {
      throw coded('TRAINER_PRESERVE_FAILED', 'the record is damaged and could not be kept aside', error);
    }
    doc = fresh(at, record);
  } else throw coded(current.status === 'newer' ? 'TRAINER_NEWER' : 'TRAINER_UNAVAILABLE', `the record is ${current.status}`);
  // A document of its own: what was read is not what is written, and nothing is kept once this returns.
  clock.start('build');
  const next = bounded(doc, row, limits, record);
  clock.start('stage');
  writeContained(root, [record.file], next.bytes, { mode: 'replace', beforeRename: () => {
    clock.stop();
    try {
      beforePublish?.();
      clock.start('look');
      lastLook(root, current, limits, record);
    } catch (error) {
      // Refused: what follows, until the refusal comes back, is the staged file's removal.
      clock.start('cleanup');
      throw error;
    }
    clock.start('publish');
  } });
  clock.stop();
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

/**
 * The row of one graded answer kept apart (APART_KIND): trainerRow's, the spot saying besides what it was solved as —
 * `utility` ('chip' or 'icm'), `depth` (the big blinds the hand started with) and `ante` ('bb' or null). Its `street` is
 * the street the spot starts on, the question's its own.
 */
export function apartRow(fields) {
  const row = trainerRow(fields);
  const { spec, context } = fields.entry;
  row.spot = { ...row.spot, utility: spec.utility === undefined ? 'chip' : 'icm', depth: context.depth ?? 100, ante: context.ante ?? null };
  return row;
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

const STARTS = Object.freeze(['flop', 'turn', 'river']);
const anyShare = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
/**
 * Whether a row of the record kept apart is one of its format (apartRow): the keys and types of a row of the first, a
 * spot that says its utility, depth and ante, and streets from the flop on. A share has no upper bound here: what a
 * tournament spot's pot is worth to a short stack can be a small part of the gap (a share of hundreds is a true one).
 */
export function apartRowOk(row) {
  try {
    if (!keysAre(row, ['at', 'spot', 'versions', 'solve', 'question', 'answer', 'grade']) || !isoOk(row.at)) return false;
    const { spot, versions, solve, question, answer, grade } = row;
    if (!keysAre(spot, ['street', 'potType', 'seated', 'opener', 'positions', 'lines', 'tree', 'edited', 'utility', 'depth', 'ante'])) return false;
    if (!STARTS.includes(spot.street) || !text(spot.potType) || !int(spot.seated, 0) || !text(spot.opener) || !text(spot.tree)) return false;
    if (spot.utility !== 'chip' && spot.utility !== 'icm') return false;
    if (typeof spot.depth !== 'number' || !Number.isFinite(spot.depth) || spot.depth <= 0 || (spot.ante !== null && spot.ante !== 'bb')) return false;
    if (!Array.isArray(spot.positions) || spot.positions.length !== 2 || !spot.positions.every(text)) return false;
    const before = STARTS.slice(0, STARTS.indexOf(spot.street));
    if (!Array.isArray(spot.lines) || spot.lines.length !== before.length
      || !spot.lines.every((line, at) => keysAre(line, ['street', 'line']) && line.street === before[at] && text(line.line))) return false;
    if (!Array.isArray(spot.edited) || spot.edited.length !== 2 || !spot.edited.every((value) => typeof value === 'boolean')) return false;
    if (!keysAre(versions, ['charts', 'method', 'tree', 'rules']) || !text(versions.rules) || !treeOk(versions.tree)) return false;
    if (!Array.isArray(versions.charts) || !versions.charts.every((chart) => keysAre(chart, ['spotKey', 'id', 'version', 'contentSha256'])
      && text(chart.spotKey) && text(chart.id) && text(chart.version) && text(chart.contentSha256))) return false;
    if (!keysAre(versions.method, ['id', 'version']) || !text(versions.method.id) || !int(versions.method.version, 0)) return false;
    if (!keysAre(solve, ['exploitabilityShare', 'iteration']) || !anyShare(solve.exploitabilityShare) || !int(solve.iteration, 1)) return false;
    if (!keysAre(question, ['street', 'side', 'position', 'inPosition', 'hand', 'cls', 'depth'])) return false;
    if (!STARTS.slice(STARTS.indexOf(spot.street)).includes(question.street) || (question.side !== 0 && question.side !== 1) || !text(question.position)
      || typeof question.inPosition !== 'boolean' || question.cls !== classOfCards(question.hand) || !int(question.depth, 0)) return false;
    if (!Array.isArray(question.hand) || question.hand.length !== 2 || !question.hand.every(card) || cardInt(question.hand[0]) === cardInt(question.hand[1])) return false;
    if (!keysAre(answer, ['action', 'kind', 'frequency']) || !int(answer.action, 0) || !ACTION_KINDS.has(answer.kind)) return false;
    if (answer.frequency !== null && !share(answer.frequency, 1)) return false;
    if (!keysAre(grade, ['comparable', 'reason', 'outside', 'alternatives', 'gapShare'])) return false;
    if (typeof grade.comparable !== 'boolean' || typeof grade.outside !== 'boolean') return false;
    if (grade.reason !== null && !text(grade.reason)) return false;
    if (grade.alternatives !== null && !int(grade.alternatives, 0)) return false;
    return grade.gapShare === null || anyShare(grade.gapShare);
  } catch { return false; }
}
/** How many rows of the record kept apart are of its format (`read` is readTrainerLog's answer of APART_KIND). */
export function countApart(read) {
  if (read?.status !== 'ok') return 0;
  return read.doc.rows.filter((row) => apartRowOk(row)).length;
}

// 3–4. What the row says under the rules of this build: a spot a preset makes, the sides in the order the tree puts
// them, a question and a grade the trainer can give, and the chart keys the preset reads, in order.
function meaningOk(row, { streets, treesOf }) {
  const { spot, versions, question, answer, grade } = row;
  if (!PRESET_SEATED.includes(spot.seated) || !POT_TYPES.includes(spot.potType) || !streets.includes(spot.street) || !treesOf(spot.street).includes(spot.tree)) return false;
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
  if (!STARTS.slice(STARTS.indexOf(spot.street)).includes(question.street)) return false;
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

// What the rows of each record may be, and what the tree a row names is now. The record kept apart has the flop too, with a
// tree of its own (`minimal`) or sizes given by hand (`custom`): those are what the row says they are, under today's defaults.
const COMPARED = Object.freeze({
  format: formatOk, streets: STREET_KINDS, treesOf: () => TREE_NAMES, trees: TREE_NAMES,
  treeNow: ({ spot }) => normalizeTreeConfig(TREE_PRESETS[spot.tree]),
});
const APART = Object.freeze({
  format: apartRowOk, streets: STARTS, treesOf: (street) => (street === 'flop' ? [...Object.keys(FLOP_TREE_PRESETS), 'custom'] : TREE_NAMES),
  trees: Object.freeze([...Object.keys(FLOP_TREE_PRESETS), 'custom']),
  treeNow: ({ spot, versions: { tree } }) => {
    if (spot.tree !== 'custom') return normalizeTreeConfig(treePreset(spot.tree, spot.street));
    // Sizes of a row that no tree of today can be made of are another tree, not a chart that cannot be read.
    try { return normalizeTreeConfig({ bet: tree.bet, raise: tree.raise, maxRaises: tree.maxRaises }); } catch { return null; }
  },
});

/**
 * How one row is counted: `skip` (not a row of this format, or not one these rules could have written), or its one
 * reason to be left out, in this order — `otherVersion` (other rules, other charts, another method or tree), `edited`,
 * `incomparable`, `unconverged` — or `comparable`. `record`: which of the two records the row is of.
 */
export function classifyRow(row, { chart, rules = LAB_TRAINER_RULES, method = COACH_RANGE_METHOD } = {}, record = COMPARED) {
  try {
    if (!record.format(row)) return 'skip';
    // Other rules: not measured against this build's vocabulary at all (a line name may have been retired).
    if (row.versions.rules !== rules) return 'otherVersion';
    if (!meaningOk(row, record)) return 'skip';
  } catch { return 'skip'; }
  // The charts in use now. A chart that cannot be read is not the row's fault: that error is thrown (no row is counted
  // as unreadable for it); a chart key this build does not have is another version.
  {
    const charts = row.versions.charts.every((kept) => {
      const source = chart(kept.spotKey)?.source;
      return Boolean(source) && source.id === kept.id && source.version === kept.version && source.contentSha256 === kept.contentSha256;
    });
    if (!charts || row.versions.method.id !== method.id || row.versions.method.version !== method.version
      || !isDeepStrictEqual(row.versions.tree, record.treeNow(row))) return 'otherVersion';
    if (row.spot.edited.some(Boolean)) return 'edited';
    if (!row.grade.comparable || row.grade.outside || row.grade.alternatives < 2) return 'incomparable';
    if (row.solve.exploitabilityShare > CONVERGED_SHARE) return 'unconverged';
    return 'comparable';
  }
}

// ---- the trends ----------------------------------------------------------------------------------------------------

// (A year outside 0000–9999 is written as ISO 8601 writes it: signed, six digits.)
const yearText = (year) => (year >= 0 && year <= 9999 ? String(year).padStart(4, '0') : `${year < 0 ? '-' : '+'}${String(Math.abs(year)).padStart(6, '0')}`);
const dateText = (year, month, day) => `${yearText(year)}-${String(month + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
// The service's local date of an instant.
const localDate = (ms) => { const day = new Date(ms); return dateText(day.getFullYear(), day.getMonth(), day.getDate()); };
// The calendar date `back` days before the local date of `ms`, by calendar arithmetic alone: every date is one date
// whatever the clock did on it (a midnight skipped or repeated, a clock set back across midnight, a date skipped whole).
const dateBefore = (ms, back) => {
  const day = new Date(ms);
  // (setUTCFullYear, not Date.UTC: the years 0–99 are years of their own, not 1900–1999.)
  const date = new Date(0);
  date.setUTCFullYear(day.getFullYear(), day.getMonth(), day.getDate() - back);
  return dateText(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
};

function tally() { return { answers: 0, comparable: 0, gaps: 0, close: 0 }; }
function cell(t) {
  return { answers: t.answers, comparable: t.comparable, closeShare: t.comparable ? t.close / t.comparable : null, meanGapShare: t.comparable ? t.gaps / t.comparable : null };
}

/**
 * The trends of the record (pure). `read` is readTrainerLog's answer; `period` one of TRAINER_PERIODS; `now` the
 * service's clock; `current.chart(spotKey)` the chart in use now. Days are the service's local days: `7d` is today
 * and the six days before it, `30d` thirty days, `all` everything kept (its day table is thirty days too).
 */
export function summarizeTrainer(read, { now, period, current }, record = COMPARED) {
  if (!TRAINER_PERIODS.includes(period)) throw coded('LAB_SPEC_INVALID', 'period');
  if (read.status !== 'ok' && read.status !== 'absent') return { available: false, reason: read.status };
  const rows = read.status === 'ok' ? read.doc.rows : [];
  const days = DAY_TABLE[period];
  // A row belongs to the local date of its time. `all` is everything kept, whatever its time says (a clock set back
  // leaves rows "tomorrow"); the other periods are their dates, today included. The day table is its own dates in
  // every period.
  const dates = [];
  for (let back = days - 1; back >= 0; back -= 1) dates.push(dateBefore(now, back));
  const totals = { answers: 0, comparable: 0, excluded: { otherVersion: 0, edited: 0, incomparable: 0, unconverged: 0 } };
  const overall = tally();
  const bands = { close: 0, clear: 0, wide: 0 };
  const byDay = new Map(dates.map((date) => [date, tally()]));
  const byKind = new Map(record.streets.flatMap((street) => POT_TYPES.flatMap((pot) => SEATS.map((seat) => [`${street}|${pot}|${seat}`, tally()]))));
  const byTree = new Map(record.trees.map((name) => [name, tally()]));
  const rules = current?.rules ?? LAB_TRAINER_RULES;
  let skippedRows = 0;
  let oldest = null;
  // A chart that cannot be read is looked for once: the trends are then not available at all.
  const charts = new Map();
  const chart = (spotKey) => {
    if (!charts.has(spotKey)) charts.set(spotKey, current.chart(spotKey));
    return charts.get(spotKey);
  };
  const looking = { ...current, chart };
  for (const row of rows) {
    let kind;
    try { kind = classifyRow(row, looking, record); } catch { return { available: false, reason: 'charts' }; }
    if (kind === 'skip') { skippedRows += 1; continue; }
    const ms = Date.parse(row.at);
    if (oldest === null || ms < oldest) oldest = ms;
    const day = byDay.get(localDate(ms));
    if (period !== 'all' && !day) continue;
    totals.answers += 1;
    if (kind !== 'comparable') totals.excluded[kind] += 1; else totals.comparable += 1;
    // Where it falls: the day (any rules), and — for a row of this build's rules only, whose words they are and which
    // were checked against them — its kind of spot and its bet sizes.
    const counted = [];
    if (day) counted.push(day);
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
      oldestKeptAt: oldest === null ? null : new Date(oldest).toISOString(), oldestKeptDate: oldest === null ? null : localDate(oldest), skippedRows },
  };
}

/**
 * The trends of the record kept apart (pure): what summarizeTrainer says, of the flop answers in chips and of the answers of
 * tournament spots each by themselves, by the same rules. `read` is readTrainerLog's answer of APART_KIND, read once for all
 * of it. null when there is no answer to tell of; `{ unavailable }` when the file is there and cannot be read; else
 * { answers, flop, tournament, retention }, `retention` what the file as a whole cut off or holds unreadable.
 */
export function summarizeApart(read, options) {
  if (read.status === 'absent') return null;
  if (read.status !== 'ok') return { unavailable: read.status };
  const answers = countApart(read);
  if (answers === 0) return null;
  const rows = read.doc.rows.filter((row) => apartRowOk(row));
  const of = (utility) => summarizeTrainer({ status: 'ok', doc: { ...read.doc, dropped: 0, lastDroppedAt: null, rows: rows.filter((row) => row.spot.utility === utility) } }, options, APART);
  return { answers, flop: of('chip'), tournament: of('icm'),
    retention: { dropped: read.doc.dropped, lastDroppedAt: read.doc.lastDroppedAt, skippedRows: read.doc.rows.length - rows.length } };
}
