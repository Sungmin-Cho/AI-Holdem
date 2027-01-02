#!/usr/bin/env node
import { timingSafeEqual, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startDrill, nextQuestion, answerQuestion, readDrillSession, readSpotChart } from './drill-cli.js';
import { readStudySummary } from './study-summary.js';
import { playReportReader } from './play-report-store.js';
import { KNOWN_REFERENCE_SOURCES } from '../shared/reference.js';
import { HAND_CLASS_INDEX } from '../shared/poker-eval.js';
import { createLabService, isPreflopId, namesFlop, namesThreeway } from './lab-service.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_BODY = 64 * 1024;
const STATIC = new Map([
  ['/', ['server/drill-public/drill.html', 'text/html; charset=utf-8']],
  ['/drill.html', ['server/drill-public/drill.html', 'text/html; charset=utf-8']],
  ['/drill.js', ['server/drill-public/drill.js', 'text/javascript; charset=utf-8']],
  ['/drill.css', ['server/drill-public/drill.css', 'text/css; charset=utf-8']],
  ['/design-tokens.css', ['server/public/design-tokens.css', 'text/css; charset=utf-8']],
  ['/ui-base.css', ['server/public/ui-base.css', 'text/css; charset=utf-8']],
  ['/theme-boot.js', ['server/public/theme-boot.js', 'text/javascript; charset=utf-8']],
  // Shared page modules keep their on-disk relative imports: drill.js and
  // study-format.js import '../public/x.js', which the browser resolves to /public/x.js.
  ['/public/card-render.js', ['server/public/card-render.js', 'text/javascript; charset=utf-8']],
  ['/public/help-panel.js', ['server/public/help-panel.js', 'text/javascript; charset=utf-8']],
  ['/public/display-settings.js', ['server/public/display-settings.js', 'text/javascript; charset=utf-8']],
  ['/public/chip-format.js', ['server/public/chip-format.js', 'text/javascript; charset=utf-8']],
  ['/font-pretendard-400.woff2', ['server/public/font-pretendard-400.woff2', 'font/woff2']],
  ['/font-pretendard-600.woff2', ['server/public/font-pretendard-600.woff2', 'font/woff2']],
  ['/font-pretendard-700.woff2', ['server/public/font-pretendard-700.woff2', 'font/woff2']],
  ['/font-space-grotesk.woff2', ['server/public/font-space-grotesk.woff2', 'font/woff2']],
  ['/study-format.js', ['server/drill-public/study-format.js', 'text/javascript; charset=utf-8']],
  ['/shared/preflop-key.js', ['shared/preflop-key.js', 'text/javascript; charset=utf-8']],
  ['/shared/reference.js', ['shared/reference.js', 'text/javascript; charset=utf-8']],
  ['/pot-odds-drill.js', ['server/drill-public/pot-odds-drill.js', 'text/javascript; charset=utf-8']],
  ['/spot-chart.js', ['server/drill-public/spot-chart.js', 'text/javascript; charset=utf-8']],
]);
// Only the study listener exposes the replay library; these resources include
// the complete browser import closure, with paths preserved for ES modules.
const REPLAY_STATIC = new Map([
  ['/replay.html', ['server/drill-public/replay.html', 'text/html; charset=utf-8']],
  ['/replay.js', ['server/drill-public/replay.js', 'text/javascript; charset=utf-8']],
  ['/replay.css', ['server/drill-public/replay.css', 'text/css; charset=utf-8']],
  ['/replay-library-state.js', ['server/drill-public/replay-library-state.js', 'text/javascript; charset=utf-8']],
  ...['replay-player', 'replay-controller', 'replay-perspective', 'replay-model', 'replay-format', 'replay-facts', 'replayer', 'seat-format'].map(name => [`/public/${name}.js`, [`server/public/${name}.js`, 'text/javascript; charset=utf-8']]),
  ['/public/replay.css', ['server/public/replay.css', 'text/css; charset=utf-8']],
  ...['decision-facts', 'poker-eval'].map(name => [`/shared/${name}.js`, [`shared/${name}.js`, 'text/javascript; charset=utf-8']]),
]);
// The solver lab: its page and that page's whole import closure, so that it loads on a listener without the replay assets.
const LAB_STATIC = new Map([
  ['/lab.html', ['server/drill-public/lab.html', 'text/html; charset=utf-8']],
  ['/lab.js', ['server/drill-public/lab.js', 'text/javascript; charset=utf-8']],
  ['/lab-format.js', ['server/drill-public/lab-format.js', 'text/javascript; charset=utf-8']],
  ['/lab.css', ['server/drill-public/lab.css', 'text/css; charset=utf-8']],
  ['/replay-library-state.js', ['server/drill-public/replay-library-state.js', 'text/javascript; charset=utf-8']],
]);
// What the lab page needs to work: its own files and the shared modules and stylesheets it links or imports (fonts
// fall back and are not counted). A listener offers the lab only when it serves all of them, from files that exist.
const LAB_REQUIRED = Object.freeze([...LAB_STATIC.keys(), '/spot-chart.js', '/public/card-render.js', '/design-tokens.css', '/ui-base.css', '/theme-boot.js']);
// Files that are the lab's alone: not served when the lab is not offered.
const LAB_ONLY = Object.freeze(['/lab.html', '/lab.js', '/lab-format.js', '/lab.css']);
const CLIENT_ERRORS = new Map([
  ['REPLAY_BAD_REQUEST', 400], ['REPLAY_NOT_FOUND', 404], ['REPLAY_NOT_COMPLETED', 409],
  ['REPLAY_UNAVAILABLE', 422], ['REPLAY_UNSUPPORTED', 422], ['REPLAY_LIMIT_EXCEEDED', 413], ['REPLAY_BUSY', 429],
  ['PAYLOAD_TOO_LARGE', 413], ['BAD_JSON', 400], ['USAGE', 400],
  ['INVALID_DRILL_ANSWER', 400], ['INVALID_DRILL_MODE', 400], ['INVALID_DRILL_LIMIT', 400], ['INVALID_DRILL_SELECTION', 400],
  ['UNSUPPORTED_SPOT', 400], ['UNSUPPORTED_HAND', 400],
  ['NO_SESSION', 409], ['STALE_QUESTION', 409], ['PENDING_UNRESOLVED', 409],
  ['RETEST_NOT_DUE', 409], ['UNFINISHED_RUN', 409], ['GRID_LOCKED', 409], ['INCOMPLETE_ASSESSMENT', 409], ['SOURCE_UNAVAILABLE', 409], ['SOURCE_CHANGED', 409], ['SOURCE_UNVERIFIED', 409],
  ['PARENT_IDENTITY_MISMATCH', 409], ['STUDY_IDENTITY_MISMATCH', 409], ['LOCKED', 409],
  // #446: a guarded restart that found (or could not rule out) an open measured run, a start refused because the service is
  // committed to restarting, and a refusal whose drill lock could not be released.
  ['OPEN_RUN', 409], ['STUDY_RESTARTING', 409], ['STUDY_RESTART_RELEASE_FAILED', 500],
  ['UNAUTHORIZED', 401], ['FORBIDDEN', 403], ['NOT_FOUND', 404],
  ['LAB_SPEC_INVALID', 400], ['LAB_RANGE_EMPTY', 400], ['LAB_TOO_LARGE', 413], ['LAB_BUSY', 429], ['LAB_NOT_FOUND', 404],
  ['LAB_NOT_READY', 409], ['LAB_STALE', 409], ['LAB_NO_QUESTION', 409], ['LAB_OCCUPIED', 409], ['LAB_QUESTION_GONE', 409], ['LAB_ANSWERED', 409], ['LAB_FAILED', 500], ['LAB_STUCK', 503],
  ['LAB_TIMEOUT', 504], ['LAB_ICM_INVALID', 400], ['LAB_ICM_LIMIT', 413], ['LAB_FGS_OUT_OF_RANGE', 422], ['LAB_FGS_UNREACHED', 422],
  ['LAB_ANALYSIS_UNSUPPORTED', 409], ['LAB_ANALYSIS_TOO_LARGE', 413], ['LAB_ANALYSIS_NEWER', 409], ['LAB_ANALYSIS_CORRUPT', 409], ['LAB_ANALYSIS_UNAVAILABLE', 503],
  ['LIBRARY_BUSY', 409], ['LIBRARY_CODE_CHANGED', 409], ['LIBRARY_ITEM_MISSING', 404], ['LIBRARY_IMPORT_MISSING', 404], ['LIBRARY_SET_MISSING', 409],
  ['PFLAB_INVALID', 400], ['ICM_INVALID', 400], ['PAYOUTS_INVALID', 400], ['PREFLOP_UNSUPPORTED', 422], ['PFLAB_TOO_LARGE', 413], ['PFLAB_TABLE_MISSING', 409], ['PFLAB_TABLE_MISMATCH', 409], ['PFLAB_NOT_READY', 409], ['LAB_RECORD_FAILED', 503], ['STUDY_BUSY', 409],
  ['UNSUPPORTED_PROFILE', 500], ['UNSUPPORTED_MISTAKES', 500], ['PROFILE_EVENT_INVALID', 500],
  ['PROFILE_EVENT_CONFLICT', 500], ['STUDY_DESCRIPTOR_CORRUPT', 500], ['STUDY_HISTORY_TOO_LARGE', 500],
]);

function tokensEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided), b = Buffer.from(expected);
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}
function sendJson(res, status, obj, onSent) {
  if (res.headersSent || res.destroyed) return;
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body), 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(body, onSent);
}
function fail(code) { const error = new Error(code); error.code = code; throw error; }
function sameOrigin(req) {
  if (req.headers['sec-fetch-site'] === 'cross-site') return false;
  if (!req.headers.origin) return true;
  // Derive the origin from the actual listener, never the caller's Host header.
  return req.headers.origin === `http://127.0.0.1:${req.socket.localPort}`;
}
function readRawBody(req, res) {
  return new Promise((resolve) => {
    const chunks = []; let size = 0, done = false;
    const finish = (value) => { if (!done) { done = true; resolve(value); } };
    const tooLarge = () => {
      sendJson(res, 413, { ok: false, code: 'PAYLOAD_TOO_LARGE' }, () => req.destroy());
      finish(null);
    };
    const len = Number(req.headers['content-length']);
    if (Number.isFinite(len) && len > MAX_BODY) { tooLarge(); return; }
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > MAX_BODY) { tooLarge(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => finish(Buffer.concat(chunks).toString('utf8') || '{}'));
    req.on('error', () => finish(null));
    req.on('aborted', () => finish(null));
  });
}
// What a refusal of the lab says besides its code, by what it is about: these names, and no other a thrown error carries.
const LAB_REASONS = Object.freeze({
  LAB_TOO_LARGE: Object.freeze({ shape: ['actions', 'maxActions', 'depth'], memory: ['needed', 'limit'], 'policy-calls': [],
    // Three players (training/solver/threeway-limits.js admitThreeway): a tree or ranges larger than are solved in time, a flop
    // while a game is played. `solveBound` says what `solveMs` is, a time or the least one.
    'threeway-tree': ['ends', 'mostEnds', 'sidePots'], 'threeway-time': ['hands', 'mostHands', 'solveMs', 'limitMs', 'solveBound'], 'threeway-game': [],
    // (#487 PR-C) more locks than a solve takes, and played games past the reading budget
    locks: [], 'tendency-size': [] }),
  LAB_SPEC_INVALID: Object.freeze({ 'flop-hand': [], 'flop-trainer': [], 'flop-option': [], exploit: [], 'exploit-spot': [],
    // (#487 PR-C) locks set by hand: beside a bot, on a spot that takes none, not of the form, of ranges that block each other,
    // at a decision no hand reaches; an opponent's observed tendencies: not of the form, the host's seat, a game that may run
    'lock-bot': [], 'lock-spot': [], locks: [], 'lock-blocking': [], 'lock-unreached': [], tendency: [], 'tendency-seat': [], 'tendency-running': [],
    // An equity that would take longer than its limit (#445 PR-D): about how long, and the limit, in ms.
    'equity-cost': ['needed', 'limit'],
    // A tournament spot's inputs (training/solver/presets.js, spot.js).
    depth: [], 'icm-stacks': [], 'icm-payouts': [], 'icm-chip': [], 'icm-flat': [],
    // A finished preflop solve that is no source of ranges (#498 PR-C3): solved in prize money, stopped at its iteration limit, not at a flop end
    // of two seats, or limped to a line with a bet.
    'preflop-icm': [], 'preflop-unconverged': [], 'preflop-end': [], 'preflop-line': [],
    // Three players: who or which line makes no three, stacks that differ too much, and what is not made of their solve.
    'threeway-line': [], 'side-pot': [], 'threeway-trainer': [], 'threeway-views': [] }),
  // (#498 PR-B1) what a preflop solve does not take, and a finished result that is no longer held or cached. 'stacks' and 'payouts'
  // are said by a service of before PR-B2a and PR-B2b only; 'icm-flat' (PR-B2b) is prizes that pay every seat the same.
  PREFLOP_UNSUPPORTED: Object.freeze({ stacks: [], payouts: [], 'icm-flat': [] }),
  LAB_NOT_FOUND: Object.freeze({ gone: [] }),
  // (#487 PR-C) the solve locks set by hand were to be made from is no longer as the request saw it
  LAB_STALE: Object.freeze({ 'lock-basis': [] }),
  // (#577) a report over flops that are not all solved: how many of the smallest set are not
  LIBRARY_SET_MISSING: Object.freeze({ flops: ['missing'] }),
});
const saidOf = (name, value) => value === null || Number.isFinite(value) || (name === 'solveBound' && (value === 'about' || value === 'at-least'));
function labReason(code, error) {
  const reasons = Object.hasOwn(LAB_REASONS, code) ? LAB_REASONS[code] : {};
  if (typeof error.reason !== 'string' || !Object.hasOwn(reasons, error.reason)) return {};
  return { reason: error.reason, ...Object.fromEntries(reasons[error.reason].filter((name) => saidOf(name, error[name])).map((name) => [name, error[name]])) };
}
function sendError(res, error) {
  const code = CLIENT_ERRORS.has(error.code) ? error.code : 'ERROR';
  const nextAvailableAt = code === 'RETEST_NOT_DUE' && typeof error.nextAvailableAt === 'string'
    && Number.isFinite(Date.parse(error.nextAvailableAt)) ? error.nextAvailableAt : null;
  sendJson(res, CLIENT_ERRORS.get(code) ?? 500, { ok: false, code,
    ...(nextAvailableAt ? { nextAvailableAt } : {}),
    // Whether the open run is known (true) or only not ruled out (null).
    ...(code === 'OPEN_RUN' ? { measuredRunOpen: error.measuredRunOpen === true ? true : null } : {}),
    // Another tab's solve is open: say which, so the page can offer to take its place.
    ...(code === 'LAB_OCCUPIED' && error.solve ? { solve: error.solve } : {}),
    ...labReason(code, error),
    // What the module said of the input (a sentence of its own, printable text only). A history that was not reached leaves as a refusal of the service (send.refuse) with its counts.
    ...((code === 'LAB_ICM_INVALID' || code === 'LAB_ICM_LIMIT') && typeof error.detail === 'string' && /^[\x20-\x7e]{1,200}$/.test(error.detail) ? { detail: error.detail } : {}),
    // Which all-in table a refusal is about (the page marks only that one).
    ...((code === 'PFLAB_TABLE_MISSING' || code === 'PFLAB_TABLE_MISMATCH') && (error.table === 'pair' || error.table === 'triple') ? { table: error.table } : {}) });
}
// Whether anything in fields that were read (a query's, or a body's) names a flop: the word that is its street, or an id,
// which says so itself. Wherever it stands, a name or a value, however deep: no place has to be thought of. (A street is taken
// as it is spelled and an id as it was given, so nothing written another way is one: see the test of what the server takes.)
function saysFlop(fields) {
  const rest = fields.flat();
  while (rest.length > 0) {
    const one = rest.pop();
    if (one === 'flop' || namesFlop(one)) return true;
    if (one !== null && typeof one === 'object') for (const [key, value] of Object.entries(one)) rest.push(key, value);
  }
  return false;
}
// How the lab answers: content is handed to the response inside its gate (under the drill lock), so queued here, it is out.
function labSend(res) {
  const send = (payload) => sendJson(res, 200, { ok: true, ...payload });
  // A client that hung up gets nothing, so nothing is recorded as shown to it.
  send.gone = () => res.destroyed || res.writableEnded;
  // A refusal the lab writes inside its gate.
  send.refuse = (error) => sendError(res, error);
  return send;
}
// The way out of a large-field computation (tools/lab-service.js `computed`, #472): the lab's, but a refusal it writes itself
// inside the gate (what the simulation said of the input, a history not reached with its counts) is a status and its body.
function computeSend(res, send) {
  return Object.assign((payload) => send(payload), { gone: send.gone, refuse: (status, payload) => sendJson(res, status, { ok: false, ...payload }) });
}
// What a body says, once it can be read (undefined: that was answered already), and that it is an object, as every one must be.
async function readJson(req, res) {
  const raw = await readRawBody(req, res);
  if (raw === null) return undefined;
  try { return JSON.parse(raw); } catch { return fail('BAD_JSON'); }
}
function objectBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('BAD_JSON');
  return body;
}
async function readJsonBody(req, res) {
  const body = await readJson(req, res);
  return body === undefined ? null : objectBody(body);
}
function typedBody(body, fields, required = []) {
  if (Object.keys(body).some((key) => !Object.hasOwn(fields, key))) fail('USAGE');
  if (required.some((key) => !Object.hasOwn(body, key))) fail('USAGE');
  for (const [key, value] of Object.entries(body)) if (!fields[key](value)) fail('USAGE');
  return body;
}
const string = (max) => (value) => typeof value === 'string' && value.length > 0
  && value.length <= max && !/[\x00-\x1f\x7f]/.test(value);
