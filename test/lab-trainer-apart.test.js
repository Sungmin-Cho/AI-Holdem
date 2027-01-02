// #445 PR-D: the trainer's record kept apart (tools/lab-trainer-log.js APART_KIND, `.training/lab-trainer-flop-icm.json`)
// — a flop solve's or a tournament spot's answers, never read into the trends of the first record (they have trends of
// their own, #543). It is the same envelope of another kind,
// written and kept by the same code: each rule of the record is held here for both kinds. And the record compared over
// time is what main writes and reads, byte for byte, whatever is kept apart beside it: main's own module (loaded from the
// repository's history with a load hook, its imports this build's) writes the same bytes and sums up the same trends, at
// both of its bounds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import module from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { APART_FILE, APART_KIND, LAB_TRAINER_RULES, TRAINER_FILE, TRAINER_LIMITS, TRAINER_SCHEMA_VERSION, apartRowOk, appendTrainerRow, countApart,
  readTrainerLog, summarizeApart, summarizeTrainer } from '../tools/lab-trainer-log.js';
import { labChart } from '../tools/drill-cli.js';
import { COACH_RANGE_METHOD } from '../training/ranges/coach-estimate.js';
import { FLOP_TREE_PRESETS, TREE_PRESETS } from '../training/solver/presets.js';
import { situationKeys } from '../training/solver/preflop.js';
import { normalizeTreeConfig } from '../training/solver/tree.js';
import { classOfCards } from '../shared/poker-eval.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// The main this PR started from: its record of the trainer is the one an older study service reads and writes.
const MAIN = '66af259b';
const current = { chart: labChart };
const chartsOf = (keys) => keys.map((spotKey) => { const { id, version, contentSha256 } = labChart(spotKey).source; return { spotKey, id, version, contentSha256 }; });
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} is not ${b}`);
const root = () => { const dir = path.join(createOwnedTempDir('lab-trainer-apart'), '.training'); fs.mkdirSync(dir); return dir; };

// A row of the record compared over time (as test/lab-trainer-log.test.js has it): a 6-handed single-raised pot, BTN
// against BB on the river, BTN answered with a bet.
function row(over = {}) {
  const base = {
    at: '2026-12-01T10:00:00.000Z',
    spot: { street: 'river', potType: 'srp', seated: 6, opener: 'BTN', positions: ['BB', 'BTN'], lines: [{ street: 'flop', line: 'xx' }, { street: 'turn', line: 'bet33-call' }], tree: 'standard', edited: [false, false] },
    versions: { charts: chartsOf(situationKeys({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' })), method: { id: COACH_RANGE_METHOD.id, version: COACH_RANGE_METHOD.version },
      tree: normalizeTreeConfig(TREE_PRESETS.standard), rules: LAB_TRAINER_RULES },
    solve: { exploitabilityShare: 0.002, iteration: 300 },
    question: { street: 'river', side: 1, position: 'BTN', inPosition: true, hand: ['As', 'Kd'], cls: classOfCards(['As', 'Kd']), depth: 0 },
    answer: { action: 1, kind: 'bet', frequency: 0.4 },
    grade: { comparable: true, reason: null, outside: false, alternatives: 3, gapShare: 0.004 },
  };
  const out = structuredClone(base);
  for (const [key, value] of Object.entries(over)) out[key] = value && typeof value === 'object' && !Array.isArray(value) ? { ...out[key], ...value } : value;
  return out;
}
// A row kept apart: a flop spot at 5BB, its question on the turn, BTN's answer a share of hundreds (a tournament spot's
// short stack would have one too).
function apart(over = {}) {
  const out = row({ spot: { street: 'flop', lines: [], tree: 'minimal', utility: 'chip', depth: 5, ante: null }, question: { street: 'turn' }, grade: { gapShare: 866.25 },
    versions: { tree: normalizeTreeConfig(FLOP_TREE_PRESETS.minimal) } });
  for (const [key, value] of Object.entries(over)) out[key] = value && typeof value === 'object' && !Array.isArray(value) ? { ...out[key], ...value } : value;
  return out;
}
const KINDS = [
  { name: 'the record compared over time', kind: 'lab-trainer', file: TRAINER_FILE, stem: 'lab-trainer', row, options: {} },
  { name: 'the record kept apart', kind: APART_KIND, file: APART_FILE, stem: 'lab-trainer-flop-icm', row: apart, options: { kind: APART_KIND } },
];
const at = (iso, record) => ({ at: iso, ...record.options });

for (const record of KINDS) {
  const fileOf = (dir) => path.join(dir, record.file);
  const read = (dir, options = {}) => readTrainerLog(dir, { ...options, ...record.options });
  const write = (dir, one, iso, options = {}) => appendTrainerRow(dir, one, { ...at(iso, record), ...options });

  test(`${record.name}: made by the first row in its own file, rows added at the end, read back as they were written`, () => {
    const dir = root();
    assert.deepEqual(read(dir), { status: 'absent' });
    const first = write(dir, record.row(), '2026-12-01T10:00:00.000Z');
    assert.deepEqual([first.rows, first.dropped, first.cut], [1, 0, 0]);
    write(dir, record.row({ at: '2026-12-01T10:01:00.000Z' }), '2026-12-01T10:01:00.000Z');
    assert.deepEqual(fs.readdirSync(dir), [record.file], 'its own file, and nothing else');
    const got = read(dir);
    assert.equal(got.status, 'ok');
    assert.deepEqual([got.doc.schemaVersion, got.doc.kind, got.doc.createdAt, got.doc.dropped, got.doc.lastDroppedAt], [TRAINER_SCHEMA_VERSION, record.kind, '2026-12-01T10:00:00.000Z', 0, null]);
    assert.deepEqual(got.doc.rows, [record.row(), record.row({ at: '2026-12-01T10:01:00.000Z' })]);
    assert.throws(() => write(dir, record.row(), 'yesterday'), (error) => error.code === 'TRAINER_BAD_TIME');
  });

  test(`${record.name}: the bounds — the oldest rows go all at once, the new row always stays, in arrival order`, () => {
    const dir = root();
    const limits = { ...TRAINER_LIMITS, rows: 3 };
    const times = ['2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z', '2026-12-01T10:02:00.000Z', '2026-12-01T09:00:00.000Z', '2026-12-01T10:04:00.000Z'];
    for (const [k, time] of times.entries()) assert.equal(write(dir, record.row({ at: time, question: { depth: k } }), time, { limits }).rows, Math.min(k + 1, 3));
    const got = read(dir, { limits });
    assert.deepEqual(got.doc.rows.map((each) => each.question.depth), [2, 3, 4]);
    assert.deepEqual([got.doc.dropped, got.doc.lastDroppedAt], [2, '2026-12-01T10:01:00.000Z']);
    const small = root();
    const tight = { ...TRAINER_LIMITS, bytes: Buffer.byteLength(JSON.stringify(record.row())) + 200 };
    write(small, record.row(), '2026-12-01T10:00:00.000Z', { limits: tight });
    const written = write(small, record.row({ question: { depth: 9 } }), '2026-12-01T10:01:00.000Z', { limits: tight });
    assert.deepEqual([written.rows, written.dropped, written.cut], [1, 1, 1]);
    assert.ok(fs.statSync(fileOf(small)).size <= tight.bytes);
    const lone = root();
    assert.deepEqual(Object.values(write(lone, record.row(), '2026-12-01T10:00:00.000Z', { limits: { ...TRAINER_LIMITS, bytes: 10 } })).slice(0, 2), [1, 0]);
  });

  test(`${record.name}: newer and unreadable files are never written over; a corrupt one is kept aside under its own name first`, () => {
    for (const size of [0, TRAINER_LIMITS.readBytes + 10]) {
      const dir = root();
      const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: record.kind, rows: [], pad: 'x'.repeat(size) }));
      fs.writeFileSync(fileOf(dir), bytes);
      assert.equal(read(dir).status, size ? 'unavailable' : 'newer');
      assert.throws(() => write(dir, record.row(), '2026-12-01T10:00:00.000Z'), (error) => error.code === (size ? 'TRAINER_UNAVAILABLE' : 'TRAINER_NEWER'));
      assert.ok(fs.readFileSync(fileOf(dir)).equals(bytes));
    }
    // Corrupt: not JSON, not this shape, or the envelope of the other record (it is not taken for this one).
    const other = KINDS.find((each) => each !== record);
    const foreign = JSON.stringify({ schemaVersion: 1, kind: other.kind, createdAt: '2026-12-01T09:00:00.000Z', dropped: 0, lastDroppedAt: null, rows: [] });
    for (const bytes of [Buffer.from('{"schemaVersion":1,'), Buffer.from(JSON.stringify({ schemaVersion: 1, kind: record.kind, rows: {} })), Buffer.from(foreign)]) {
      const dir = root();
      fs.writeFileSync(fileOf(dir), bytes);
      assert.equal(read(dir).status, 'corrupt', bytes.toString().slice(0, 40));
      assert.ok(fs.readFileSync(fileOf(dir)).equals(bytes), 'reading changes nothing');
      write(dir, record.row(), '2026-12-01T10:00:00.000Z');
      assert.ok(fs.readFileSync(path.join(dir, `${record.stem}.corrupt-2026-12-01T10-00-00-000Z.json`)).equals(bytes));
      assert.deepEqual(read(dir).doc.rows, [record.row()]);
      fs.writeFileSync(fileOf(dir), bytes);
      assert.throws(() => write(dir, record.row(), '2026-12-01T10:00:00.000Z'), (error) => error.code === 'TRAINER_PRESERVE_FAILED');
      assert.ok(fs.readFileSync(fileOf(dir)).equals(bytes));
    }
  });

  test(`${record.name}: a file that changes between the read and the write is never written over`, () => {
    const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: record.kind, rows: ['restored'] }));
    const absent = root();
    assert.throws(() => write(absent, record.row(), '2026-12-01T10:00:00.000Z', { beforePublish: () => fs.writeFileSync(fileOf(absent), newer) }), (error) => error.code === 'TRAINER_CHANGED');
    assert.ok(fs.readFileSync(fileOf(absent)).equals(newer));
    const good = root();
    write(good, record.row(), '2026-12-01T10:00:00.000Z');
    assert.throws(() => write(good, record.row(), '2026-12-01T10:01:00.000Z', { beforePublish: () => fs.writeFileSync(fileOf(good), newer) }), (error) => error.code === 'TRAINER_CHANGED');
    assert.ok(fs.readFileSync(fileOf(good)).equals(newer));
    const gone = root();
    write(gone, record.row(), '2026-12-01T10:00:00.000Z');
    assert.throws(() => write(gone, record.row(), '2026-12-01T10:01:00.000Z', { afterRead: () => fs.rmSync(fileOf(gone)) }), (error) => error.code === 'TRAINER_CHANGED');
    assert.equal(fs.existsSync(fileOf(gone)), false);
    // Nothing staged is left, and the record is put in place by a rename (one name).
    assert.deepEqual(fs.readdirSync(good).sort(), [record.file]);
    assert.equal(fs.statSync(fileOf(good)).nlink, 1);
  });

  test(`${record.name}: a record with a second name is neither read nor written; nothing is removed (r3)`, () => {
    const dir = root();
    write(dir, record.row(), '2026-12-01T10:00:00.000Z');
    const before = fs.readFileSync(fileOf(dir));
    const other = path.join(dir, 'backup.json');
    fs.linkSync(fileOf(dir), other);
    assert.equal(read(dir).status, 'unavailable');
    assert.throws(() => write(dir, record.row(), '2026-12-01T10:01:00.000Z'), (error) => error.code === 'TRAINER_UNAVAILABLE');
    assert.deepEqual([fs.existsSync(other), fs.statSync(fileOf(dir)).nlink], [true, 2]);
    assert.ok(fs.readFileSync(fileOf(dir)).equals(before));
  });

  test(`${record.name}: a directory or a link in its place is not read and not written over`, (t) => {
    const dir = root();
    fs.mkdirSync(fileOf(dir));
    assert.equal(read(dir).status, 'unavailable');
    assert.throws(() => write(dir, record.row(), '2026-12-01T10:00:00.000Z'), (error) => error.code === 'TRAINER_UNAVAILABLE');
    const linked = root();
    const target = path.join(path.dirname(linked), 'elsewhere.json');
    fs.writeFileSync(target, JSON.stringify({ schemaVersion: 1, kind: record.kind, createdAt: '2026-12-01T10:00:00.000Z', dropped: 0, lastDroppedAt: null, rows: [] }));
    const before = fs.readFileSync(target);
    try { fs.symlinkSync(target, fileOf(linked)); } catch (error) {
      if (error.code === 'EPERM' || error.code === 'EACCES') { t.diagnostic(`symlink not allowed here (${error.code}); the directory case stands`); return; }
      throw error;
    }
    assert.equal(read(linked).status, 'unavailable');
    assert.throws(() => write(linked, record.row(), '2026-12-01T10:00:00.000Z'), (error) => error.code === 'TRAINER_UNAVAILABLE');
    assert.ok(fs.readFileSync(target).equals(before));
  });
}

test('the two records never touch each other: a row of one kind leaves the other file as it was, or absent', () => {
  const dir = root();
  appendTrainerRow(dir, row(), { at: '2026-12-01T10:00:00.000Z' });
  const kept = fs.readFileSync(path.join(dir, TRAINER_FILE));
  appendTrainerRow(dir, apart(), { at: '2026-12-01T10:01:00.000Z', kind: APART_KIND });
  assert.ok(fs.readFileSync(path.join(dir, TRAINER_FILE)).equals(kept));
  const alone = root();
  appendTrainerRow(alone, apart(), { at: '2026-12-01T10:01:00.000Z', kind: APART_KIND });
  assert.deepEqual(fs.readdirSync(alone), [APART_FILE]);
  for (const kind of ['', 'lab-trainer-flop', 'LAB-TRAINER', null, 1]) {
    assert.throws(() => readTrainerLog(dir, { kind }), (error) => error.code === 'TRAINER_BAD_KIND', String(kind));
    assert.throws(() => appendTrainerRow(dir, row(), { at: '2026-12-01T10:02:00.000Z', kind }), (error) => error.code === 'TRAINER_BAD_KIND', String(kind));
  }
  assert.ok(fs.readFileSync(path.join(dir, TRAINER_FILE)).equals(kept));
});

test('the record kept apart is counted by the rows of its format, a share of hundreds among them', () => {
  const dir = root();
  appendTrainerRow(dir, apart(), { at: '2026-12-01T10:00:00.000Z', kind: APART_KIND });
  appendTrainerRow(dir, apart({ spot: { utility: 'icm', depth: 20, ante: 'bb' }, grade: { gapShare: 0 } }), { at: '2026-12-01T10:01:00.000Z', kind: APART_KIND });
  // Rows its format does not have: of the record compared over time, and a few changed by hand.
  for (const bad of [row(), apart({ spot: { utility: 'prize' } }), apart({ spot: { depth: 0 } }), apart({ spot: { ante: 'button' } }), apart({ question: { street: 'preflop' } }),
    apart({ grade: { gapShare: -1 } }), apart({ answer: { kind: 'limp' } })]) {
    assert.equal(apartRowOk(bad), false, JSON.stringify(bad.spot));
    appendTrainerRow(dir, bad, { at: '2026-12-01T10:02:00.000Z', kind: APART_KIND });
  }
  const got = readTrainerLog(dir, { kind: APART_KIND });
  assert.equal(got.doc.rows.length, 9);
  assert.equal(countApart(got), 2);
  assert.equal(countApart(readTrainerLog(root(), { kind: APART_KIND })), 0);
  assert.equal(apartRowOk(apart({ grade: { gapShare: 866.25 } })), true);
});

// ---- the trends of what is kept apart (#543) -----------------------------------------------------------------------

const NOW = Date.parse('2026-12-02T00:00:00.000Z');
const kept = (rows) => {
  const dir = root();
  for (const one of rows) appendTrainerRow(dir, one, { at: one.at, kind: APART_KIND });
  return readTrainerLog(dir, { kind: APART_KIND });
};
// (The question is asked on the street the spot starts on, unless the case says another.)
const small = (gapShare, over = {}) => apart({ ...over, question: { street: 'flop', ...over.question }, grade: { gapShare, ...over.grade } });
// A tournament spot that starts on the turn: one street of lines before it, a tree of the turn and the river.
const prizeTurn = (gapShare, over = {}) => small(gapShare, { spot: { street: 'turn', lines: [{ street: 'flop', line: 'xx' }], tree: 'light', utility: 'icm', depth: 10, ...over.spot },
  question: { street: 'turn' },
  versions: { tree: normalizeTreeConfig(TREE_PRESETS.light) } });
const custom = { bet: [0.33, 1], raise: [], maxRaises: 0 };
const apartTrends = (read, period = 'all', chart = labChart) => summarizeApart(read, { now: NOW, period, current: { chart } });

test('the flop answers in chips and the tournament answers are summed each by themselves, and neither with the other', () => {
  const said = apartTrends(kept([
    small(0.004),
    small(0.02, { spot: { tree: 'custom' }, versions: { tree: normalizeTreeConfig(custom) } }),
    small(0.04, { spot: { tree: 'light' }, versions: { tree: normalizeTreeConfig(FLOP_TREE_PRESETS.light) } }),
    prizeTurn(2.5),
    small(0.5, { spot: { utility: 'icm' } }),
    // A flop spot asks on its later streets too.
    small(0.03, { question: { street: 'turn' } }),
  ]));
  assert.equal(said.answers, 6);
  const { flop, tournament, retention } = said;
  assert.deepEqual([flop.available, flop.totals.answers, flop.totals.comparable, tournament.totals.answers, tournament.totals.comparable], [true, 4, 4, 2, 2]);
  near(flop.metrics.meanGapShare, (0.004 + 0.02 + 0.04 + 0.03) / 4);
  near(tournament.metrics.meanGapShare, (2.5 + 0.5) / 2);
  const answered = (cells, key) => cells.filter((cell) => cell.answers > 0).map((cell) => [cell[key], cell.answers]);
  assert.deepEqual(answered(flop.byTree, 'tree'), [['minimal', 2], ['light', 1], ['custom', 1]]);
  assert.deepEqual(answered(tournament.byTree, 'tree'), [['minimal', 1], ['light', 1]]);
  assert.deepEqual(flop.byKind.filter((cell) => cell.answers > 0).map((cell) => [cell.street, cell.potType, cell.seat, cell.answers]), [['flop', 'srp', 'ip', 3], ['turn', 'srp', 'ip', 1]]);
  assert.deepEqual(answered(tournament.byKind, 'street'), [['flop', 1], ['turn', 1]]);
  assert.deepEqual([flop.retention.kept, tournament.retention.kept, retention], [4, 2, { dropped: 0, lastDroppedAt: null, skippedRows: 0 }]);
});

test('an answer apart is left out for the same reasons as one of the first record, and its tree is the one it names today', () => {
  const said = apartTrends(kept([
    small(0.004),
    small(0.01, { versions: { rules: '0' } }),
    // The tree a preset's name stands for is not the one the row was solved with.
    small(0.01, { versions: { tree: normalizeTreeConfig(FLOP_TREE_PRESETS.light) } }),
    // A custom tree is its own sizes, under today's rules for the rest of a tree.
    small(0.01, { spot: { tree: 'custom' }, versions: { tree: { ...normalizeTreeConfig(custom), allInThreshold: 0.5 } } }),
    small(0.01, { spot: { edited: [true, false] } }),
    small(0.01, { grade: { comparable: false, reason: 'hand-not-possible', alternatives: null, gapShare: null }, answer: { frequency: null } }),
    small(0.01, { solve: { exploitabilityShare: 5 } }),
    // Sizes no tree can be made of: another tree, and the other rows are summed all the same.
    small(0.01, { spot: { tree: 'custom' }, versions: { tree: { ...normalizeTreeConfig(custom), bet: [100] } } }),
    // A row whose words no question of this build could have: counted as unreadable in its own trends.
    small(0.01, { spot: { tree: 'huge' } }),
    // Not a row of the record kept apart at all: unreadable, and of neither.
    row(),
  ]));
  assert.equal(said.answers, 9);
  assert.deepEqual(said.flop.totals, { answers: 8, comparable: 1, excluded: { otherVersion: 4, edited: 1, incomparable: 1, unconverged: 1 } });
  assert.deepEqual([said.flop.retention.skippedRows, said.tournament.totals.answers, said.retention.skippedRows], [1, 0, 1]);
});

test('the period is of the answers, and what the file cut off is said of the file', () => {
  const dir = root();
  const limits = { ...TRAINER_LIMITS, rows: 2 };
  for (const one of [small(0.1), small(0.2, { at: '2026-10-01T10:00:00.000Z' }), prizeTurn(0.3)]) appendTrainerRow(dir, one, { at: '2026-12-01T10:05:00.000Z', kind: APART_KIND, limits });
  const read = readTrainerLog(dir, { kind: APART_KIND, limits });
  const week = apartTrends(read, '7d');
  assert.deepEqual([week.flop.totals.answers, week.flop.retention.kept, week.tournament.totals.answers], [0, 1, 1]);
  assert.equal(apartTrends(read, 'all').flop.totals.answers, 1);
  assert.deepEqual(week.retention, { dropped: 1, lastDroppedAt: '2026-12-01T10:00:00.000Z', skippedRows: 0 });
  assert.deepEqual([week.flop.retention.dropped, week.tournament.retention.dropped], [0, 0]);
});

test('nothing is said of a record that is not there or holds no answer; one that cannot be read says why; charts that cannot be, too', () => {
  assert.equal(apartTrends({ status: 'absent' }), null);
  assert.equal(apartTrends(kept([row()])), null);
  for (const status of ['corrupt', 'newer', 'unavailable']) assert.deepEqual(apartTrends({ status }), { unavailable: status });
  const said = apartTrends(kept([small(0.1), prizeTurn(0.2)]), 'all', () => { throw new Error('no chart'); });
  assert.deepEqual([said.answers, said.flop, said.tournament], [2, { available: false, reason: 'charts' }, { available: false, reason: 'charts' }]);
});

// ---- main's record, as main reads and writes it -------------------------------------------------------------------

/** main's tools/lab-trainer-log.js, its imports resolved in this build (their APIs are main's: unchanged here). */
async function mainLog() {
  const source = execFileSync('git', ['show', `${MAIN}:tools/lab-trainer-log.js`], { cwd: ROOT, encoding: 'utf8', windowsHide: true });
  assert.ok(!source.includes('lab-trainer-flop-icm'), 'main knows no record kept apart');
  const tag = `?main=${MAIN}`;
  const hook = `let source; export async function initialize(data) { source = data.source; }
