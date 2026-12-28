// How the version of before the prizes read a record (#545 PR-B): training/solver/analysis-record.js of then, its constants and its
// `documentState` as they stood. A frozen copy: a test that asks what that version does with a record of a later one asks this.
// It is not kept in step with the module.
const ANALYSIS_SCHEMA_VERSION = 1;
const ANALYSIS_KIND = 'lab-analysis';
const ANALYSIS_RULES = '1';
const ANALYSIS_LIMITS = Object.freeze({ rows: 2000, rowBytes: 2048 });
const ANALYSIS_REASONS = Object.freeze(['legacy-record', 'ante', 'unreadable', 'payouts', 'forced', 'multiway', 'stack-range', 'no-preflop-range',
  'line-not-in-tree', 'action-not-in-tree', 'hand-outside-range', 'table-missing', 'rarely-played']);
const RARE_DETAILS = Object.freeze(['action-not-supported', 'line-not-reached', 'hand-not-possible']);
const NOT_SOLVED_CAUSES = Object.freeze(['accuracy', 'too-large', 'deadline', 'memory', 'failed']);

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
function rowOk(row) {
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