const START_FIELDS = {
  mode: string(40), seed: string(256), idempotencyKey: string(256), spotKey: string(128),
  handClass: string(8), assessmentId: string(128),
  // Protected start (next step): never replace a run that is not finished.
  protectUnfinished: (value) => typeof value === 'boolean',
  source: value => value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).sort().join(',') === 'contentSha256,id,version'
    && string(64)(value.id) && string(32)(value.version) && /^[0-9a-f]{64}$/.test(value.contentSha256),
};
const CARD = (value) => typeof value === 'string' && /^[2-9TJQKA][shdc]$/.test(value);
const cards = (min, max) => (value) => Array.isArray(value) && value.length >= min && value.length <= max && value.every(CARD);
const labToken = (value) => typeof value === 'string' && /^[0-9a-f]{24}$/.test(value);
// An id of a postflop spot or solve: a turn or river's as above, or a flop's or one of three players', which says so.
const labId = (value) => labToken(value) || (typeof value === 'string' && /^(?:flop|threeway)-[0-9a-f]{24}$/.test(value));
// The solve whose place a start asks for: any solve's id, a preflop solve's (#498 PR-B1, which says so) included.
const anySolveId = (value) => labId(value) || isPreflopId(value);
const side = (value) => value === 0 || value === 1;
// (The third of three players: of a node of theirs alone, below.)
const seat = (value) => side(value) || value === 2;
// The largest a lab request's path and revision can be. What the lab can have waiting on its solver's channel is counted
// from these (test/lab-solver-process.test.js, the write queue's bound): changing one changes that count.
export const LAB_REQUEST_BOUNDS = Object.freeze({ pathSteps: 24, revision: 1_000_000 });
const revision = (value) => Number.isInteger(value) && value >= 1 && value <= LAB_REQUEST_BOUNDS.revision;
const labPath = (value) => Array.isArray(value) && value.length <= LAB_REQUEST_BOUNDS.pathSteps
  && value.every((step) => CARD(step) || (Number.isInteger(step) && step >= 0 && step < 16));
// A starting range as the range editor sends it: hand class -> weight, a class at most once.
const labRange = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length <= 169
  && Object.entries(value).every(([cls, weight]) => Object.hasOwn(HAND_CLASS_INDEX, cls) && typeof weight === 'number' && Number.isFinite(weight) && weight >= 0 && weight <= 1);
// The ICM calculator and the push/fold solve (#413 PR-C): stacks and big-blind stacks as numbers, a payout structure as a preset
// id or a list of shares (parts of 10000). The service checks what they mean; this checks only their shape and size.
const finiteNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9;
const labStacks = (value) => Array.isArray(value) && value.length >= 2 && value.length <= 9 && value.every(finiteNumber);
const labPayouts = (value) => value === null || (typeof value === 'string' && /^[a-z0-9-]{1,32}$/.test(value))
  || (Array.isArray(value) && value.length >= 1 && value.length <= 9 && value.every((share) => Number.isInteger(share) && share >= 1 && share <= 10000));
const wholeNumber = (value) => Number.isSafeInteger(value);
// The ICM of a preset spot: the calculator's shapes, with payouts named (no default structure).
const labSpotIcm = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === 'payouts,stacks'
  && labStacks(value.stacks) && value.payouts !== null && labPayouts(value.payouts);
// (No ceiling: a large guaranteed prize is a valid request; what the numbers may be is the estimators' to say.)
const plainNumber = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const labObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
// Bet sizes of the user's own (a flop spot's): the shape alone, as above.
const labSizes = (value) => Array.isArray(value) && value.length <= 8 && value.every(finiteNumber);
const labTree = (value) => string(16)(value) || (value !== null && typeof value === 'object' && !Array.isArray(value)
  && Object.keys(value).sort().join(',') === 'bet,maxRaises,raise' && labSizes(value.bet) && labSizes(value.raise) && Number.isInteger(value.maxRaises));