export async function load(url, context, nextLoad) { if (url.endsWith(${JSON.stringify(tag)})) return { format: 'module', source, shortCircuit: true }; return nextLoad(url, context); }`;
  module.register(`data:text/javascript,${encodeURIComponent(hook)}`, { data: { source } });
  const loaded = await import(new URL(`../tools/lab-trainer-log.js${tag}`, import.meta.url).href);
  assert.equal(typeof loaded.appendTrainerRow, 'function');
  return loaded;
}

test('the record compared over time is main\'s, byte for byte, with rows kept apart beside it: main writes the same bytes, reads the same rows and sums up the same trends, at both of its bounds', async () => {
  const main = await mainLog();
  // The old module is main's: it has no kind (a kind it is given changes nothing of what it writes).
  assert.equal(Object.hasOwn(main, 'APART_KIND'), false);
  const times = Array.from({ length: 7 }, (_, k) => new Date(Date.parse('2026-12-01T10:00:00.000Z') + k * 3_600_000).toISOString());
  const one = Buffer.byteLength(JSON.stringify(row()));
  for (const [label, limits] of [['rows', { ...TRAINER_LIMITS, rows: 4 }], ['bytes', { ...TRAINER_LIMITS, bytes: one * 3 + 400 }]]) {
    const mine = root();
    const theirs = root();
    for (const [k, time] of times.entries()) {
      const next = row({ at: time, question: { depth: k }, grade: { gapShare: 0.001 * (k + 1) } });
      const written = appendTrainerRow(mine, next, { at: time, limits });
      // Between two of its rows, one kept apart (as a flop question's answer would be).
      appendTrainerRow(mine, apart({ at: time }), { at: time, limits, kind: APART_KIND });
      const old = main.appendTrainerRow(theirs, next, { at: time, limits });
      assert.deepEqual([written.rows, written.dropped, written.cut], [old.rows, old.dropped, old.cut], `${label} ${k}`);
      assert.ok(fs.readFileSync(path.join(mine, TRAINER_FILE)).equals(fs.readFileSync(path.join(theirs, TRAINER_FILE))), `${label} ${k}: the same bytes`);
    }
    const dropped = readTrainerLog(mine, { limits }).doc.dropped;
    assert.ok(dropped > 0, `${label}: past the bound (${dropped} dropped)`);
    assert.deepEqual(main.readTrainerLog(mine, { limits }), main.readTrainerLog(theirs, { limits }));
    for (const period of ['7d', '30d', 'all']) {
      const now = Date.parse('2026-12-02T12:00:00.000Z');
      const theirsSays = main.summarizeTrainer(main.readTrainerLog(theirs, { limits }), { now, period, current });
      assert.deepEqual(main.summarizeTrainer(main.readTrainerLog(mine, { limits }), { now, period, current }), theirsSays, `${label} ${period}: main sums up the same`);
      assert.deepEqual(summarizeTrainer(readTrainerLog(mine, { limits }), { now, period, current }), theirsSays, `${label} ${period}: so does this build`);
      assert.ok(theirsSays.retention.dropped > 0);
    }
    // The file kept apart is the new build's alone: main never reads or writes it.
    assert.ok(fs.existsSync(path.join(mine, APART_FILE)));
    assert.equal(fs.existsSync(path.join(theirs, APART_FILE)), false);
  }
});

test('an older study service never makes the record kept apart: main\'s code names no such file, and its writes leave one there as it was', async () => {
  const main = await mainLog();
  // (git grep finds nothing: it says so with status 1.)
  let named;
  try { named = execFileSync('git', ['grep', '-l', '-F', 'lab-trainer-flop-icm', MAIN, '--', 'tools', 'server', 'training', 'shared'], { cwd: ROOT, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (error) {
    if (error.status !== 1 || error.stdout !== '') throw error;
    named = '';
  }
  assert.equal(named, '');
  // (and the same search finds what this build names: the search is not empty by itself.)
  assert.ok(execFileSync('git', ['grep', '-l', '-F', 'lab-trainer-flop-icm', '--', 'tools'], { cwd: ROOT, encoding: 'utf8', windowsHide: true }).includes('lab-trainer-log.js'));
  const dir = root();
  appendTrainerRow(dir, apart(), { at: '2026-12-01T10:00:00.000Z', kind: APART_KIND });
  const kept = fs.readFileSync(path.join(dir, APART_FILE));
  main.appendTrainerRow(dir, row(), { at: '2026-12-01T10:01:00.000Z' });
  main.summarizeTrainer(main.readTrainerLog(dir), { now: Date.parse('2026-12-02T00:00:00.000Z'), period: 'all', current });
  assert.ok(fs.readFileSync(path.join(dir, APART_FILE)).equals(kept));
  assert.deepEqual(fs.readdirSync(dir).sort(), [APART_FILE, TRAINER_FILE].sort());
});
