// #363: the solver lab's trainer record (tools/lab-trainer-log.js) — the file, a row, how a row is counted, and the
// trends. The record is a tally of the lab's own: these tests also hold that only the lab service reads or writes it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { LAB_TRAINER_RULES, TRAINER_FILE, TRAINER_LIMITS, TRAINER_PERIODS, TRAINER_ACTION_LIMIT, TRAINER_SCHEMA_VERSION,
  appendTrainerRow, classifyRow, readTrainerLog, summarizeTrainer, trainerRow } from '../tools/lab-trainer-log.js';
import { labChart } from '../tools/drill-cli.js';
import { COACH_RANGE_METHOD } from '../training/ranges/coach-estimate.js';
import { TREE_PRESETS } from '../training/solver/presets.js';
import { situationKeys } from '../training/solver/preflop.js';
import { normalizeTreeConfig } from '../training/solver/tree.js';
import { CONVERGED_SHARE, DISPLAY_BANDS } from '../training/solver/solution.js';
import { classOfCards } from '../shared/poker-eval.js';

// The local date (of the zone the test runs in) of an instant, as the service writes dates.
const localDay = (iso) => { const d = new Date(iso); return `${String(d.getFullYear()).padStart(4, '0')}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };

const root = () => { const dir = path.join(createOwnedTempDir('lab-trainer'), '.training'); fs.mkdirSync(dir); return dir; };
const file = (dir) => path.join(dir, TRAINER_FILE);
const current = { chart: labChart };
const chartsOf = (keys) => keys.map((spotKey) => { const { id, version, contentSha256 } = labChart(spotKey).source; return { spotKey, id, version, contentSha256 }; });

// A row the trainer could have written under these rules: a 6-handed single-raised pot, BTN's open called by BB,
// solved on the river; BTN (in position, side 1) answered with a bet.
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
  for (const [key, value] of Object.entries(over)) out[key] = typeof value === 'function' ? value(out[key], out) : (value && typeof value === 'object' && !Array.isArray(value) ? { ...out[key], ...value } : value);
  return out;
}
const at = (iso) => ({ at: iso });

// ---- the file ------------------------------------------------------------------------------------------------------

test('#363 the file: made by the first row, rows added at the end, read back as they were written', () => {
  const dir = root();
  assert.deepEqual(readTrainerLog(dir), { status: 'absent' });
  const first = appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  assert.deepEqual([first.rows, first.dropped, first.cut], [1, 0, 0]);
  appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  const read = readTrainerLog(dir);
  assert.equal(read.status, 'ok');
  assert.deepEqual(Object.keys(read.doc), ['schemaVersion', 'kind', 'createdAt', 'dropped', 'lastDroppedAt', 'rows']);
  assert.deepEqual([read.doc.schemaVersion, read.doc.kind, read.doc.createdAt, read.doc.dropped, read.doc.lastDroppedAt], [TRAINER_SCHEMA_VERSION, 'lab-trainer', '2026-12-01T10:00:00.000Z', 0, null]);
  assert.deepEqual(read.doc.rows, [row(), row({ at: '2026-12-01T10:01:00.000Z' })]);
  assert.throws(() => appendTrainerRow(dir, row(), at('yesterday')), (error) => error.code === 'TRAINER_BAD_TIME');
  assert.deepEqual(TRAINER_LIMITS, { rows: 2000, bytes: 2 * 1024 * 1024, readBytes: 4 * 1024 * 1024 });
});

test('#363 the bounds: the oldest rows go all at once, the new row always stays, in arrival order whatever the clock says', () => {
  // By rows.
  const dir = root();
  const limits = { ...TRAINER_LIMITS, rows: 3 };
  const times = ['2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z', '2026-12-01T10:02:00.000Z', '2026-12-01T09:00:00.000Z', '2026-12-01T10:04:00.000Z'];
  for (const [k, time] of times.entries()) {
    const written = appendTrainerRow(dir, row({ at: time, question: { depth: k } }), { at: time, limits });
    assert.equal(written.rows, Math.min(k + 1, 3));
  }
  const read = readTrainerLog(dir, { limits });
  assert.deepEqual(read.doc.rows.map((each) => each.question.depth), [2, 3, 4], 'arrival order, the newest last (a clock set back moves nothing)');
  assert.deepEqual([read.doc.dropped, read.doc.lastDroppedAt], [2, '2026-12-01T10:01:00.000Z'], 'the last row dropped in arrival order');
  const summary = summarizeTrainer(read, { now: Date.parse('2026-12-01T12:00:00.000Z'), period: 'all', current });
  assert.deepEqual(summary.retention, { kept: 3, dropped: 2, lastDroppedAt: '2026-12-01T10:01:00.000Z', oldestKeptAt: '2026-12-01T09:00:00.000Z', oldestKeptDate: localDay('2026-12-01T09:00:00.000Z'), skippedRows: 0 });
  // By bytes: a bound smaller than two rows keeps only the new one, however large it is.
  const small = root();
  const one = Buffer.byteLength(JSON.stringify(row()));
  const tight = { ...TRAINER_LIMITS, bytes: one + 200 };
  appendTrainerRow(small, row(), { at: '2026-12-01T10:00:00.000Z', limits: tight });
  const written = appendTrainerRow(small, row({ question: { depth: 9 } }), { at: '2026-12-01T10:01:00.000Z', limits: tight });
  assert.deepEqual([written.rows, written.dropped, written.cut], [1, 1, 1]);
  assert.ok(fs.statSync(file(small)).size <= tight.bytes);
  assert.deepEqual(readTrainerLog(small).doc.rows.map((each) => each.question.depth), [9]);
  const lone = root();
  const alone = appendTrainerRow(lone, row(), { at: '2026-12-01T10:00:00.000Z', limits: { ...TRAINER_LIMITS, bytes: 10 } });
  assert.deepEqual([alone.rows, alone.dropped], [1, 0], 'the new row stays even past the bound');
});

test('#363 reading, five ways; a newer or unreadable file is never written over; a corrupt one is kept aside first', () => {
  // Newer (small, and past the read bound): read as such, never written over.
  for (const size of [0, TRAINER_LIMITS.readBytes + 10]) {
    const dir = root();
    const bytes = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: [], pad: 'x'.repeat(size) }));
    fs.writeFileSync(file(dir), bytes);
    assert.equal(readTrainerLog(dir).status, size ? 'unavailable' : 'newer');
    assert.throws(() => appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z')), (error) => error.code === (size ? 'TRAINER_UNAVAILABLE' : 'TRAINER_NEWER'));
    assert.ok(fs.readFileSync(file(dir)).equals(bytes), 'byte for byte as it was');
    assert.deepEqual(summarizeTrainer(readTrainerLog(dir), { now: Date.now(), period: 'all', current }), { available: false, reason: size ? 'unavailable' : 'newer' });
  }
  // Corrupt: not JSON, or not this shape.
  for (const bytes of [Buffer.from('{"schemaVersion":1,'), Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'lab-trainer', rows: {} }))]) {
    const dir = root();
    fs.writeFileSync(file(dir), bytes);
    assert.equal(readTrainerLog(dir).status, 'corrupt');
    assert.deepEqual(summarizeTrainer(readTrainerLog(dir), { now: Date.now(), period: 'all', current }), { available: false, reason: 'corrupt' });
    assert.ok(fs.readFileSync(file(dir)).equals(bytes), 'reading and summing up change nothing');
    // Kept aside byte for byte (a name Windows can write), then a new record is started.
    appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
    const kept = path.join(dir, 'lab-trainer.corrupt-2026-12-01T10-00-00-000Z.json');
    assert.ok(fs.readFileSync(kept).equals(bytes));
    assert.deepEqual(readTrainerLog(dir).doc.rows, [row()]);
    // Damaged again in the same millisecond: the name is taken, so nothing is written (never over a kept file).
    fs.writeFileSync(file(dir), bytes);
    assert.throws(() => appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z')), (error) => error.code === 'TRAINER_PRESERVE_FAILED');
    assert.ok(fs.readFileSync(file(dir)).equals(bytes));
  }
  // Absent: nothing to count.
  const empty = summarizeTrainer(readTrainerLog(root()), { now: Date.now(), period: '7d', current });
  assert.deepEqual([empty.available, empty.totals.answers, empty.metrics.meanGapShare, empty.retention.kept], [true, 0, null, 0]);
  // A summary of a good file changes nothing either.
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const before = fs.readFileSync(file(dir));
  const mtime = fs.statSync(file(dir)).mtimeMs;
  summarizeTrainer(readTrainerLog(dir), { now: Date.now(), period: 'all', current });
  assert.ok(fs.readFileSync(file(dir)).equals(before));
  assert.equal(fs.statSync(file(dir)).mtimeMs, mtime);
  assert.throws(() => summarizeTrainer(readTrainerLog(dir), { now: Date.now(), period: '90d', current }), (error) => error.code === 'LAB_SPEC_INVALID');
  assert.deepEqual(TRAINER_PERIODS, ['7d', '30d', 'all']);
});

test('#363 a damaged byte is damage: strict UTF-8, and the bytes found corrupt are the bytes kept', () => {
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const good = fs.readFileSync(file(dir));
  // One byte inside a quoted field turned into 0xff: still JSON once read loosely, not UTF-8.
  const damaged = Buffer.from(good);
  damaged[good.indexOf(Buffer.from('"BTN"')) + 1] = 0xff;
  fs.writeFileSync(file(dir), damaged);
  assert.deepEqual(readTrainerLog(dir), { status: 'corrupt', code: 'BAD_JSON' });
  appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  assert.ok(fs.readFileSync(path.join(dir, 'lab-trainer.corrupt-2026-12-01T10-01-00-000Z.json')).equals(damaged), 'kept as found, 0xff and all');
  assert.deepEqual(readTrainerLog(dir).doc.rows, [row({ at: '2026-12-01T10:01:00.000Z' })]);
});

test('#363 a file that changes between the read and the write is never written over: absent, good or corrupt', () => {
  const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: ['restored'] }));
  // Absent when read; a file put there before the row is published (create-only).
  const absent = root();
  assert.throws(() => appendTrainerRow(absent, row(), { at: '2026-12-01T10:00:00.000Z', beforePublish: () => fs.writeFileSync(file(absent), newer) }),
    (error) => error.code === 'TRAINER_CHANGED');
  assert.ok(fs.readFileSync(file(absent)).equals(newer));
  // Good when read; replaced (a restore of a newer build's file) before the row is published.
  const good = root();
  appendTrainerRow(good, row(), at('2026-12-01T10:00:00.000Z'));
  assert.throws(() => appendTrainerRow(good, row(), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => fs.writeFileSync(file(good), newer) }),
    (error) => error.code === 'TRAINER_CHANGED');
  assert.ok(fs.readFileSync(file(good)).equals(newer));
  // Good when read, then removed: nothing is made in its place.
  const gone = root();
  appendTrainerRow(gone, row(), at('2026-12-01T10:00:00.000Z'));
  assert.throws(() => appendTrainerRow(gone, row(), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => fs.rmSync(file(gone)) }),
    (error) => error.code === 'TRAINER_CHANGED');
  assert.equal(fs.existsSync(file(gone)), false);
  // Corrupt when read: those bytes are kept aside; the file put there since is left as it is.
  const corrupt = root();
  const broken = Buffer.from('{"schemaVersion":1,');
  fs.writeFileSync(file(corrupt), broken);
  assert.throws(() => appendTrainerRow(corrupt, row(), { at: '2026-12-01T10:02:00.000Z', beforePublish: () => fs.writeFileSync(file(corrupt), newer) }),
    (error) => error.code === 'TRAINER_CHANGED');
  assert.ok(fs.readFileSync(path.join(corrupt, 'lab-trainer.corrupt-2026-12-01T10-02-00-000Z.json')).equals(broken));
  assert.ok(fs.readFileSync(file(corrupt)).equals(newer));
  // Unchanged: written as usual (the control).
  const control = root();
  appendTrainerRow(control, row(), at('2026-12-01T10:00:00.000Z'));
  let called = 0;
  appendTrainerRow(control, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => { called += 1; } });
  assert.deepEqual([called, readTrainerLog(control).doc.rows.length], [1, 2]);
});

test('#363 a directory or a link in the file\'s place is not read and not written over', (t) => {
  const dir = root();
  fs.mkdirSync(file(dir));
  assert.equal(readTrainerLog(dir).status, 'unavailable');
  assert.throws(() => appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z')), (error) => error.code === 'TRAINER_UNAVAILABLE');
  assert.ok(fs.statSync(file(dir)).isDirectory());
  const linked = root();
  const target = path.join(path.dirname(linked), 'elsewhere.json');
  fs.writeFileSync(target, JSON.stringify({ schemaVersion: 1, kind: 'lab-trainer', createdAt: '2026-12-01T10:00:00.000Z', dropped: 0, lastDroppedAt: null, rows: [] }));
  const before = fs.readFileSync(target);
  try { fs.symlinkSync(target, file(linked)); } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') { t.diagnostic(`symlink not allowed here (${error.code}); the directory case stands`); return; }
    throw error;
  }
  assert.equal(readTrainerLog(linked).status, 'unavailable');
  assert.throws(() => appendTrainerRow(linked, row(), at('2026-12-01T10:00:00.000Z')), (error) => error.code === 'TRAINER_UNAVAILABLE');
  assert.ok(fs.readFileSync(target).equals(before));
  assert.ok(fs.lstatSync(file(linked)).isSymbolicLink());
});

test('#363 the last row dropped is the last with a time: rows without one are passed over', () => {
  const dir = root();
  const limits = { ...TRAINER_LIMITS, rows: 2 };
  // A file whose first rows (malformed, kept as they are) have no usable time.
  const doc = { schemaVersion: 1, kind: 'lab-trainer', createdAt: '2026-12-01T09:00:00.000Z', dropped: 3, lastDroppedAt: '2026-11-30T10:00:00.000Z',
    rows: [row({ at: '2026-12-01T09:30:00.000Z' }), { at: 'bad-date' }, { at: 7 }, row({ at: '2026-12-01T09:50:00.000Z' })] };
  fs.writeFileSync(file(dir), JSON.stringify(doc));
  appendTrainerRow(dir, row({ at: '2026-12-01T10:00:00.000Z' }), { at: '2026-12-01T10:00:00.000Z', limits });
  const read = readTrainerLog(dir, { limits }).doc;
  assert.deepEqual([read.dropped, read.lastDroppedAt, read.rows.map((each) => each.at)], [6, '2026-12-01T09:30:00.000Z', ['2026-12-01T09:50:00.000Z', '2026-12-01T10:00:00.000Z']]);
  // None of the rows dropped has a time: what the file said before stands.
  const plainDir = root();
  fs.writeFileSync(file(plainDir), JSON.stringify({ ...doc, rows: [{ at: 'bad-date' }, row({ at: '2026-12-01T09:50:00.000Z' })] }));
  appendTrainerRow(plainDir, row({ at: '2026-12-01T10:00:00.000Z' }), { at: '2026-12-01T10:00:00.000Z', limits });
  assert.equal(readTrainerLog(plainDir, { limits }).doc.lastDroppedAt, '2026-11-30T10:00:00.000Z');
});

// ---- a row ---------------------------------------------------------------------------------------------------------

test('#363 a row is an allow-listed projection: the spot\'s kind, its versions, the question\'s own hand and the grade, with the unrounded gap', () => {
  const keys = situationKeys({ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB' });
  const entry = {
    spec: { street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 5.5, stack: 97.5, ranges: [{ AA: 1 }, { KK: 1 }], tree: normalizeTreeConfig(TREE_PRESETS.standard) },
    context: { origin: 'preset', seated: 6, potType: 'srp', opener: 'BTN', positions: ['BB', 'BTN'], tree: 'standard', lines: [{ street: 'flop', line: 'xx', extra: 1 }, { street: 'turn', line: 'bet33-call' }], ranges: { projection: [] } },
    spotKeys: keys,
  };
  const grade = { comparable: true, action: 1, frequency: 0.4, outside: false, alternatives: 3, gapShare: 0.0101, exact: { gapShare: 0.010_049 },
    node: { actions: [{ kind: 'check' }, { kind: 'bet' }, { kind: 'allin' }], hand: { freq: [0.6, 0.4, 0] }, strategy: 'never stored' } };
  const made = trainerRow({ at: '2026-12-01T10:00:00.000Z', entry, question: { street: 'river', side: 1, hand: ['As', 'Kd'], depth: 0, path: [0] }, grade,
    status: { exploitabilityShare: 0.002, iteration: 300, running: false }, chartOf: labChart });
  assert.deepEqual(made, row({ grade: { gapShare: 0.010_049 } }), 'exactly the allow-listed keys (no strategy, no range, no other hand)');
  assert.equal(classifyRow(made, current), 'comparable');
  // Not comparable: the reason only; no frequency, alternatives or gap. An edited side is said as such.
  const incomparable = trainerRow({ at: '2026-12-01T10:00:00.000Z', entry: { ...entry, context: { ...entry.context, edited: [true, false] } }, question: { street: 'river', side: 0, hand: ['Qh', 'Qd'], depth: 2 },
    grade: { comparable: false, reason: 'action-not-supported', action: 0, outside: false, frequency: 0.2, alternatives: 3, exact: { gapShare: 0.3 }, node: { actions: [{ kind: 'fold' }] } },
    status: { exploitabilityShare: 0.004, iteration: 120 }, chartOf: labChart });
  assert.deepEqual([incomparable.spot.edited, incomparable.answer, incomparable.grade, incomparable.question.inPosition, incomparable.question.position],
    [[true, false], { action: 0, kind: 'fold', frequency: null }, { comparable: false, reason: 'action-not-supported', outside: false, alternatives: null, gapShare: null }, false, 'BB']);
  assert.equal(classifyRow(incomparable, current), 'edited');
});

// ---- how a row is counted --------------------------------------------------------------------------------------------

test('#363 a row these rules could not have written is skipped and counted as such, next to good ones', () => {
  const threeBet = row({ spot: { potType: '3bp', opener: 'CO', positions: ['CO', 'BTN'] }, question: { position: 'BTN' },
    versions: { charts: chartsOf(situationKeys({ seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN' })) } });
  assert.equal(classifyRow(threeBet, current), 'comparable', 'the 3-bet control');
  const bad = {
    'no charts': row({ versions: { charts: [] } }),
    'a 3-bet row with its second key twice': row({ ...threeBet, versions: { ...threeBet.versions, charts: [threeBet.versions.charts[0], threeBet.versions.charts[1], threeBet.versions.charts[1]] } }),
    'one edited flag': row({ spot: { edited: [false] } }),
    'side 0 in position': row({ question: { side: 0, position: 'BB', inPosition: true } }),
    'comparable with a reason': row({ grade: { reason: 'action-not-supported' } }),
    'a huge gap': row({ grade: { gapShare: 1e308 } }),
    'a date that does not exist': row({ at: '2026-02-30T10:00:00.000Z' }),
    'not a date': row({ at: 'bad-date' }),
    'positions the wrong way round': row({ spot: { positions: ['BTN', 'BB'] }, question: { side: 0, position: 'BTN', inPosition: false } }),
    'two-handed': row({ spot: { seated: 2, opener: 'SB', positions: ['BB', 'SB'] }, question: { position: 'SB' }, versions: { charts: chartsOf(situationKeys({ seated: 2, potType: 'srp', opener: 'SB', defender: 'BB' }) ?? []) } }),
    'comparable without a frequency': row({ answer: { frequency: null } }),
    'not comparable with a frequency': row({ answer: { frequency: 0.2 }, grade: { comparable: false, reason: 'action-not-supported', alternatives: null, gapShare: null } }),
    'a hand outside the ranges': row({ grade: { outside: true } }),
    'an action past what a node offers': row({ answer: { action: TRAINER_ACTION_LIMIT } }),
    'an action past what this tree\'s nodes offer': row({ spot: { tree: 'light' }, versions: { tree: normalizeTreeConfig(TREE_PRESETS.light) }, answer: { action: 4 }, grade: { alternatives: 2 } }),
    'more alternatives than this tree\'s nodes offer': row({ spot: { tree: 'light' }, versions: { tree: normalizeTreeConfig(TREE_PRESETS.light) }, grade: { alternatives: 5 } }),
    'a tree setting of the wrong type': row({ versions: { tree: { bet: 'bad-type' } } }),
    'a tree with a key of its own': row({ versions: { tree: { invalidKey: 'x' } } }),
    'a tree with no bet size': row({ versions: { tree: { ...normalizeTreeConfig(TREE_PRESETS.standard), bet: [] } } }),
    'a river solve with no turn line': row({ spot: { lines: [{ street: 'flop', line: 'xx' }] } }),
    'a flop solve': row({ spot: { street: 'flop', lines: [] }, question: { street: 'flop' } }),
    'a class that is not the hand\'s': row({ question: { cls: 'AA' } }),
    'rules that are not a string': row({ versions: { rules: 1 } }),
    'empty rules': row({ versions: { rules: '' } }),
    'one alternative with a gap': row({ grade: { alternatives: 1, gapShare: 0.01 } }),
    'a key too many': row({ extra: true }),
    'a turn solve with a flop question': row({ spot: { street: 'turn', lines: [{ street: 'flop', line: 'xx' }] }, question: { street: 'flop' } }),
    'an unknown line': row({ spot: { lines: [{ street: 'flop', line: 'xx' }, { street: 'turn', line: 'bet50-call' }] } }),
  };
  for (const [what, each] of Object.entries(bad)) assert.equal(classifyRow(each, current), 'skip', what);
  // Rows of other rules are not judged by this build's words at all (a line name may have been retired): no chart
  // is looked up for them, and they count as another version.
  let looked = 0;
  const counting = { chart: (key) => { looked += 1; return labChart(key); } };
  assert.equal(classifyRow(row({ versions: { rules: '0' }, spot: { lines: [{ street: 'flop', line: 'xx' }, { street: 'turn', line: 'retired-line' }] } }), counting), 'otherVersion');
  assert.equal(looked, 0);
  // But the format is the format whatever the rules: a malformed tree or no line before the street is skipped.
  for (const malformed of [row({ versions: { rules: '0', tree: { bet: 'bad-type' } } }), row({ versions: { rules: '0' }, spot: { lines: [] } })]) assert.equal(classifyRow(malformed, counting), 'skip');
  assert.equal(looked, 0);
  // An action is an index in its node's menu, which may hold actions the solve does not support: a real answer can
  // have an index as large as (or larger than) the count of supported actions.
  assert.equal(classifyRow(row({ answer: { action: 2, kind: 'bet' }, grade: { alternatives: 2 } }), current), 'comparable');
  assert.equal(classifyRow(row({ spot: { tree: 'big' }, versions: { tree: normalizeTreeConfig(TREE_PRESETS.big) }, answer: { action: 3 }, grade: { alternatives: 3 } }), current), 'comparable');
  assert.equal(classifyRow(row({ spot: { tree: 'big' }, versions: { tree: normalizeTreeConfig(TREE_PRESETS.big) }, answer: { action: 4 }, grade: { alternatives: 5 } }), current), 'comparable');
  // What is fine: a turn solve's river question, a legitimate flop line, a defaults-only edit (not edited).
  assert.equal(classifyRow(row({ spot: { street: 'turn', lines: [{ street: 'flop', line: 'bet75-call' }] } }), current), 'comparable');
  // Summed next to good ones: the totals, the in/out-of-position split and the close share are exact.
  const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: '2026-12-01T00:00:00.000Z', dropped: 0, lastDroppedAt: null,
    rows: [row(), threeBet, row({ question: { side: 0, position: 'BB', inPosition: false }, grade: { gapShare: 0.02 } }), ...Object.values(bad)] } };
  const summary = summarizeTrainer(read, { now: Date.parse('2026-12-01T12:00:00.000Z'), period: 'all', current });
  assert.deepEqual([summary.totals.answers, summary.totals.comparable, summary.retention.skippedRows, summary.retention.kept], [3, 3, Object.keys(bad).length, 3 + Object.keys(bad).length]);
  const kind = (street, potType, seat) => summary.byKind.find((each) => each.street === street && each.potType === potType && each.seat === seat);
  assert.deepEqual([kind('river', 'srp', 'ip').comparable, kind('river', 'srp', 'oop').comparable, kind('river', '3bp', 'ip').comparable], [1, 1, 1]);
  assert.deepEqual([summary.metrics.answers, summary.metrics.closeShare, summary.metrics.bands], [3, 2 / 3, { close: 2, clear: 1, wide: 0 }]);
});

test('#363 each answer is left out for one reason only, in order: another version, an edited range, not comparable, not converged', () => {
  const otherChart = { chart: (key) => ({ source: { ...labChart(key).source, contentSha256: 'f'.repeat(64) } }) };
  // Another version: the chart's content, the method, the tree's settings now — before anything else.
  assert.equal(classifyRow(row({ spot: { edited: [true, true] }, grade: { comparable: false, reason: 'line-not-reached', alternatives: null, gapShare: null }, answer: { frequency: null } }), otherChart), 'otherVersion');
  assert.equal(classifyRow(row({ versions: { method: { id: COACH_RANGE_METHOD.id, version: COACH_RANGE_METHOD.version + 1 } } }), current), 'otherVersion');
  assert.equal(classifyRow(row({ versions: { tree: { ...normalizeTreeConfig(TREE_PRESETS.standard), bet: [0.5] } } }), current), 'otherVersion');
  assert.equal(classifyRow(row(), { chart: () => null }), 'otherVersion', 'a chart that is gone');
  // Then an edited range, then not comparable (one alternative counts as not comparable), then not converged.
  assert.equal(classifyRow(row({ spot: { edited: [false, true] }, solve: { exploitabilityShare: 0.9 } }), current), 'edited');
  assert.equal(classifyRow(row({ grade: { alternatives: 1, gapShare: 0 }, solve: { exploitabilityShare: 0.9 } }), current), 'incomparable');
  assert.equal(classifyRow(row({ solve: { exploitabilityShare: CONVERGED_SHARE + 0.0001 } }), current), 'unconverged');
  assert.equal(classifyRow(row({ solve: { exploitabilityShare: CONVERGED_SHARE } }), current), 'comparable');
});

// ---- the trends ------------------------------------------------------------------------------------------------------

test('#363 the trends: local days, the period\'s bounds, the fixed tables, totals that add up, nothing to divide by gives null', () => {
  const local = (y, m, d, h = 12, min = 0) => new Date(y, m - 1, d, h, min).toISOString();
  const now = new Date(2026, 11, 10, 9, 0).getTime();
  const rows = [
    row({ at: local(2026, 12, 10, 0, 1), grade: { gapShare: DISPLAY_BANDS.close } }),                 // today, just after midnight: close (the bound is ≤)
    row({ at: local(2026, 12, 4, 0, 0), grade: { gapShare: DISPLAY_BANDS.clear } }),                  // six days back, at midnight: inside 7d, clear
    row({ at: local(2026, 12, 3, 23, 59), grade: { gapShare: 0.2 } }),                                // seven days back: outside 7d, wide
    row({ at: local(2026, 11, 11, 12), spot: { tree: 'light' }, versions: { tree: normalizeTreeConfig(TREE_PRESETS.light) } }), // the 30th day back
    row({ at: local(2026, 11, 10, 12) }),                                                             // 31 days back: only in `all`
    row({ at: local(2026, 12, 9), versions: { rules: '0' } }),                                        // other rules: counted, not compared
    row({ at: local(2026, 12, 9), spot: { edited: [true, false] } }),
    row({ at: local(2026, 12, 9), solve: { exploitabilityShare: 0.02 } }),
    row({ at: local(2026, 12, 9), answer: { frequency: null }, grade: { comparable: false, reason: 'hand-not-possible', alternatives: null, gapShare: null } }),
  ];
  const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: rows[4].at, dropped: 4, lastDroppedAt: local(2026, 11, 1), rows } };
  const week = summarizeTrainer(read, { now, period: '7d', current });
  assert.deepEqual(week.totals, { answers: 6, comparable: 2, excluded: { otherVersion: 1, edited: 1, incomparable: 1, unconverged: 1 } });
  assert.equal(week.byDay.length, 7);
  assert.deepEqual([week.byDay[0].date, week.byDay[6].date], ['2026-12-04', '2026-12-10']);
  assert.deepEqual(week.byDay.map((day) => day.answers), [1, 0, 0, 0, 0, 4, 1]);
  assert.equal(week.byDay[1].meanGapShare, null, 'an empty day has no figures');
  assert.deepEqual([week.metrics.answers, week.metrics.meanGapShare, week.metrics.closeShare, week.metrics.bands], [2, (DISPLAY_BANDS.close + DISPLAY_BANDS.clear) / 2, 0.5, { close: 1, clear: 1, wide: 0 }]);
  // The kinds and the trees count rows of these rules only; the other-rules row is in its day and in the totals.
  assert.equal(week.byKind.length, 8);
  assert.equal(week.byKind.reduce((sum, each) => sum + each.answers, 0), 5);
  assert.deepEqual(week.byTree.map((each) => [each.tree, each.answers]), [['light', 0], ['standard', 5], ['big', 0]]);
  const month = summarizeTrainer(read, { now, period: '30d', current });
  assert.deepEqual([month.byDay.length, month.byDay[0].date, month.totals.answers], [30, '2026-11-11', 8]);
  assert.deepEqual(month.byTree.map((each) => [each.tree, each.answers]), [['light', 1], ['standard', 6], ['big', 0]]);
  const all = summarizeTrainer(read, { now, period: 'all', current });
  assert.deepEqual([all.byDay.length, all.totals.answers, all.byDay.reduce((sum, day) => sum + day.answers, 0)], [30, 9, 8], 'everything kept; the day table is still thirty days');
  assert.deepEqual(all.retention, { kept: 9, dropped: 4, lastDroppedAt: local(2026, 11, 1), oldestKeptAt: rows[4].at, oldestKeptDate: localDay(rows[4].at), skippedRows: 0 });
  // Totals add up: answers = comparable + every reason.
  for (const summary of [week, month, all]) {
    const { answers, comparable, excluded } = summary.totals;
    assert.equal(answers, comparable + Object.values(excluded).reduce((a, b) => a + b, 0));
  }
});

test('#363 a clock set back: `all` is everything kept, the other periods their days, and nothing breaks the day table', () => {
  const local = (y, m, d, h = 12) => new Date(y, m - 1, d, h).toISOString();
  const rows = [row({ at: local(2026, 12, 10) }), row({ at: local(2026, 12, 7) })];
  const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: rows[0].at, dropped: 0, lastDroppedAt: null, rows } };
  const now = new Date(2026, 11, 8, 9).getTime();
  const all = summarizeTrainer(read, { now, period: 'all', current });
  assert.deepEqual([all.totals.answers, all.metrics.answers, all.retention.kept, all.byDay.reduce((sum, day) => sum + day.answers, 0)], [2, 2, 2, 1]);
  assert.equal(all.byKind.reduce((sum, each) => sum + each.answers, 0), 2);
  for (const period of ['7d', '30d']) assert.equal(summarizeTrainer(read, { now, period, current }).totals.answers, 1, period);
});

test('#363 a day whose midnight is skipped (a clock change at 00:00) still starts the period: no answer of its first hour is lost', (t) => {
  const was = process.env.TZ;
  process.env.TZ = 'America/Santiago';
  try {
    // Chile moved its clocks from 00:00 to 01:00 on 2024-09-08. If this runtime cannot take the zone, there is nothing
    // to show here (the rule itself is exercised by every other period test).
    if (new Date(2024, 8, 8).getHours() !== 1 || new Date(2024, 8, 2).getHours() !== 0) { t.skip('the America/Santiago zone is not available to this runtime'); return; }
    const now = new Date(2024, 8, 8, 12).getTime();
    const first = new Date(2024, 8, 2, 0, 30).toISOString();   // the first half hour of the seventh day back
    const today = new Date(2024, 8, 8, 1, 30).toISOString();   // today's first half hour (it starts at 01:00)
    const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: first, dropped: 0, lastDroppedAt: null, rows: [row({ at: first }), row({ at: today })] } };
    const week = summarizeTrainer(read, { now, period: '7d', current });
    assert.equal(week.totals.answers, 2);
    assert.deepEqual([week.byDay[0].date, week.byDay[0].answers, week.byDay[6].date, week.byDay[6].answers], ['2024-09-02', 1, '2024-09-08', 1]);
    // The same the other way: 2025-04-06 had 23:00–24:00 twice; its day is one day, and today's table ends with it.
    const autumn = summarizeTrainer({ status: 'ok', doc: { ...read.doc, rows: [row({ at: new Date(2025, 3, 6, 0, 30).toISOString() })] } }, { now: new Date(2025, 3, 6, 12).getTime(), period: '7d', current });
    assert.deepEqual([autumn.totals.answers, autumn.byDay.at(-1).date, autumn.byDay.at(-1).answers, autumn.byDay[0].date], [1, '2025-04-06', 1, '2025-03-31']);
  } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
});

test('#363 t2: the new bytes are staged and synced before the last look; a change during the staging is never written over', () => {
  const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: ['restored'] }));
  const staged = (dir) => fs.readdirSync(dir).filter((name) => name.startsWith(`.${TRAINER_FILE}.`) && name.endsWith('.tmp'));
  for (const kind of ['absent', 'good']) {
    const dir = root();
    if (kind === 'good') appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
    let during = null;
    assert.throws(() => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => {
      during = staged(dir).map((name) => fs.readFileSync(path.join(dir, name)).length);
      fs.writeFileSync(file(dir), newer);
    } }), (error) => error.code === 'TRAINER_CHANGED', kind);
    assert.equal(during.length, 1, `${kind}: the new bytes were already staged when the file was looked at again`);
    assert.ok(during[0] > 0);
    assert.ok(fs.readFileSync(file(dir)).equals(newer), `${kind}: the file put there is left as it is`);
    assert.deepEqual(staged(dir), [], `${kind}: nothing staged is left behind`);
  }
  // A corrupt file changed between the read and the keeping aside: the bytes kept are the bytes found corrupt, and the
  // file put there since is not written over.
  const dir = root();
  const broken = Buffer.from('{"schemaVersion":1,');
  fs.writeFileSync(file(dir), broken);
  assert.throws(() => appendTrainerRow(dir, row(), { at: '2026-12-01T10:02:00.000Z', afterRead: () => fs.writeFileSync(file(dir), newer) }),
    (error) => error.code === 'TRAINER_CHANGED');
  assert.ok(fs.readFileSync(path.join(dir, 'lab-trainer.corrupt-2026-12-01T10-02-00-000Z.json')).equals(broken));
  assert.ok(fs.readFileSync(file(dir)).equals(newer));
});

test('#363 t2: a first record left with its staging name still linked is mended by the next row; any other second link is not', () => {
  // The process ended between the link and the unlink: the staging name is still there, linked to the record.
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const twin = path.join(dir, `.${TRAINER_FILE}.4242.1764583200000.9f3a.tmp`);
  fs.linkSync(file(dir), twin);
  assert.deepEqual(readTrainerLog(dir), { status: 'unavailable', code: 'UNSAFE_PATH' }, 'two links: refused, and reading mends nothing');
  assert.equal(fs.existsSync(twin), true);
  appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  assert.equal(fs.existsSync(twin), false);
  assert.deepEqual(readTrainerLog(dir).doc.rows.map((each) => each.at), ['2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z']);
  // A second link under any other name (a backup made with a hard link), or a staging name of another file: left as
  // they are, and the record is not written.
  for (const name of ['backup.json', `.${TRAINER_FILE}.4242.1764583200000.9f3a.tmp.old`, `.other.json.4242.1764583200000.9f3a.tmp`]) {
    const other = root();
    appendTrainerRow(other, row(), at('2026-12-01T10:00:00.000Z'));
    const before = fs.readFileSync(file(other));
    fs.linkSync(file(other), path.join(other, name));
    assert.throws(() => appendTrainerRow(other, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z')), (error) => error.code === 'TRAINER_UNAVAILABLE', name);
    assert.equal(fs.existsSync(path.join(other, name)), true, name);
    assert.ok(fs.readFileSync(file(other)).equals(before), name);
  }
  // A staging name of the record's pattern linked to another file: not removed either.
  const elsewhere = root();
  appendTrainerRow(elsewhere, row(), at('2026-12-01T10:00:00.000Z'));
  fs.writeFileSync(path.join(elsewhere, 'other'), 'x');
  fs.linkSync(file(elsewhere), path.join(elsewhere, 'backup.json'));
  fs.linkSync(path.join(elsewhere, 'other'), path.join(elsewhere, `.${TRAINER_FILE}.1.2.ab.tmp`));
  assert.throws(() => appendTrainerRow(elsewhere, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z')), (error) => error.code === 'TRAINER_UNAVAILABLE');
  assert.equal(fs.existsSync(path.join(elsewhere, `.${TRAINER_FILE}.1.2.ab.tmp`)), true);
});

test('#363 t2: a first publication is not reported until the record has a single link', () => {
  const staging = (dir) => fs.readdirSync(dir).find((name) => name.startsWith(`.${TRAINER_FILE}.`) && name.endsWith('.tmp'));
  // The staging name could not be removed (here: another name of the staging pattern stands for it): it is removed
  // before the row is reported recorded.
  const mended = root();
  const left = path.join(mended, `.${TRAINER_FILE}.1.2.ab.tmp`);
  appendTrainerRow(mended, row(), { at: '2026-12-01T10:00:00.000Z', beforePublish: () => fs.linkSync(path.join(mended, staging(mended)), left) });
  assert.equal(fs.existsSync(left), false);
  assert.equal(fs.statSync(file(mended)).nlink, 1);
  assert.deepEqual(readTrainerLog(mended).doc.rows, [row()]);
  // A second link that is no staging name: the row is not reported recorded (and the file is not touched).
  const linked = root();
  const other = path.join(linked, 'backup.json');
  assert.throws(() => appendTrainerRow(linked, row(), { at: '2026-12-01T10:00:00.000Z', beforePublish: () => fs.linkSync(path.join(linked, staging(linked)), other) }),
    (error) => error.code === 'TRAINER_LINKED');
  assert.equal(fs.statSync(file(linked)).nlink, 2);
});

test('#363 t2: a UTF-8 signature is not part of the text: a newer file behind one stays newer; a v1 file behind one is read', () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const newer = Buffer.concat([bom, Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: [] }))]);
  const dir = root();
  fs.writeFileSync(file(dir), newer);
  assert.deepEqual(readTrainerLog(dir), { status: 'newer' });
  assert.throws(() => appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z')), (error) => error.code === 'TRAINER_NEWER');
  assert.ok(fs.readFileSync(file(dir)).equals(newer));
  assert.deepEqual(fs.readdirSync(dir), [TRAINER_FILE], 'nothing kept aside, nothing started');
  // A v1 file saved with a signature: read, and the next row is added to it.
  const v1 = root();
  appendTrainerRow(v1, row(), at('2026-12-01T10:00:00.000Z'));
  fs.writeFileSync(file(v1), Buffer.concat([bom, fs.readFileSync(file(v1))]));
  assert.equal(readTrainerLog(v1).status, 'ok');
  appendTrainerRow(v1, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  assert.equal(readTrainerLog(v1).doc.rows.length, 2);
  // A damaged byte after a signature is still damage.
  const damaged = root();
  fs.writeFileSync(file(damaged), Buffer.concat([bom, Buffer.from('{"schemaVersion":1,"kind":"lab-'), Buffer.from([0xff]), Buffer.from('"}')]));
  assert.deepEqual(readTrainerLog(damaged), { status: 'corrupt', code: 'BAD_JSON' });
});

test('#363 t2: a row JSON cannot write back as it was read stays a row that cannot be read, and never stops a row from being added', () => {
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const counts = (dir) => { const all = summarizeTrainer(readTrainerLog(dir), { now, period: 'all', current }); return [all.totals.answers, all.totals.comparable, all.retention.skippedRows]; };
  // A good row whose `reason` reads as Infinity (1e400): not this format, so skipped; a rewrite would have made it null.
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const text = fs.readFileSync(file(dir), 'utf8');
  const kept = JSON.parse(text);
  const odd = JSON.stringify(row({ at: '2026-12-01T10:00:30.000Z' })).replace('"reason":null', '"reason":1e400');
  fs.writeFileSync(file(dir), text.replace(/\]\}$/, `,${odd}]}`));
  assert.equal(readTrainerLog(dir).doc.rows[1].grade.reason, Infinity);
  assert.deepEqual(counts(dir), [1, 1, 1]);
  appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  assert.deepEqual(counts(dir), [2, 2, 1], 'the skipped row is still skipped after the rewrite');
  assert.deepEqual(readTrainerLog(dir).doc.rows[1], { unreadable: true });
  assert.deepEqual(readTrainerLog(dir).doc.rows[0], kept.rows[0]);
  // A row nested too deep for some runtimes to write (Node 22 cannot write it; later ones can): either way the row is
  // added and the deep one stays uncounted.
  const deep = root();
  appendTrainerRow(deep, row(), at('2026-12-01T10:00:00.000Z'));
  const nested = `${'['.repeat(50_000)}${']'.repeat(50_000)}`;
  fs.writeFileSync(file(deep), fs.readFileSync(file(deep), 'utf8').replace(/\]\}$/, `,${nested}]}`));
  assert.deepEqual(counts(deep), [1, 1, 1]);
  appendTrainerRow(deep, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  assert.deepEqual(counts(deep), [2, 2, 1]);
  // The row added is the new one, last (not a second copy of the first).
  assert.deepEqual(readTrainerLog(deep).doc.rows.filter((each) => each?.at).map((each) => each.at), ['2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z']);
});

test('#363 t2: a count of dropped rows the format cannot hold is not written: the file stays as it is', () => {
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const doc = JSON.parse(fs.readFileSync(file(dir), 'utf8'));
  const full = Buffer.from(JSON.stringify({ ...doc, dropped: Number.MAX_SAFE_INTEGER }));
  fs.writeFileSync(file(dir), full);
  assert.equal(readTrainerLog(dir).status, 'ok');
  assert.throws(() => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', limits: { ...TRAINER_LIMITS, rows: 1 } }),
    (error) => error.code === 'TRAINER_FULL');
  assert.ok(fs.readFileSync(file(dir)).equals(full));
  // Without a cut the count does not grow: the row is added.
  appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  assert.equal(readTrainerLog(dir).doc.rows.length, 2);
});

test('#363 t2: a chart that cannot be read makes the trends unavailable, looked for once; a chart key this build lacks is another version', () => {
  const rows = [row(), row({ at: '2026-12-01T10:01:00.000Z' })];
  const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: rows[0].at, dropped: 0, lastDroppedAt: null, rows } };
  let calls = 0;
  const failing = { chart: () => { calls += 1; throw Object.assign(new Error('dataset unreadable'), { code: 'DATASET_INVALID' }); } };
  assert.deepEqual(summarizeTrainer(read, { now: Date.parse('2026-12-01T12:00:00.000Z'), period: 'all', current: failing }), { available: false, reason: 'charts' });
  assert.equal(calls, 1);
  const missing = summarizeTrainer(read, { now: Date.parse('2026-12-01T12:00:00.000Z'), period: 'all', current: { chart: () => null } });
  assert.deepEqual([missing.totals.answers, missing.totals.excluded.otherVersion, missing.retention.skippedRows], [2, 2, 0]);
  // A row of other rules never asks for a chart.
  assert.equal(classifyRow(row({ versions: { rules: '0' } }), failing), 'otherVersion');
});

// The service's zone for the length of `run`, when this runtime can take it (`proof` says the zone is in effect).
function inZone(t, zone, proof, run) {
  const was = process.env.TZ;
  process.env.TZ = zone;
  try {
    if (!proof()) { t.skip(`the ${zone} zone is not available to this runtime`); return; }
    run();
  } finally {
    if (was === undefined) delete process.env.TZ; else process.env.TZ = was;
  }
}

test('#363 t2: a clock set back across midnight: a row belongs to the local date of its time, in its period and its day', (t) => {
  // Newfoundland went from 00:01 NDT back to 23:01 NST on 2010-11-07: 03:00Z was 23:30 on November 6, after the first
  // midnight of November 7.
  inZone(t, 'America/St_Johns', () => { const d = new Date('2010-11-07T03:00:00.000Z'); return d.getDate() === 6 && d.getHours() === 23 && d.getMinutes() === 30; }, () => {
    const back = '2010-11-07T03:00:00.000Z';
    const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: back, dropped: 0, lastDroppedAt: null, rows: [row({ at: back })] } };
    // A week later: November 6 is out of the week (November 7–13), and nothing breaks.
    const later = summarizeTrainer(read, { now: new Date(2010, 10, 13, 12).getTime(), period: '7d', current });
    assert.deepEqual([later.totals.answers, later.byDay[0].date, later.byDay.reduce((sum, day) => sum + day.answers, 0)], [0, '2010-11-07', 0]);
    // On November 6 itself: today's answer, in today's cell.
    const same = summarizeTrainer(read, { now: new Date(2010, 10, 6, 12).getTime(), period: '7d', current });
    assert.deepEqual([same.totals.answers, same.byDay.at(-1).date, same.byDay.at(-1).answers], [1, '2010-11-06', 1]);
    const all = summarizeTrainer(read, { now: new Date(2010, 10, 13, 12).getTime(), period: 'all', current });
    assert.deepEqual([all.totals.answers, all.byDay.find((day) => day.date === '2010-11-06').answers], [1, 1]);
  });
});

test('#363 t2: a date skipped whole is still a date of the table: seven dates in a week', (t) => {
  // Samoa skipped 2011-12-30 (from 23:59:59 on the 29th, UTC−10, to 00:00 on the 31st, UTC+14).
  inZone(t, 'Pacific/Apia', () => new Date(Date.UTC(2011, 11, 30, 10)).getDate() === 31 && new Date(Date.UTC(2011, 11, 29, 12)).getDate() === 29, () => {
    const at29 = new Date(2011, 11, 29, 12).toISOString();
    const at31 = new Date(2011, 11, 31, 12).toISOString();
    const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: at29, dropped: 0, lastDroppedAt: null, rows: [row({ at: at29 }), row({ at: at31 })] } };
    const week = summarizeTrainer(read, { now: new Date(2012, 0, 2, 12).getTime(), period: '7d', current });
    assert.deepEqual(week.byDay.map((day) => day.date), ['2011-12-27', '2011-12-28', '2011-12-29', '2011-12-30', '2011-12-31', '2012-01-01', '2012-01-02']);
    assert.deepEqual(week.byDay.map((day) => day.answers), [0, 0, 1, 0, 1, 0, 0]);
  });
});

test('#363 t2: an hour that happens twice (Santiago, 2025-04-05 23:00–24:00): both of its answers are in that one day', (t) => {
  inZone(t, 'America/Santiago', () => new Date('2025-04-06T02:30:00.000Z').getHours() === 23 && new Date('2025-04-06T03:30:00.000Z').getHours() === 23, () => {
    const rows = [row({ at: '2025-04-06T02:30:00.000Z' }), row({ at: '2025-04-06T03:30:00.000Z' })];
    const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: rows[0].at, dropped: 0, lastDroppedAt: null, rows } };
    const week = summarizeTrainer(read, { now: new Date(2025, 3, 6, 12).getTime(), period: '7d', current });
    assert.deepEqual([week.totals.answers, week.byDay.at(-2).date, week.byDay.at(-2).answers, week.byDay.at(-1).answers], [2, '2025-04-05', 2, 0]);
  });
});

// ---- the boundary ------------------------------------------------------------------------------------------------------

test('#363 only the lab service reads or writes the record: the module is imported there alone, the file named nowhere else, no ledger knows it', async () => {
  const repo = fileURLToPath(new URL('..', import.meta.url));
  const sources = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (['node_modules', '.git', 'test', 'docs'].includes(entry.name) || entry.name.startsWith('.')) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(m?js)$/.test(entry.name)) sources.push(full);
    }
  };
  walk(repo);
  const using = sources.filter((full) => /lab-trainer-log(\.js)?['"]/.test(fs.readFileSync(full, 'utf8'))).map((full) => path.relative(repo, full));
  assert.deepEqual(using, [path.join('tools', 'lab-service.js')]);
  const naming = sources.filter((full) => fs.readFileSync(full, 'utf8').includes('lab-trainer.json')).map((full) => path.relative(repo, full));
  assert.deepEqual(naming, [path.join('tools', 'lab-trainer-log.js')]);
  const { LEDGERS } = await import('../tools/learning-ledgers.js');
  assert.equal(JSON.stringify(Object.keys(LEDGERS)).includes('trainer'), false);
  // The periods the HTTP listener lets through (written out there: it does not import the module) are the module's.
  const server = fs.readFileSync(new URL('../tools/drill-server.js', import.meta.url), 'utf8');
  const listed = /'trainer-history': \[\{ period: \(value\) => (\[[^\]]*\])\.includes\(value\) \}/.exec(server);
  assert.ok(listed, 'the listener\'s period check');
  assert.deepEqual(JSON.parse(listed[1].replaceAll("'", '"')), TRAINER_PERIODS);
});

// fs functions replaced for the length of `run` (the modules call them through this same `fs` object).
function patched(replacements, run) {
  const was = {};
  for (const [name, make] of Object.entries(replacements)) { was[name] = fs[name]; fs[name] = make(was[name]); }
  try { return run(); } finally { Object.assign(fs, was); }
}
const isStaging = (target) => typeof target === 'string' && path.basename(target).startsWith(`.${TRAINER_FILE}.`) && target.endsWith('.tmp');
const busy = () => Object.assign(new Error('busy'), { code: 'EBUSY' });

test('#363 t3: a staging name that cannot be removed: synced before the last look, mended at once when it can be, never reported recorded when it cannot', () => {
  // The staging unlink fails once: the record is mended right away and the row is reported recorded.
  const once = root();
  let failed = 0;
  let syncs = 0;
  let syncedAtLook = null;
  patched({
    unlinkSync: (real) => (target) => { if (isStaging(target) && failed === 0) { failed += 1; throw busy(); } return real(target); },
    fsyncSync: (real) => (fd) => { syncs += 1; return real(fd); },
  }, () => appendTrainerRow(once, row(), { at: '2026-12-01T10:00:00.000Z', beforePublish: () => { syncedAtLook = syncs; } }));
  assert.deepEqual([failed, syncedAtLook], [1, 1], 'the staging unlink failed, and the bytes were synced before the last look');
  assert.equal(fs.statSync(file(once)).nlink, 1);
  assert.deepEqual(fs.readdirSync(once), [TRAINER_FILE]);
  // Neither the unlink nor the move of the staging name can be made: the row is published but not confirmed.
  const stuck = root();
  assert.throws(() => patched({
    unlinkSync: (real) => (target) => { if (isStaging(target)) throw busy(); return real(target); },
    renameSync: (real) => (from, to) => { if (isStaging(from)) throw busy(); return real(from, to); },
  }, () => appendTrainerRow(stuck, row(), at('2026-12-01T10:00:00.000Z'))), (error) => error.code === 'TRAINER_LINKED');
  assert.equal(fs.statSync(file(stuck)).nlink, 2);
  // The next row mends it, and both rows are there.
  appendTrainerRow(stuck, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  assert.deepEqual([fs.statSync(file(stuck)).nlink, readTrainerLog(stuck).doc.rows.map((each) => each.at)], [1, ['2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z']]);
  assert.deepEqual(fs.readdirSync(stuck), [TRAINER_FILE]);
});

test('#363 t3: a first record replaced right after it was published is not this row: reported changed, the file put there left as it is', () => {
  const dir = root();
  const restored = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: ['restored'] }));
  assert.throws(() => patched({
    unlinkSync: (real) => (target) => {
      const done = real(target);
      if (isStaging(target)) { fs.writeFileSync(path.join(dir, 'restore.part'), restored); fs.renameSync(path.join(dir, 'restore.part'), file(dir)); }
      return done;
    },
  }, () => appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'))), (error) => error.code === 'TRAINER_CHANGED');
  assert.ok(fs.readFileSync(file(dir)).equals(restored));
});

test('#363 t3: the staging name changes hands while it is being mended: what is there now is not removed, and is back under its name', () => {
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const twin = path.join(dir, `.${TRAINER_FILE}.4242.1764583200000.9f3a.tmp`);
  fs.linkSync(file(dir), twin);
  const before = fs.readFileSync(file(dir));
  let swapped = 0;
  assert.throws(() => patched({
    renameSync: (real) => (from, to) => {
      // Between the look and the move, the twin is cleaned up by someone else and its name taken by another file.
      if (from === twin && swapped === 0) { swapped += 1; fs.unlinkSync(twin); fs.writeFileSync(twin, 'someone else\'s'); }
      return real(from, to);
    },
  }, () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'))), (error) => error.code === 'TRAINER_UNAVAILABLE');
  assert.equal(swapped, 1);
  assert.equal(fs.readFileSync(twin, 'utf8'), 'someone else\'s');
  assert.deepEqual(fs.readdirSync(dir).sort(), [twin, file(dir)].map((each) => path.basename(each)).sort(), 'nothing left under another name');
  assert.ok(fs.readFileSync(file(dir)).equals(before));
});

test('#363 t3: charts are looked up once per key, however many rows share it', () => {
  const rows = [row(), row({ at: '2026-12-01T10:01:00.000Z' }), row({ at: '2026-12-01T10:02:00.000Z' })];
  const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: rows[0].at, dropped: 0, lastDroppedAt: null, rows } };
  const keys = new Set(rows.flatMap((each) => each.versions.charts.map((chart) => chart.spotKey)));
  for (const found of [true, false]) {
    const asked = [];
    const summary = summarizeTrainer(read, { now: Date.parse('2026-12-01T12:00:00.000Z'), period: 'all', current: { chart: (key) => { asked.push(key); return found ? labChart(key) : null; } } });
    assert.equal(summary.totals.answers, 3);
    // Found: every key once. Missing: the rows stop at their first missing key, still asked once.
    if (found) assert.deepEqual(asked.sort(), [...keys].sort(), 'each key once');
    else assert.deepEqual([asked.length, summary.totals.excluded.otherVersion], [1, 3], 'the missing key once');
  }
});

test('#363 t3: a clock set back across midnight, both sides of it: the answer before the set-back is of the next date', (t) => {
  // Newfoundland, 2010-11-07: 02:30:30Z was 00:00:30 NDT on November 7; at 02:31Z the clock went back to 23:01 NST on
  // November 6, so 03:00Z was 23:30 on November 6. (A fixed UTC−3:30 zone puts both on November 6: skipped.)
  const first = '2010-11-07T02:30:30.000Z';
  const second = '2010-11-07T03:00:00.000Z';
  inZone(t, 'America/St_Johns', () => { const a = new Date(first); const b = new Date(second); return a.getDate() === 7 && a.getHours() === 0 && b.getDate() === 6 && b.getHours() === 23; }, () => {
    const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: first, dropped: 0, lastDroppedAt: null, rows: [row({ at: first }), row({ at: second })] } };
    const seventh = summarizeTrainer(read, { now: new Date(2010, 10, 7, 12).getTime(), period: '7d', current });
    assert.deepEqual([seventh.totals.answers, seventh.byDay.at(-1).date, seventh.byDay.at(-1).answers, seventh.byDay.at(-2).date, seventh.byDay.at(-2).answers], [2, '2010-11-07', 1, '2010-11-06', 1]);
    // On November 6 (a later instant of it): the answer of November 7 is not of this week yet.
    const sixth = summarizeTrainer(read, { now: Date.parse('2010-11-07T03:10:00.000Z'), period: '7d', current });
    assert.deepEqual([sixth.totals.answers, sixth.byDay.at(-1).date, sixth.byDay.at(-1).answers], [1, '2010-11-06', 1]);
  });
});

test('#363 t3: the years 0–99 are years of their own in the day table', (t) => {
  inZone(t, 'UTC', () => new Date('0099-12-15T10:00:00.000Z').getFullYear() === 99, () => {
    const when = '0099-12-15T10:00:00.000Z';
    const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: when, dropped: 0, lastDroppedAt: null, rows: [row({ at: when })] } };
    const week = summarizeTrainer(read, { now: Date.parse('0099-12-15T12:00:00.000Z'), period: '7d', current });
    assert.deepEqual([week.totals.answers, week.byDay[0].date, week.byDay.at(-1).date, week.byDay.at(-1).answers, week.retention.oldestKeptDate], [1, '0099-12-09', '0099-12-15', 1, '0099-12-15']);
  });
});