// A solve against a bot (#487): a persona of the catalog by its name and the side it plays. The form only; which names
// there are, the lab says.
const labExploit = (value) => labObject(value) && Object.keys(value).sort().join() === 'policyId,side' && string(32)(value.policyId) && side(value.side);
// Locks set by hand (#487 PR-C): a decision by its path, and the frequencies of its actions or null (kept as it is). The form
// only; which decisions there are and what the numbers must sum to, the lab says.
const labLocks = (value) => Array.isArray(value) && value.length >= 1 && value.length <= 64 && value.every((lock) => labObject(lock)
  && Object.keys(lock).sort().join() === 'frequencies,path' && labPath(lock.path)
  && (lock.frequencies === null || (Array.isArray(lock.frequencies) && lock.frequencies.length >= 1 && lock.frequencies.length <= 16
    && lock.frequencies.every((x) => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 1))));
const labBasis = (value) => labObject(value) && Object.keys(value).join() === 'revision' && revision(value.revision);
// The seats whose public actions are counted: a played game's id and one of its seats, at most 20.
const labSeats = (value) => Array.isArray(value) && value.length >= 1 && value.length <= 20
  && value.every((seat) => labObject(seat) && Object.keys(seat).sort().join() === 'gameId,playerId' && string(64)(seat.gameId) && string(64)(seat.playerId));
// What a flop solve may be asked to take of the machine.
const LAB_SETTINGS = { threads: (value) => Number.isInteger(value) && value >= 1 && value <= 1024, memoryShare: (value) => finiteNumber(value) && value <= 1 };
const LAB_FIELDS = {
  icm: [{ stacks: labStacks, payouts: labPayouts }, ['stacks', 'payouts']],
  'pushfold-solve': [{ seats: (value) => Number.isInteger(value) && value >= 2 && value <= 9, stacksBb: labStacks, ante: (value) => typeof value === 'boolean',
    payouts: labPayouts, replace: anySolveId }, ['seats', 'stacksBb', 'ante', 'payouts']],
  // A preflop solve (#498 PR-B1): the shape here, what it means in the service (training/preflop-solver/request.js).
  'preflop-solve': [{ seats: (value) => Number.isInteger(value) && value >= 2 && value <= 9, stacksBb: labStacks, anteBbPercent: wholeNumber,
    payouts: labPayouts, replace: anySolveId }, ['seats', 'stacksBb', 'anteBbPercent', 'payouts']],
  // (`ends`: with the flop end each action leads to, #498 PR-C3.)
  'preflop-node': [{ id: isPreflopId, node: (value) => Number.isInteger(value) && value >= 0 && value < 100_000, ends: (value) => value === true }, ['id', 'node']],
  'preflop-stop': [{ id: isPreflopId }, ['id']],
  // Large-field ICM and the game simulation (#472): shapes and sizes only; what the numbers mean is the modules' to say.
  'field-icm': [{ players: wholeNumber, totalChips: plainNumber, table: labObject, prizes: (value) => Array.isArray(value) && value.length <= 10000 && value.every(plainNumber),
    samples: wholeNumber, seed: wholeNumber, models: (value) => value === 'range' || value === 'one', field: labObject }, ['players', 'totalChips', 'table', 'prizes']],
  fgs: [{ stacks: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 9 && value.every(plainNumber), prizes: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 9 && value.every(plainNumber),
    blinds: (value) => Array.isArray(value) && value.length >= 1 && value.length <= 64 && value.every((level) => level !== null && typeof level === 'object' && !Array.isArray(level)),
    button: wholeNumber, depth: wholeNumber, samples: wholeNumber, maxSolves: wholeNumber, seed: wholeNumber, decision: labObject }, ['stacks', 'prizes', 'blinds', 'button', 'depth']],
  'pushfold-node': [{ id: labToken, key: string(32) }, ['id', 'key']],
  'pushfold-stop': [{ id: labToken }, ['id']],
  spot: [{ seated: (value) => Number.isInteger(value) && value >= 2 && value <= 9, potType: string(8), opener: string(8), defender: string(8),
    street: string(8), flopLine: string(16), turnLine: string(16), board: cards(3, 5), tree: labTree, depth: (value) => Number.isInteger(value) && value >= 1 && value <= 1000,
    // A tournament spot (#445): a big-blind ante, and every seat's stack with the payouts. Shapes only, as the calculator's.
    ante: (value) => value === 'bb', icm: labSpotIcm },
  ['seated', 'potType', 'opener', 'defender', 'street']],
  // (`street: 'flop'`: a flop decision's spot, made inside the gate; without it, what it always was. `prizes: true`: a tournament
  // hand's is solved for what it was played for, and says so; without it, in chips. `ante: true`: a hand with a big-blind ante is
  // solved too; without it, refused for it.)
  // (`ranges: 'preflop'`: with the ranges of a finished preflop solve of the hand's own game, #498 PR-C3. Such a spot is solved in
  // chips alone, and a hand's ante is part of its game: neither `prizes` nor `ante` goes with it.)
  'hand-spot': [{ gameId: string(64), handNo: (value) => Number.isSafeInteger(value) && value >= 1, decisionId: string(64), tree: string(16),
    street: (value) => value === 'flop', prizes: (value) => value === true, ante: (value) => value === true, ranges: (value) => value === 'preflop' }, ['gameId', 'handNo', 'decisionId']],
  // (One range of each player: how many those are, the spot's id says, below.)
  'spot-edit': [{ spotId: labId, ranges: (value) => Array.isArray(value) && value.length <= 3 && value.every(labRange) }, ['spotId', 'ranges']],
  'spot-ranges': [{ spotId: labId }, ['spotId']],
  // (`solveId`: a flop solve to go on, by its id and its new target alone.)
  solve: [{ spotId: labId, iterations: (value) => Number.isInteger(value) && value >= 1 && value <= 1000, replace: anySolveId, solveId: labId, exploit: labExploit,
    locks: labLocks, basis: labBasis, ...LAB_SETTINGS }, ['spotId']],
  // An opponent seat's observed tendencies (#487 PR-C).
  tendency: [{ seats: labSeats }, ['seats']],
  estimate: [{ spotId: labId, ...LAB_SETTINGS }, ['spotId']],
  stop: [{ solveId: labId }, ['solveId']],
  // (`extra`, `equity`: what the lab's views read besides the node, asked for by name; with either, `revision` is required.)
  node: [{ solveId: labId, path: labPath, side: seat, hand: cards(2, 2), detail: (value) => typeof value === 'string' && Object.hasOwn(HAND_CLASS_INDEX, value), revision,
    extra: (value) => value === true, equity: (value) => value === true }, ['solveId', 'path']],
  // (`apart`: a page of the lab's views asks for a tournament spot's question to carry an id, its answer kept apart; without it
  // such a question is graded and not recorded, as before #445 PR-D.)
  deal: [{ solveId: labId, side, revision, apart: (value) => value === true }, ['solveId']],
  grade: [{ solveId: labId, path: labPath, side, hand: cards(2, 2), action: (value) => Number.isInteger(value) && value >= 0 && value < 16, revision },
    // An answer is graded against the strategy its question came from: the revision is not optional here.
    ['solveId', 'path', 'side', 'hand', 'action', 'revision']],
  // A trainer answer names the question the lab issued and the action, nothing else: what the question was is the lab's.
  // (A flop solve's question has a flop's id.)
  answer: [{ questionId: labId, action: (value) => Number.isInteger(value) && value >= 0 && value < 16 }, ['questionId', 'action']],
  // The analysis of a finished tournament (#545): its run's id is a flop's, named where a flop solve's is.
  'analysis-start': [{ gameId: string(64), replace: anySolveId }, ['gameId']],
  'analysis-stop': [{ solveId: labId }, ['solveId']],
  // The precomputed library (#577). A flop is named by its cards (`board`): each of its routes is about flops whatever it names.
  'library-start': [{ bundle: string(32), replace: anySolveId }, ['bundle']],
  'library-stop': [{}, []],
  // The periods of the trainer record's trends (tools/lab-trainer-log.js TRAINER_PERIODS; a test holds the two equal).
  'trainer-history': [{ period: (value) => ['7d', '30d', 'all'].includes(value) }, ['period']],
};
// A preset spot whose ranges come from a finished preflop solve (#498 PR-C3): the solve and one of its flop ends instead of the seats, the depth,
// the ante and the prizes, which are the solve's. A body without `preflop` is the one above, as it always was.
const labPreflopEnd = (value) => labObject(value) && Object.keys(value).sort().join() === 'history,id' && isPreflopId(value.id)
  && string(400)(value.history) && /^\d[a-z]\d*( \d[a-z]\d*)*$/.test(value.history);
const LAB_SOLVED_SPOT = (({ street, flopLine, turnLine, board, tree }) => [{ preflop: labPreflopEnd, street, flopLine, turnLine, board, tree }, ['preflop', 'street']])(LAB_FIELDS.spot[0]);
const labFieldsOf = (route, body) => (route === 'spot' && Object.hasOwn(body, 'preflop') ? LAB_SOLVED_SPOT : LAB_FIELDS[route]);
// Whether a request asks for the ranges of a finished preflop solve. All it is told is of that solve, or of which game a hand was, whatever the
// street: it passes the gate as it comes in and is answered in there, as one about a flop is. (That is all it has of a flop's: a turn or river
// decision's spot has a turn's or river's id and is solved as one.)
const asksSolve = (route, fields) => (route === 'spot' && fields.some(([key]) => key === 'preflop'))
  || ((route === 'hand' || route === 'hand-spot') && fields.some(([key, value]) => key === 'ranges' && value === 'preflop'));
// A spot of three players (#521): the big blind calls besides the one who raised and the one who called, so nobody is a
// defender. Its tree is one of the lab's, by its name; tree and depth are always said, for whether it is solved depends on them.
const { defender: _defender, ...THREEWAY_SHARED } = LAB_FIELDS.spot[0];
const LAB_THREEWAY_SPOT = [{ ...THREEWAY_SHARED, players: (value) => value === 3, caller: string(8), tree: string(16) },
  ['players', 'seated', 'opener', 'caller', 'street', 'tree', 'depth']];
// Where a request may name a flop: the spot or solve it is about, the solve whose place it asks for, the street of a spot to make
// (or of a played decision's), the question an answer is to.
const LAB_FLOP_FIELDS = new Set(['spotId', 'solveId', 'replace', 'street', 'questionId']);
// The routes of a tournament's analysis are about flops whatever they name, for flop solves are part of it.
const LAB_ANALYSIS_ROUTES = new Set(['analyses', 'analysis', 'analysis-run', 'analysis-start', 'analysis-stop']);
// So are those of the precomputed library, on a service that has one; on any other there are no such routes.
const LAB_LIBRARY_ROUTES = new Set(['library', 'library-report', 'library-flop', 'library-start', 'library-stop']);
// What wants the lab's place for a solve, or the machine: from when it has been read the library's batch makes no solver.
const LAB_COMPUTING_ROUTES = new Set(['solve', 'pushfold-solve', 'preflop-solve', 'analysis-start', 'field-icm', 'fgs']);
const ANSWER_FIELDS = {
  action: string(16), sizeBb: (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1e9,
  sessionId: string(128), questionId: string(256),
  attemptNo: (value) => Number.isSafeInteger(value) && value >= 0 && value <= 100,
};

/** Shared HTTP adapter. Store and hooks are trusted startup configuration only. */
export function createDrillHandler({ storeDir, token, onActivity = () => {}, beforeRequest = () => {}, proof = () => beforeRequest(),
  health = {}, parentRegistry, replayLibrary, replayEnabled = true, staticAssets, playReport, labService, labEnabled = true,
  // `beforeRequest` comes before anything is done for a request: it throws to refuse it, and may return a promise for a
  // request that has to wait (#586). `proof` is the lab's own, asked with the drill lock in hand: it answers at once or throws.
  // #446: the version of the code this process loaded (tools/study-code-version.js), said in the health answer only - never in
  // `health`, which the study service also writes into its descriptor. `startGuard` is called (synchronously) right before a start
  // takes the drill lock, and may throw to refuse it.
  codeVersion, startGuard,
  // #577: the precomputed library of the lab, { store, codeSame() } (tools/library-lab.js serviceLibrary); the study service gives one.
  labLibrary = null } = {}) {
  if (typeof storeDir !== 'string' || !storeDir || typeof token !== 'string' || !token) {
    throw new TypeError('storeDir and token required');
  }
  // Privileged constructor options support mixed-version fixtures; HTTP callers
  // cannot change this closure or the library capability.
  const assets = staticAssets ?? new Map([...STATIC, ...(replayEnabled ? REPLAY_STATIC : []), ...(labEnabled ? LAB_STATIC : [])]);
  let libraryPromise;
  const library = () => replayLibrary ?? (libraryPromise ??= import('./replay-library.js').then(({ createReplayLibrary }) => createReplayLibrary(storeDir)).catch(error => { libraryPromise = undefined; throw error; }));
  // The solver lab: its routes, its assets and the capability go together (`labEnabled`). The service is made on the
  // first lab request, so a listener nobody opens the lab on has no worker and no timer.
  // The lab is on when it was asked for and this listener really serves its page: the capability, the routes and the
  // assets are one switch.
  const isFile = (file) => { try { return fs.statSync(path.join(ROOT, file)).isFile(); } catch { return false; } };
  const labOffered = labEnabled && LAB_REQUIRED.every((url) => assets.has(url) && isFile(assets.get(url)[0]));
  let lab = labService ?? null;
  let disposed = false;
  const labOf = () => (disposed ? fail('NOT_FOUND') : lab ??= createLabService({ storeDir, proof,
    readHand: replayEnabled ? async (gameId, handNo) => (await library()).readHand(gameId, handNo) : null,
    // (#487 PR-C) the library itself: an opponent seat's observed tendencies read its games whole, as the play report does.
    replays: replayEnabled ? library : null,
    // (Every reading of a whole game has a budget of its own.)
    readGame: replayEnabled ? async (gameId, { signal }) => {
      const reader = await library();
      return reader.readReportGame(gameId, { budget: { used: 0, limit: reader.reportReadBytes }, signal });
    } : null,
    readTerms: replayEnabled ? async (gameId) => (await library()).readTournamentTerms(gameId) : null, library: labLibrary }));
  const handler = async (req, res) => {
    // #586: a check that waited can outlast its client. Nothing is done then in its name, nor a body read whose end was missed.
    const left = (waited) => typeof waited?.then === 'function' && req.socket.destroyed;
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const api = url.pathname === '/api' || url.pathname.startsWith('/api/');
      const internal = url.pathname === '/internal' || url.pathname.startsWith('/internal/');
      if (api || internal) {
        const expected = internal ? parentRegistry?.controlToken : token;
        const provided = req.headers[internal ? 'x-study-control' : 'x-drill-token'];
        // No body parsing, filesystem access, or hook runs before authorization.
        if (!tokensEqual(provided, expected)) {
          sendJson(res, 401, { ok: false, code: 'UNAUTHORIZED' }); return;
        }
        if (!sameOrigin(req)) { sendJson(res, 403, { ok: false, code: 'FORBIDDEN' }); return; }
        const waited = beforeRequest();
        await waited; if (left(waited)) return;
        if (api) await onActivity();
      }
      if (internal) {
        if (req.method !== 'POST' || !['/internal/parent-attach', '/internal/shutdown'].includes(url.pathname)) {
          fail('NOT_FOUND');
        }
        const body = await readJsonBody(req, res); if (body === null) return;
        if (url.pathname === '/internal/parent-attach') {
          typedBody(body, { pid: (value) => Number.isSafeInteger(value) && value > 0, startTime: string(128) }, ['pid', 'startTime']);
          await parentRegistry.attach(body);
          sendJson(res, 200, { ok: true });
        } else {
          // `guard` (#446): absent is the stop it always was; `unless-open-run` refuses while a measured run is open;
          // `confirmed` is the user's explicit go-ahead with one open.
          typedBody(body, { expectedInstanceId: string(128), guard: (value) => value === 'unless-open-run' || value === 'confirmed' }, ['expectedInstanceId']);
          const shutdown = await parentRegistry.shutdown(body);
          if (body.guard === undefined) sendJson(res, 200, { ok: true }, shutdown);
          else {
            // A restart the user asked for is committed (the service refuses what it is asked from now on): the stop is
            // scheduled once the answer is out, or at once when its socket is already gone, and never waits on a response
            // nobody can read (a callback of `res.end` is skipped when the response is destroyed). The unguarded stop above
            // is what it always was: its callback.
            let scheduled = false;
            const schedule = () => { if (!scheduled) { scheduled = true; shutdown(); } };
            res.once('finish', schedule); res.once('close', schedule);
            sendJson(res, 200, { ok: true });
            if (res.destroyed) schedule();
          }
        }
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/health') {
        // The lab is advertised by this handler alone, together with its routes and assets: a value passed in is dropped.
        // (`labViews`: the lab's views of #445 PR-D — what a node says besides, the flop's trainer and played hands, tournament
        // spots from the form. `solverLab` stays 1: pages of the drill and the replay compare it with 1.
        // `labAnalysis`: the analysis of a finished tournament, #545, whose hands the replay library reads. 2: its losses of prize
        // money are not always those of chips, which the pages of 1 say they are. `labHandPrizes`: a played tournament hand's spot can be
        // asked for with the prizes, `prizes: true`. `labHandAnte`: so can a hand with a big-blind ante be, `ante: true`, and its lists, `ante=1`.)
        const { solverLab: _ignored, pushFoldLab: _ignoredPushFold, labViews: _ignoredViews, labAnalysis: _ignoredAnalysis, labHandPrizes: _ignoredPrizes, labHandAnte: _ignoredAnte, labLibrary: _ignoredLibrary, ...inherited } = health.capabilities ?? {};
        sendJson(res, 200, { ok: true, protocolVersion: 1, ...health, ...(typeof codeVersion === 'string' && /^[0-9a-f]{16}$/.test(codeVersion) ? { studyCodeVersion: codeVersion } : {}), capabilities: { ...inherited, study: true, playReport: 1, ...(replayEnabled ? { replayLibrary: 1 } : {}), ...(labOffered ? { solverLab: 1, pushFoldLab: 1, labViews: 1 } : {}),
          ...(labOffered && replayEnabled ? { labAnalysis: 2, labHandPrizes: 1, labHandAnte: 1 } : {}), ...(labOffered && labLibrary ? { labLibrary: 1 } : {}) } }); return;
      }
      if (url.pathname === '/api/lab' || url.pathname.startsWith('/api/lab/')) {
        if (!labOffered) fail('NOT_FOUND');
        const route = url.pathname.slice('/api/lab/'.length);
        const send = labSend(res);
        // Whether the request names a flop, in what is read of it: its query, and the body of a route that takes one. (A value
        // that another of the same name took the place of, and a body no route reads, are not in the request, and change no
        // answer.) Whatever it is told from here on is then said inside the lab's gate: an answer by the lab itself (`tell`
        // writes what it has not), and a refusal, that of its form included, by the catch below. A flop can be named where a
        // request says which spot or solve it is about, or whose place it asks for; anywhere else it is a form no route has,
        // refused before anything is done.
        const query = [...url.searchParams];
        const ofLibrary = LAB_LIBRARY_ROUTES.has(route);
        const named = LAB_ANALYSIS_ROUTES.has(route) || (ofLibrary && labLibrary !== null) || saysFlop(query) || (req.method === 'GET' && asksSolve(route, query));
        send.flop = named;
        const tell = (payload) => { if (!send.flop) send(payload); };
        const nowhereElse = (fields) => { if (saysFlop(fields)) fail('USAGE'); };
        // Before anything is done for it, a form refused included, a request that names a flop passes the gate, whatever its
        // route: while a measurement run is open it is told so and does nothing. A stop alone is done all the same (what it is
        // told passes the gate like the rest).
        // (Its place among the requests to go on and to stop is taken as it is told apart, a stop's too, before anything of the
        // lab's waits. The check before every request may have waited already, #586.)
        const enter = async () => {
          if (!send.flop) return;
          const service = labOf();
          service.arrive(send);
          if (route !== 'stop' && route !== 'analysis-stop' && route !== 'library-stop') await service.enter(send);
        };
        let settled = null;
        try {
          if (req.method === 'GET') {
            await enter();
            // (A played hand's flop decisions are asked for by `street=flop`, and by nothing else.)
            nowhereElse(route === 'solve' || route === 'analysis-run' ? query.filter(([key]) => key !== 'id')
              : route === 'hand' ? query.filter(([key, value]) => !(key === 'street' && value === 'flop')) : query);
            const one = (key) => (url.searchParams.getAll(key).length === 1 ? url.searchParams.get(key) : fail('USAGE'));
            // (`solvedRanges=1`: a page that would take a spot's ranges from a finished preflop solve asks whether this service does. Any other value asks nothing.)
            if (route === 'presets') { sendJson(res, 200, { ok: true, ...labOf().presets({ solvedRanges: url.searchParams.get('solvedRanges') === '1' }) }); return; }
            if (route === 'gate') { sendJson(res, 200, { ok: true, ...await labOf().gate() }); return; }
            if (route === 'solve') {
              const id = one('id');
              if (!labId(id)) fail('USAGE');
              tell({ solve: await labOf().status(id, send) }); return;
            }
            if (route === 'pushfold-solve') {
              const id = one('id');
              if (!labToken(id)) fail('USAGE');
              await labOf().pushfoldStatus(id, send); return;
            }
            if (route === 'preflop-solve') {
              const id = one('id');
              if (!isPreflopId(id)) fail('USAGE');
              await labOf().preflopStatus(id, send); return;
            }
            // An opponent's seats in a played game, for its observed tendencies (#487 PR-C): said inside the gate.
            if (route === 'tendency-seats') { await labOf().tendencySeats({ gameId: one('game') }, send); return; }
            if (route === 'hand') {
              const flop = url.searchParams.has('street');
              if (flop && one('street') !== 'flop') fail('USAGE');
              const handNo = one('hand');
              if (!/^[1-9][0-9]{0,8}$/.test(handNo)) fail('USAGE');
              // (`ante=1`: whoever asks knows what is to be said of a hand with an ante. Without it one is refused for it, as it was.)
              const ante = url.searchParams.has('ante');
              if (ante && one('ante') !== '1') fail('USAGE');
              // Every decision that may be asked for with a preflop solve's ranges, of whatever street (#498 PR-C3): inside the gate too. (A hand with an
              // ante is of a game solved with it: there is nothing to ask for.)
              if (asksSolve(route, query)) {
                if (flop || ante || one('ranges') !== 'preflop') fail('USAGE');
                await labOf().handSolved({ gameId: one('game'), handNo: Number(handNo) }, send); return;
              }
              // A hand's flop decisions are said inside the gate (named: it was passed as the request came in).
              if (flop) { await labOf().handFlop({ gameId: one('game'), handNo: Number(handNo), ante }, send); return; }
              sendJson(res, 200, { ok: true, ...await labOf().hand({ gameId: one('game'), handNo: Number(handNo), ante }) }); return;
            }
            if (route === 'analysis') { await labOf().analysis(one('game'), send); return; }
            // (Every analysis there is: nothing of it is chosen.)
            if (route === 'analyses') { if (query.length > 0) fail('USAGE'); await labOf().analyses(send); return; }
            if (route === 'analysis-run') {
              const id = one('id');
              if (!labId(id)) fail('USAGE');
              await labOf().analysisRun(id, send); return;
            }
            if (ofLibrary && labLibrary) {
              const only = (...keys) => (query.length === keys.length ? keys.map(one) : fail('USAGE'));
              if (route === 'library') { only(); await labOf().library(send); return; }
              // (`from`: an imported file, by its id; without it, what this machine solved.)
              const from = ['library-flop', 'library-report'].includes(route) && url.searchParams.has('from') ? one('from') : null;
              if (from !== null && !/^[0-9a-f]{64}$/.test(from)) fail('USAGE');
              const also = from === null ? [] : ['from'];
              if (route === 'library-flop') { const [config, board] = only('config', 'board', ...also); await labOf().libraryFlop({ config, board, from }, send); return; }
              if (route === 'library-report') {
                // (`most`: over a set of so many flops at the most, to set beside another configuration's.)
                const [config, most = null] = url.searchParams.has('most') ? only('config', 'most', ...also) : only('config', ...also).slice(0, 1);
                if (most !== null && !/^[1-9][0-9]{0,3}$/.test(most)) fail('USAGE');
                await labOf().libraryReport({ config, from, ...(most === null ? {} : { most: Number(most) }) }, send); return;
              }
            }
            fail('NOT_FOUND');
          }
          // A method or route no lab request has: a flop named in its query is a form no route has (USAGE, as a GET's), told
          // inside the gate by the catch below; its body is not read (no route reads one).
          if (req.method !== 'POST' || !Object.hasOwn(LAB_FIELDS, route) || (ofLibrary && !labLibrary)) { nowhereElse(query); fail('NOT_FOUND'); }
          // (A body that cannot be read is refused as it is, whatever else the request says.)
          send.flop = false;
          const read = await readJson(req, res); if (read === undefined) return;
          const fields = read !== null && typeof read === 'object' ? Object.entries(read) : [['', read]];
          // A trainer answer names a question only: which solve it is an answer to, the lab says (one that is closing too).
          send.flop = named || saysFlop(fields) || asksSolve(route, fields) || (route === 'answer' && lab?.answersFlop?.() === true);
          // How many players a spot is to have is said by one of three alone, and what it is told is said as of a flop: whatever is
          // said of it, before it is looked at. (Another route's `players` are not those of a spot.)
          const ofPlayers = (route === 'spot' || route === 'spot-edit') && fields.some(([key]) => key === 'players');
          if (ofPlayers) send.flop = true;
          // (Of a service with a library the first request makes the lab here: it may wait at the gate, and a batch be started meanwhile.
          // One that is closing makes none.)
          if (LAB_COMPUTING_ROUTES.has(route)) settled = (labLibrary && !disposed ? labOf() : lab)?.expect?.() ?? null;
          await enter();
          const body = objectBody(read);
          nowhereElse(query);
          nowhereElse(fields.filter(([key, value]) => typeof value !== 'string' || !LAB_FLOP_FIELDS.has(key)));
          // The store's ownership was proved before the request was taken up and is proved again as content leaves (the lab's
          // gate): whatever is read or worked out between the two, nothing the gate guards leaves without that second proof.
          typedBody(body, ...(route === 'spot' && ofPlayers ? LAB_THREEWAY_SPOT : labFieldsOf(route, body)));
          // What a hand was played for, or that its ante is taken, is no part of asking for a spot with a preflop solve's ranges.
          if (route === 'hand-spot' && body.ranges !== undefined && (body.prizes !== undefined || body.ante !== undefined)) fail('USAGE');
          if (route === 'spot-edit' && body.ranges.length !== (namesThreeway(body.spotId) ? 3 : 2)) fail('USAGE');
          if (route === 'node' && body.side === 2 && !namesThreeway(body.solveId)) fail('USAGE');
          // Three players' values are told of the revision the caller saw, and of no other.
          if (route === 'node' && namesThreeway(body.solveId) && body.revision === undefined) fail('USAGE');
          // A hand is always some side's hand.
          if (route === 'node' && (body.hand === undefined) !== (body.side === undefined)) fail('USAGE');
          // What the views read is of the revision the caller saw, and so is a flop solve's question (#445 PR-D design 2a).
          if (route === 'node' && (body.extra !== undefined || body.equity !== undefined) && body.revision === undefined) fail('USAGE');
          // (None is dealt of three players: that is said whatever else is missing.)
          if (route === 'deal' && namesFlop(body.solveId) && !namesThreeway(body.solveId) && body.revision === undefined) fail('USAGE');
          // One stack for each seat.
          if (route === 'preflop-solve' && body.stacksBb.length !== body.seats) fail('USAGE');
          // Three cards are a flop's board, and a flop has no line before it.
          if (route === 'spot' && body.street !== 'flop' && (body.flopLine === undefined || body.board?.length === 3)) fail('USAGE');
          const service = labOf();
          if (route === 'field-icm') await service.fieldIcm(body, computeSend(res, send));
          else if (route === 'fgs') await service.fgs(body, computeSend(res, send));
          else if (route === 'solve') tell({ solve: await service.solve(body, send) });
          else if (route === 'pushfold-solve') tell(await service.pushfoldSolve(body, send));
          else if (route === 'pushfold-stop') send(service.pushfoldStop(body.id));
          else if (route === 'pushfold-node') await service.pushfoldNode(body, send);
          else if (route === 'preflop-solve') tell(await service.preflopSolve(body, send));
          else if (route === 'preflop-stop') send(service.preflopStop(body.id));
          else if (route === 'preflop-node') await service.preflopNode(body, send);
          else if (route === 'stop') tell({ solve: await service.stop(body.solveId, send) });
          else if (route === 'analysis-start') await service.analysisStart(body, send);
          else if (route === 'analysis-stop') await service.analysisStop(body.solveId, send);
          else if (route === 'library-start') await service.libraryStart(body, send);
          else if (route === 'library-stop') await service.libraryStop(send);
          else if (route === 'spot') await service.spot(body, send);
          else if (route === 'hand-spot') await service.handSpot(body, send);
          else if (route === 'spot-edit') await service.editSpot(body, send);
          else if (route === 'spot-ranges') await service.spotRanges(body, send);
          else if (route === 'answer') await service.answer(body, send);
          else if (route === 'trainer-history') await service.trainerHistory(body, send);
          else await service[route](body, send);
        } catch (error) {
          if (!send.flop || res.headersSent) throw error;
          // (A listener that is closing has no lab, so no gate: whether a run is open cannot be known.)
          if (disposed) fail('STUDY_BUSY');
          await labOf().refuse(error, send);
        } finally { settled?.(); }
        return;
      }
      if (url.pathname === '/api/replays' || url.pathname.startsWith('/api/replays/')) {
        if (!replayEnabled || req.method !== 'GET') fail('NOT_FOUND');
        const match = /^\/api\/replays\/games(?:\/([^/]+)\/hands(?:\/([^/]+))?)?$/.exec(url.pathname);
        if (!match) fail('REPLAY_BAD_REQUEST');
        const [, gameId, rawHand] = match;
        if (gameId && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(gameId)) fail('REPLAY_BAD_REQUEST');
        if (rawHand && (!/^[1-9][0-9]*$/.test(rawHand) || !Number.isSafeInteger(Number(rawHand)))) fail('REPLAY_BAD_REQUEST');
        const allowed = rawHand ? [] : ['offset', 'limit'];
        for (const key of url.searchParams.keys()) {
          if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) fail('REPLAY_BAD_REQUEST');
        }
        const integer = (key, fallback, min, max) => {
          const raw = url.searchParams.get(key);
          if (raw === null) return fallback;
          if (!/^(0|[1-9][0-9]*)$/.test(raw)) fail('REPLAY_BAD_REQUEST');
          const value = Number(raw);
          if (!Number.isSafeInteger(value) || value < min || value > max) fail('REPLAY_BAD_REQUEST');
          return value;
        };
        const page = rawHand ? null : { offset: integer('offset', 0, 0, Number.MAX_SAFE_INTEGER), limit: integer('limit', gameId ? 50 : 25, 1, gameId ? 100 : 50) };
        const reader = await library();
        const value = rawHand ? await reader.readHand(gameId, Number(rawHand))
          : gameId ? await reader.listHands(gameId, page) : await reader.listGames(page);
        sendJson(res, 200, value); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/summary') {
        sendJson(res, 200, { ok: true, summary: await readStudySummary(storeDir) }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/report') {
        // The play report: frequencies and checks over the store's finished hands
        // (training/play-report.js). Not a score; nothing is written.
        const { report, view } = await (playReport ?? playReportReader(storeDir)).read();
        sendJson(res, 200, { ok: true, report, view }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/spot') {
        const waited = beforeRequest();
        await waited; if (left(waited)) return;
        const version = url.searchParams.get('version');
        if (version && !['1.0.0', '2.0.0', '3.0.0'].includes(version)) fail('USAGE');
        const known = version ? KNOWN_REFERENCE_SOURCES.find((row) => row.version === version) : undefined;
        sendJson(res, 200, await readSpotChart(storeDir, { spotKey: url.searchParams.get('spotKey'), source: known })); return;
      }
      if (req.method === 'GET' && ['/api/current', '/api/next'].includes(url.pathname)) {
        const read = url.pathname === '/api/current' ? readDrillSession : nextQuestion;
        sendJson(res, 200, { ok: true, ...await read(storeDir) }); return;
      }
      if (req.method === 'POST' && ['/api/start', '/api/answer', '/api/heartbeat'].includes(url.pathname)) {
        const body = await readJsonBody(req, res); if (body === null) return;
        const waited = beforeRequest();
        await waited; if (left(waited)) return;
        if (url.pathname === '/api/start') {
          typedBody(body, START_FIELDS, ['idempotencyKey']);
          const session = await startDrill(storeDir, body, { beforeLock: startGuard });
          sendJson(res, 200, { ok: true, count: session.queue.length, sessionId: session.sessionId });
        } else if (url.pathname === '/api/answer') {
          typedBody(body, ANSWER_FIELDS);
          sendJson(res, 200, await answerQuestion(storeDir, body));
        } else { typedBody(body, {}); sendJson(res, 200, { ok: true }); }
        return;
      }
      if (api || req.method !== 'GET' || !assets.has(url.pathname) || (!labOffered && LAB_ONLY.includes(url.pathname))) fail('NOT_FOUND');
      const [file, mime] = assets.get(url.pathname);
      fs.readFile(path.join(ROOT, file), (error, bytes) => {
        if (error) { sendJson(res, 404, { ok: false, code: 'NOT_FOUND' }); return; }
        res.writeHead(200, { 'Content-Type': mime, 'Content-Length': bytes.length,
          'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store' });
        res.end(bytes);
      });
    } catch (error) {
      sendError(res, error);
    }
  };
  /** Whether the lab has a solve or an analysis under way (#613); a lab that was never asked for is not made for it. */
  handler.working = () => lab?.working() === true;
  /** Ends what the handler started on its own: the lab's worker and timers. */
  handler.dispose = async () => { disposed = true; await lab?.dispose(); };
  /** Whether the service is needed for the library's sake, though nobody asks it anything (#577). */
  handler.libraryNeeded = () => lab?.libraryNeeded?.() ?? false;
  return handler;
}

export async function startDrillServer({ port = 0, ...options } = {}) {
  const handler = createDrillHandler(options);
  const server = http.createServer(handler);
  server.requestTimeout = 10_000;
  server.headersTimeout = 10_000;
  // The listener closed, answered by the close callback itself: no new connection, every open one ended.
  const closeListener = () => new Promise((resolve, reject) => {
    if (!server.listening) { resolve(); return; }
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
  const close = async () => {
    // The lab first: it refuses new work and ends its worker, so nothing answers after the listener is gone. A
    // worker that could not be confirmed gone is reported once the listener is closed all the same.
    let unconfirmed = null;
    try { await handler.dispose(); } catch (error) { unconfirmed = error; }
    await closeListener();
    if (unconfirmed) throw unconfirmed;
  };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, port: server.address().port, token: options.token, close, closeListener, working: handler.working, libraryNeeded: handler.libraryNeeded }));
  });
}
const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  const storeDir = process.argv.includes('--store-dir') ? process.argv[process.argv.indexOf('--store-dir') + 1] : 'game';
  const token = randomBytes(32).toString('hex');
  const { port } = await startDrillServer({ storeDir, port: 0, token });
  process.stdout.write(`drill listening 127.0.0.1:${port} token=${token}\n`);
}
