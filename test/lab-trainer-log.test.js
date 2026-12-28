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
function patched(replacements, run) {
  const was = {};
  for (const [name, make] of Object.entries(replacements)) { was[name] = fs[name]; fs[name] = make(was[name]); }
  try { return run(); } finally { Object.assign(fs, was); }
}
const isStaging = (target) => typeof target === 'string' && path.basename(target).startsWith(`.${TRAINER_FILE}.`) && target.endsWith('.tmp');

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
  const grade = { comparable: true, action: 1, frequency: 0.4, outside: false, alternatives: 3, gapShare: 0.0101, exact: { gapShare: 0.010_049, gap: 0.123_456 },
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

test('#363 t5: every row is put in place by a rename, the first one too: no other name is ever linked to the record, and nothing staged is left', () => {
  const dir = root();
  const links = [];
  patched({ linkSync: (real) => (from, to) => { links.push(path.basename(to)); return real(from, to); } }, () => {
    appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
    assert.deepEqual([fs.statSync(file(dir)).nlink, fs.readdirSync(dir)], [1, [TRAINER_FILE]], 'the first record');
    appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'));
  });
  assert.deepEqual(links, [], 'nothing was linked');
  assert.deepEqual([fs.statSync(file(dir)).nlink, fs.readdirSync(dir)], [1, [TRAINER_FILE]]);
  // A process that ended between the staging and the rename left a staged file of its own: it is not the record, the
  // next row neither reads nor removes it, and it stops nothing.
  const stray = path.join(dir, `.${TRAINER_FILE}.4242.1764583200000.9f3a.tmp`);
  fs.writeFileSync(stray, 'half');
  appendTrainerRow(dir, row({ at: '2026-12-01T10:02:00.000Z' }), at('2026-12-01T10:02:00.000Z'));
  assert.equal(fs.readFileSync(stray, 'utf8'), 'half');
  assert.deepEqual([fs.statSync(file(dir)).nlink, readTrainerLog(dir).doc.rows.map((each) => each.at)],
    [1, ['2026-12-01T10:00:00.000Z', '2026-12-01T10:01:00.000Z', '2026-12-01T10:02:00.000Z']]);
});

test('#363 t5: a record with a second name is neither read nor written, whatever the name; nothing is removed', () => {
  for (const name of ['backup.json', `.${TRAINER_FILE}.4242.1764583200000.9f3a.tmp`, `.${TRAINER_FILE}.1.2.ab.tmp.old`, `.other.json.4242.1764583200000.9f3a.tmp`]) {
    const dir = root();
    appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
    const before = fs.readFileSync(file(dir));
    fs.linkSync(file(dir), path.join(dir, name));
    assert.deepEqual(readTrainerLog(dir), { status: 'unavailable', code: 'UNSAFE_PATH' }, name);
    assert.throws(() => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z')), (error) => error.code === 'TRAINER_UNAVAILABLE', name);
    assert.deepEqual([fs.existsSync(path.join(dir, name)), fs.statSync(file(dir)).nlink], [true, 2], name);
    assert.ok(fs.readFileSync(file(dir)).equals(before), name);
    assert.deepEqual(fs.readdirSync(dir).filter((entry) => entry !== name && isStaging(path.join(dir, entry))), [], `${name}: nothing staged is left`);
  }
});

// The read through which the last look reads the record, the moment its bytes are all in (before the name is looked at
// again, by any revision): `then` runs right after that read. The descriptor is found by what it is (the record's own
// file, read after the new bytes were staged), not by where the code reads it.
function onLastReadDone(dir, then) {
  let armed = false;
  let done = 0;
  const readSync = (real) => (fd, buffer, offset, length, position) => {
    let size = null;
    if (armed && done === 0) {
      try {
        const open = fs.fstatSync(fd, { bigint: true });
        const named = fs.lstatSync(file(dir), { bigint: true });
        if (open.isFile() && open.dev === named.dev && open.ino === named.ino) size = Number(open.size);
      } catch { /* not the record */ }
    }
    const n = real(fd, buffer, offset, length, position);
    if (size !== null && (n === 0 || position + n >= size)) { done += 1; then(); }
    return n;
  };
  return { arm: () => { armed = true; }, readSync, ran: () => done };
}

test('#363 t6: the last look sees a record put in place once it had opened the old one — renamed over it during or after the read, or written in place after it with the same length — and neither is written over', () => {
  const restore = (dir, bytes) => { fs.writeFileSync(path.join(dir, 'restore.part'), bytes); fs.renameSync(path.join(dir, 'restore.part'), file(dir)); };
  // (Renaming over a file another handle has open is not something every Windows file system allows: both renames are
  // made while the last look has the record open, and are taken where that is allowed. The write in place is taken
  // everywhere.)
  const ways = ['written in place after the read, the same length', ...(process.platform === 'win32' ? [] : ['renamed after the read', 'renamed during the read'])];
  for (const how of ways) {
    const dir = root();
    appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
    const old = fs.readFileSync(file(dir));
    // Another version, of exactly the record's length (the in-place write changes neither the file nor its size).
    const newer = Buffer.from(old.toString('utf8').replace('"schemaVersion":1', '"schemaVersion":2'));
    assert.ok(newer.length === old.length && !newer.equals(old));
    // (Its times are set back first, so that the write in place is told by its time on any file system's clock.)
    const past = new Date('2026-11-01T00:00:00.000Z');
    fs.utimesSync(file(dir), past, past);
    let put = 0;
    const put1 = () => { put += 1; if (how.startsWith('written in place')) fs.writeFileSync(file(dir), newer); else restore(dir, newer); };
    const last = onLastReadDone(dir, put1);
    // The last look has opened the old record: the new one is renamed into place before its bytes are read.
    let armed = false;
    const during = { readSync: (real) => (fd, ...rest) => { if (armed && put === 0) put1(); return real(fd, ...rest); } };
    const options = { at: '2026-12-01T10:01:00.000Z', beforePublish: () => { armed = true; last.arm(); } };
    let thrown = null;
    try { patched(how === 'renamed during the read' ? during : { readSync: last.readSync }, () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), options)); } catch (error) { thrown = error; }
    // (The record was put there first: whatever the outcome, it is one of a record changed under the last look.)
    assert.equal(put, 1, `${how}: the record was put there once`);
    assert.equal(thrown?.code, 'TRAINER_CHANGED', how);
    assert.ok(fs.readFileSync(file(dir)).equals(newer), `${how}: the record put there is left as it is`);
    assert.deepEqual(fs.readdirSync(dir).filter((entry) => isStaging(path.join(dir, entry))), [], `${how}: nothing staged is left`);
  }
});

test('#363 t6: bytes read through a directory put in the record\'s place for the read alone are not taken for the record: it is not written over', (t) => {
  // (Renaming a directory while a file inside it is open is not something Windows allows: taken where it is.)
  if (process.platform === 'win32') { t.skip('a directory with an open file inside cannot be renamed on Windows'); return; }
  // The record is restored (v2 renamed into place); for the last look's read alone, the directory is swapped for one
  // holding a copy of the old record, and swapped back before the name is looked at again.
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const old = fs.readFileSync(file(dir));
  const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: ['restored'] }));
  const aside = `${dir}.real`;
  const decoy = `${dir}.decoy`;
  fs.mkdirSync(decoy);
  fs.writeFileSync(path.join(decoy, TRAINER_FILE), old);
  let swapped = 0;
  const swapBack = () => { fs.renameSync(dir, decoy); fs.renameSync(aside, dir); };
  // The swap is made once the record's name has been looked at (the last look's first step), before the read starts
  // (so the read finds one directory throughout), and undone once the read's bytes are all in, before the name is
  // looked at again.
  const lstatSync = (real) => (target, ...rest) => {
    const out = real(target, ...rest);
    if (swapped === 1 && target === file(dir)) { swapped = 2; fs.renameSync(dir, aside); fs.renameSync(decoy, dir); }
    return out;
  };
  const readSync = (real) => (fd, buffer, offset, length, position) => {
    const n = real(fd, buffer, offset, length, position);
    if (swapped === 2 && n > 0) { swapped = 3; swapBack(); }
    return n;
  };
  assert.throws(() => patched({ lstatSync, readSync }, () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => {
    fs.writeFileSync(path.join(dir, 'restore.part'), newer);
    fs.renameSync(path.join(dir, 'restore.part'), file(dir));
    swapped = 1;
  } })), (error) => error.code === 'TRAINER_CHANGED');
  assert.equal(swapped, 3, 'the directory was swapped for the read and back');
  assert.ok(fs.readFileSync(file(dir)).equals(newer), 'the record put there is left as it is');
  assert.deepEqual(fs.readdirSync(dir).filter((entry) => isStaging(path.join(dir, entry))), [], 'nothing staged is left');
});

test('#363 t7: a staged file that is no longer exactly what was written is not put in place, and nothing another name holds is emptied or removed', async (t) => {
  // Each way, done once the new bytes are staged and synced (one subtest each: a revision that fails one still runs
  // the others).
  const foreign = Buffer.from('{"schemaVersion":1,"kind":"lab-trainer","rows":[]}');
  // (Renaming another file onto the staging name while the staged file is open, and making a symbolic link, are not
  // things every Windows file system allows a test: those two are taken where they are.)
  const posix = process.platform !== 'win32';
  const ways = {
    ...(posix ? { 'replaced (another file renamed onto its name)': (dir, name) => { fs.writeFileSync(path.join(dir, 'other.part'), foreign); fs.renameSync(path.join(dir, 'other.part'), path.join(dir, name)); } } : {}),
    ...(posix ? { 'moved aside, a link to it put at its name': (dir, name) => { fs.renameSync(path.join(dir, name), path.join(dir, 'aside.part')); fs.symlinkSync(path.join(dir, 'aside.part'), path.join(dir, name)); } } : {}),
    // (After the read-back, a change is seen by the staged file's identity, size and times: its time is set to another
    // second, so that a clock of any coarseness tells it.)
    'written in place, the same length': (dir, name) => {
      const was = fs.readFileSync(path.join(dir, name));
      const next = Buffer.from(was.toString('utf8').replace('"schemaVersion":1', '"schemaVersion":2'));
      assert.ok(!next.equals(was) && next.length === was.length, 'other bytes of the same length');
      fs.writeFileSync(path.join(dir, name), next);
      const past = new Date('2026-11-01T00:00:00.000Z');
      fs.utimesSync(path.join(dir, name), past, past);
    },
    'written in place, shorter': (dir, name) => { fs.writeFileSync(path.join(dir, name), foreign); },
    'given a second name elsewhere': (dir, name) => { fs.linkSync(path.join(dir, name), path.join(dir, 'other.json')); },
    'removed': (dir, name) => { fs.unlinkSync(path.join(dir, name)); },
    'linked as the record': (dir, name) => { fs.linkSync(path.join(dir, name), file(dir)); },
    'moved to the record\'s name': (dir, name) => { fs.renameSync(path.join(dir, name), file(dir)); },
  };
  for (const kind of ['absent', 'good']) {
    for (const [how, act] of Object.entries(ways)) {
      // (A record that is there cannot be given the staged file's name without being written over: absent only.)
      if (kind === 'good' && (how === 'linked as the record' || how === 'moved to the record\'s name')) continue;
      await t.test(`${kind}, ${how}`, () => {
        const dir = root();
        if (kind === 'good') appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
        const before = fs.existsSync(file(dir)) ? fs.readFileSync(file(dir)) : null;
        let name = null;
        let staged = null;
        assert.throws(() => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => {
          [name] = fs.readdirSync(dir).filter((entry) => isStaging(path.join(dir, entry)));
          staged = fs.readFileSync(path.join(dir, name));
          act(dir, name);
        } }), (error) => ['STAGING_CHANGED', 'TRAINER_CHANGED'].includes(error.code));
        const record = fs.existsSync(file(dir)) ? fs.readFileSync(file(dir)) : null;
        if (how === 'linked as the record' || how === 'moved to the record\'s name') {
          // The file now named as the record is the staged one, whole: nothing of it was emptied.
          assert.ok(staged.length > 0 && record?.equals(staged), 'the file named as the record is not emptied');
        } else assert.ok(before === null ? record === null : record?.equals(before), 'the record is as it was');
        if (how === 'replaced (another file renamed onto its name)') assert.ok(fs.readFileSync(path.join(dir, name)).equals(foreign), 'the file put under the staging name stays');
        if (how === 'given a second name elsewhere') assert.ok(fs.readFileSync(path.join(dir, 'other.json')).equals(staged), 'the other name keeps the bytes, whole');
        if (how.startsWith('moved aside')) assert.ok(fs.lstatSync(path.join(dir, name)).isSymbolicLink() && fs.readFileSync(path.join(dir, 'aside.part')).equals(staged), 'the link and the file it points to stay');
        // The staging name is gone unless another file (or a link) holds it.
        if (how !== 'replaced (another file renamed onto its name)' && !how.startsWith('moved aside')) assert.equal(fs.existsSync(path.join(dir, name)), false, 'the staging name is removed');
      });
    }
  }
});

test('#363 t8: a staged file changed while it is read back or right before, or a record put in place meanwhile, is not published', async (t) => {
  // While the staged file is read back (once its whole length is in, before the read that finds its end): the file is
  // cut short, or a newer record is renamed into place. Right after the sync, before the read-back: the staged file is
  // written in place with bytes of its own length, its modification time set back (its bytes tell it).
  const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: ['restored'] }));
  const stagingOf = (dir, fd) => {
    try {
      const open = fs.fstatSync(fd, { bigint: true });
      return fs.readdirSync(dir).map((entry) => path.join(dir, entry)).find((entry) => {
        if (!isStaging(entry)) return false;
        const named = fs.lstatSync(entry, { bigint: true });
        return named.dev === open.dev && named.ino === open.ino;
      }) ?? null;
    } catch { return null; }
  };
  for (const how of ['cut short', 'a record put in place', 'written in place right after the sync']) {
    await t.test(how, () => {
      const dir = root();
      appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
      const before = fs.readFileSync(file(dir));
      let done = false;
      const readSync = (real) => (fd, buffer, offset, length, position) => {
        const n = real(fd, buffer, offset, length, position);
        if (!done && how !== 'written in place right after the sync' && n > 0) {
          const staging = stagingOf(dir, fd);
          if (staging && position + n >= fs.statSync(staging).size) {
            if (how === 'cut short') fs.truncateSync(staging, 0);
            else { fs.writeFileSync(path.join(dir, 'restore.part'), newer); fs.renameSync(path.join(dir, 'restore.part'), file(dir)); }
            done = true;
          }
        }
        return n;
      };
      const fsyncSync = (real) => (fd) => {
        const staging = !done && how === 'written in place right after the sync' ? stagingOf(dir, fd) : null;
        // (A whole second first, so that putting the time back is exact.)
        if (staging) { const second = new Date('2026-11-01T00:00:00.000Z'); fs.utimesSync(staging, second, second); }
        const out = real(fd);
        if (staging) {
          const was = fs.readFileSync(staging);
          const kept = fs.statSync(staging, { bigint: true });
          const next = Buffer.from(was.toString('utf8').replace('"schemaVersion":1', '"schemaVersion":2'));
          assert.ok(!next.equals(was) && next.length === was.length, 'other bytes of the same length');
          fs.writeFileSync(staging, next);
          const back = new Date(Number(kept.mtimeNs / 1_000_000n));
          fs.utimesSync(staging, back, back);
          assert.equal(fs.statSync(staging, { bigint: true }).mtimeNs, kept.mtimeNs, 'the time is put back exactly');
          done = true;
        }
        return out;
      };
      const expected = how === 'a record put in place' ? 'TRAINER_CHANGED' : 'STAGING_CHANGED';
      assert.throws(() => patched({ readSync, fsyncSync }, () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), at('2026-12-01T10:01:00.000Z'))),
        (error) => error.code === expected);
      assert.equal(done, true, `${how}: the change was made`);
      assert.ok(fs.readFileSync(file(dir)).equals(how === 'a record put in place' ? newer : before), `${how}: the record is the one that was there`);
      assert.deepEqual(fs.readdirSync(dir).filter((entry) => isStaging(path.join(dir, entry))), [], `${how}: nothing staged is left`);
    });
  }
});

test('#363 t9: a failed write whose staging name cannot be removed, and whose file is moved away right then, leaves the moved file whole', () => {
  // The write is refused before its publication; removing the staging name fails, and the staged file is moved aside
  // in that very moment (after the failed removal, before anything else is done to it).
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const aside = path.join(dir, 'aside.part');
  let moved = null;
  const unlinkSync = (real) => (target) => {
    if (moved === null && isStaging(target)) {
      moved = fs.readFileSync(target);
      fs.renameSync(target, aside);
      throw Object.assign(new Error('removal failed'), { code: 'EPERM' });
    }
    return real(target);
  };
  assert.throws(() => patched({ unlinkSync }, () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => { throw Object.assign(new Error('refused'), { code: 'REFUSED' }); } })),
    (error) => error.code === 'REFUSED');
  assert.ok(moved && moved.length > 0, 'the staged file was moved aside');
  assert.ok(fs.readFileSync(aside).equals(moved), 'the moved file is whole');
});

test('#363 t10: a failed write whose staging name cannot be removed, and whose directory is swapped right then, empties the staged file in the moved directory and leaves the new one alone', (t) => {
  // (Renaming a directory while a file inside it is open is not something Windows allows.)
  if (process.platform === 'win32') { t.skip('a directory with an open file inside cannot be renamed on Windows'); return; }
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const aside = `${dir}-aside`;
  let staged = null;
  const unlinkSync = (real) => (target) => {
    if (staged === null && isStaging(target)) {
      staged = path.join(aside, path.basename(target));
      fs.renameSync(dir, aside);
      fs.mkdirSync(dir);
      throw Object.assign(new Error('removal failed'), { code: 'EPERM' });
    }
    return real(target);
  };
  assert.throws(() => patched({ unlinkSync }, () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => { throw Object.assign(new Error('refused'), { code: 'REFUSED' }); } })),
    (error) => error.code === 'REFUSED');
  assert.ok(staged, 'the directory was swapped');
  assert.equal(fs.statSync(staged).size, 0, 'the staged file in the moved directory is emptied');
  assert.deepEqual(fs.readdirSync(dir), [], 'the new directory is left alone');
});

// A refused write whose staging name cannot be removed (every removal of it fails), with `during` called on each
// look the clean-up makes — the descriptor's stat, a name's lstat — once the removal has failed. Returns what was seen.
function refusedWithUnremovableName(dir, { during = () => {}, lstatAs = null, onFailedRemoval = () => {} } = {}) {
  let stagingFd = null;
  let staging = null;
  let failed = 0;
  const events = [];
  assert.throws(() => patched({
    openSync: (real) => (target, flags, ...rest) => {
      const fd = real(target, flags, ...rest);
      if (isStaging(target) && typeof flags === 'number' && (flags & fs.constants.O_CREAT)) { stagingFd = fd; staging = target; }
      return fd;
    },
    unlinkSync: (real) => (target) => {
      if (target === staging) {
        failed += 1;
        events.push('unlink staging name');
        if (failed === 1) onFailedRemoval(staging);
        throw Object.assign(new Error('removal failed'), { code: 'EPERM' });
      }
      return real(target);
    },
    fstatSync: (real) => (fd, ...rest) => {
      if (failed) { events.push(fd === stagingFd ? 'fstat staged' : 'fstat'); if (fd === stagingFd) during('fstat', staging); }
      return real(fd, ...rest);
    },
    lstatSync: (real) => (target, ...rest) => {
      if (failed) { events.push(target === staging ? 'lstat staging name' : 'lstat'); during('lstat', staging, target); }
      const st = real(target, ...rest);
      return lstatAs && target === staging ? lstatAs(st) : st;
    },
    ftruncateSync: (real) => (fd, ...rest) => { if (failed) events.push(fd === stagingFd ? 'truncate staged' : 'truncate'); return real(fd, ...rest); },
    fsyncSync: (real) => (fd, ...rest) => { if (failed) events.push(fd === stagingFd ? 'fsync staged' : 'fsync'); return real(fd, ...rest); },
  }, () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => { throw Object.assign(new Error('refused'), { code: 'REFUSED' }); } })),
  (error) => error.code === 'REFUSED');
  return { staging, failed, events };
}

test('#363 t10: a failed write whose staging name cannot be removed empties the staged file right after looking at its name, and nothing it has not just looked at', () => {
  // Every removal of the staging name fails (the name stays). If the clean-up looks at the staged file's descriptor,
  // the file is moved aside right then: one outcome or the other, never a moved file emptied — moved and whole, or
  // emptied in place right after a look at the name. (A move inside the emptying call itself is the stated limit.)
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const aside = path.join(dir, 'aside.part');
  let moved = null;
  const seen = refusedWithUnremovableName(dir, { during: (kind, staging) => {
    if (kind === 'fstat' && moved === null && fs.existsSync(staging)) { moved = fs.readFileSync(staging); fs.renameSync(staging, aside); }
  } });
  assert.ok(seen.failed >= 1, 'the removal failed');
  const truncations = seen.events.filter((event) => event === 'truncate staged').length;
  if (moved !== null) {
    assert.ok(fs.readFileSync(aside).equals(moved) && moved.length > 0, 'the moved file is whole');
    assert.equal(truncations, 0, `nothing emptied: ${seen.events.join(' → ')}`);
    assert.equal(fs.existsSync(seen.staging), false);
  } else {
    assert.equal(truncations, 1, `emptied once: ${seen.events.join(' → ')}`);
    const at = seen.events.indexOf('truncate staged');
    assert.equal(seen.events[at - 1], 'lstat staging name', `emptied right after looking at the name: ${seen.events.join(' → ')}`);
    assert.equal(fs.statSync(seen.staging).size, 0, 'the staged file under its name is empty');
  }
});

test('#363 t12: a failed write whose staging name cannot be removed, and that nothing else touches, empties the staged file right after looking at its name', () => {
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const record = fs.readFileSync(file(dir));
  const seen = refusedWithUnremovableName(dir);
  assert.ok(seen.failed >= 1, 'the removal failed');
  assert.equal(seen.events.filter((event) => event === 'truncate staged').length, 1, `emptied once: ${seen.events.join(' → ')}`);
  assert.equal(seen.events[seen.events.indexOf('truncate staged') - 1], 'lstat staging name', `right after looking at the name: ${seen.events.join(' → ')}`);
  assert.equal(fs.statSync(seen.staging).size, 0, 'the staged file under its name is empty');
  assert.ok(fs.readFileSync(file(dir)).equals(record), 'the record is unchanged');
});

test('#363 t11: a failed write whose directory is put back, with the staged file moved inside it, while the descriptor is looked at leaves the moved file whole', (t) => {
  // (Renaming a directory while a file inside it is open is not something Windows allows.)
  if (process.platform === 'win32') { t.skip('a directory with an open file inside cannot be renamed on Windows'); return; }
  // The removal fails and the directory is swapped right then; while the clean-up looks at the descriptor, the
  // original directory is put back and the staged file moved aside inside it.
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const asideDir = `${dir}-aside`;
  const asideFile = path.join(dir, 'aside.part');
  let moved = null;
  const seen = refusedWithUnremovableName(dir, {
    onFailedRemoval: () => { fs.renameSync(dir, asideDir); fs.mkdirSync(dir); },
    during: (kind, staging) => {
      if (kind !== 'fstat' || moved !== null) return;
      fs.rmdirSync(dir);
      fs.renameSync(asideDir, dir);
      moved = fs.readFileSync(staging);
      fs.renameSync(staging, asideFile);
    },
  });
  assert.ok(seen.failed >= 1, 'the removal failed');
  assert.ok(moved && moved.length > 0, `the directory was put back and the file moved: ${seen.events.join(' → ')}`);
  assert.ok(fs.readFileSync(asideFile).equals(moved), 'the moved file is whole');
});

test('#363 t11: a failed write whose staged file has a second name keeps it whole, even when a name lookup reports one link', () => {
  // The removal fails, and a second name (a backup's link) is made to the staged file right then; the lookup of the
  // staging name reports one link (as a lookup may on some systems), the descriptor two.
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const backup = path.join(dir, 'backup.part');
  let linked = null;
  const seen = refusedWithUnremovableName(dir, {
    onFailedRemoval: (staging) => { fs.linkSync(staging, backup); linked = fs.readFileSync(backup); },
    lstatAs: (st) => { const one = Object.create(st); Object.defineProperty(one, 'nlink', { value: typeof st.nlink === 'bigint' ? 1n : 1 }); return one; },
  });
  assert.ok(seen.failed >= 1 && linked && linked.length > 0, 'the removal failed and the second name was made');
  assert.ok(fs.readFileSync(backup).equals(linked), `the second name keeps its bytes: ${seen.events.join(' → ')}`);
  assert.equal(seen.events.includes('truncate staged'), false);
});

test('#363 t11: a record read short by its last look (the file cut short for a moment) is not taken for what was first read', () => {
  // The first read finds an empty, corrupt record (kept aside); before the last look a record of other bytes is put
  // in place, and the last look's read of it ends at once (as if the file were cut short right then and put back).
  const dir = root();
  fs.writeFileSync(file(dir), '');
  const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: ['restored'] }));
  let armed = false;
  let cut = false;
  const readSync = (real) => (fd, buffer, offset, length, position) => {
    if (armed && !cut) {
      try {
        const open = fs.fstatSync(fd, { bigint: true });
        const named = fs.lstatSync(file(dir), { bigint: true });
        if (open.dev === named.dev && open.ino === named.ino) { cut = true; return 0; }
      } catch { /* not the record */ }
    }
    return real(fd, buffer, offset, length, position);
  };
  assert.throws(() => patched({ readSync }, () => appendTrainerRow(dir, row(), { at: '2026-12-01T10:00:00.000Z', beforePublish: () => {
    fs.writeFileSync(path.join(dir, 'restore.part'), newer);
    fs.renameSync(path.join(dir, 'restore.part'), file(dir));
    armed = true;
  } })), (error) => error.code === 'TRAINER_CHANGED');
  assert.equal(cut, true, 'the last look\'s read was cut short');
  assert.ok(fs.readFileSync(file(dir)).equals(newer), 'the record put in place is left as it is');
});

test('#363 t7: the record\'s name is looked at the second time while the file read is still open; a failed write removes its staging name while the staged file is still open', () => {
  // (While a descriptor is open, the file's identity cannot pass to a file made meanwhile.)
  const dir = root();
  appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
  const events = [];
  let armed = false;
  const recordFds = new Set();
  const stagingFds = new Set();
  patched({
    openSync: (real) => (target, ...rest) => {
      const fd = real(target, ...rest);
      if (armed && target === file(dir)) recordFds.add(fd);
      if (isStaging(target) && (rest[0] & fs.constants.O_CREAT)) stagingFds.add(fd);
      return fd;
    },
    lstatSync: (real) => (target, ...rest) => { if (armed && target === file(dir)) events.push('look at the record'); if (isStaging(target)) events.push('look at the staging name'); return real(target, ...rest); },
    closeSync: (real) => (fd) => { if (recordFds.delete(fd)) events.push('close the record'); if (stagingFds.delete(fd)) events.push('close the staged file'); return real(fd); },
    unlinkSync: (real) => (target) => { if (isStaging(target)) events.push('remove the staging name'); return real(target); },
  }, () => {
    appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => { armed = true; } });
    const last = events.lastIndexOf('look at the record');
    assert.ok(last > 0 && events.indexOf('close the record', events.indexOf('look at the record')) > last, events.join(' / '));
    events.length = 0;
    armed = false;
    assert.throws(() => appendTrainerRow(dir, row({ at: '2026-12-01T10:02:00.000Z' }), { at: '2026-12-01T10:02:00.000Z', beforePublish: () => { throw Object.assign(new Error('refused'), { code: 'REFUSED' }); } }),
      (error) => error.code === 'REFUSED');
    const removed = events.indexOf('remove the staging name');
    assert.ok(removed >= 0 && removed < events.indexOf('close the staged file'), events.join(' / '));
  });
  assert.deepEqual(fs.readdirSync(dir), [TRAINER_FILE]);
});

test('#363 t5: the new bytes are synced in the very file that becomes the record, before the last look', () => {
  for (const kind of ['absent', 'good']) {
    const dir = root();
    if (kind === 'good') appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
    const syncs = [];
    let staged = null;
    // (Identities as bigints: a file id rounded to a double is not exact on every file system.)
    const idOf = (st) => ({ dev: st.dev, ino: st.ino, size: st.size });
    patched({ fsyncSync: (real) => (fd) => { syncs.push(idOf(fs.fstatSync(fd, { bigint: true }))); return real(fd); } },
      () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', beforePublish: () => {
        const names = fs.readdirSync(dir).filter((entry) => isStaging(path.join(dir, entry)));
        assert.equal(names.length, 1);
        staged = { ...idOf(fs.statSync(path.join(dir, names[0]), { bigint: true })), synced: syncs.length };
      } }));
    const record = idOf(fs.statSync(file(dir), { bigint: true }));
    assert.ok(staged.synced >= 1, `${kind}: synced before the last look`);
    assert.deepEqual([syncs[staged.synced - 1], { dev: staged.dev, ino: staged.ino, size: staged.size }], [record, record], kind);
  }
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

// #378: the wall time of each step of a write, a platform diagnostic of the lab service (the lab-gate event).
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const STEPS = ['read', 'build', 'stage', 'look', 'publish'];
const timedOk = (timing, keys) => { assert.deepEqual(Object.keys(timing), keys); assert.ok(Object.values(timing).every((ms) => Number.isFinite(ms) && ms >= 0), JSON.stringify(timing)); };

test('#378 the steps of a write are timed where they run: the sync in the staging, the rename in the publication, and not the test seams', () => {
  for (const kind of ['absent', 'good']) {
    const dir = root();
    if (kind === 'good') appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z'));
    const timing = {};
    const started = performance.now();
    patched({ fsyncSync: (real) => (fd) => { pause(40); return real(fd); }, renameSync: (real) => (from, to) => { if (isStaging(from)) pause(40); return real(from, to); } },
      () => appendTrainerRow(dir, row({ at: '2026-12-01T10:01:00.000Z' }), { at: '2026-12-01T10:01:00.000Z', timing, afterRead: () => pause(40), beforePublish: () => pause(40) }));
    const wall = performance.now() - started;
    timedOk(timing, STEPS);
    assert.ok(timing.stage >= 35 && timing.publish >= 35, `${kind}: ${JSON.stringify(timing)}`);
    // The seams' 80 ms are in the wall time and in no step.
    assert.ok(wall - Object.values(timing).reduce((sum, ms) => sum + ms, 0) >= 70, `${kind}: ${wall} ms, ${JSON.stringify(timing)}`);
  }
  // A corrupt file: keeping it aside is a step of its own.
  const dir = root();
  fs.writeFileSync(file(dir), '{"schemaVersion":1,');
  const timing = {};
  appendTrainerRow(dir, row(), { at: '2026-12-01T10:00:00.000Z', timing });
  timedOk(timing, ['read', 'keep', ...STEPS.slice(1)]);
});

test('#378 a write that fails keeps the time of the steps it began, the failing one included; a timing object that cannot be written changes nothing', () => {
  const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: [] }));
  // Refused once read.
  const later = root();
  fs.writeFileSync(file(later), newer);
  let timing = {};
  assert.throws(() => appendTrainerRow(later, row(), { at: '2026-12-01T10:00:00.000Z', timing }), (error) => error.code === 'TRAINER_NEWER');
  timedOk(timing, ['read']);
  // Changed under the last look: the look is the refusal alone, and the staged file's removal is a step of its own.
  const changed = root();
  appendTrainerRow(changed, row(), at('2026-12-01T10:00:00.000Z'));
  timing = {};
  assert.throws(() => patched({ unlinkSync: (real) => (target) => { if (isStaging(target)) pause(60); return real(target); } },
    () => appendTrainerRow(changed, row(), { at: '2026-12-01T10:01:00.000Z', timing, beforePublish: () => fs.writeFileSync(file(changed), newer) })),
  (error) => error.code === 'TRAINER_CHANGED');
  timedOk(timing, ['read', 'build', 'stage', 'look', 'cleanup']);
  assert.ok(timing.cleanup >= 50, JSON.stringify(timing));
  assert.equal(fs.readdirSync(changed).filter((entry) => isStaging(path.join(changed, entry))).length, 0, 'the staged file is removed');
  // The sync fails: the staging is the step that failed, and its time is kept.
  const failing = root();
  timing = {};
  assert.throws(() => patched({ fsyncSync: () => () => { pause(20); throw Object.assign(new Error('EIO'), { code: 'EIO' }); } },
    () => appendTrainerRow(failing, row(), { at: '2026-12-01T10:00:00.000Z', timing })), (error) => error.code === 'EIO');
  timedOk(timing, ['read', 'build', 'stage']);
  assert.ok(timing.stage >= 15, JSON.stringify(timing));
  // A frozen object, or a `timing` that throws when read: the row is written as without it, and a refusal is the
  // refusal.
  const throwing = () => Object.defineProperty({ at: '2026-12-01T10:00:00.000Z' }, 'timing', { enumerable: true, get() { throw new Error('read'); } });
  for (const options of [() => ({ at: '2026-12-01T10:00:00.000Z', timing: Object.freeze({}) }), throwing]) {
    const dir = root();
    assert.deepEqual(appendTrainerRow(dir, row(), options()).rows, 1);
    assert.equal(readTrainerLog(dir).doc.rows.length, 1);
    assert.throws(() => appendTrainerRow(later, row(), options()), (error) => error.code === 'TRAINER_NEWER');
  }
  // The row itself, or the options, passed as `timing`: the row is written and read back as it was given, and
  // neither is written to.
  const self = root();
  const given = row();
  appendTrainerRow(self, given, { at: '2026-12-01T10:00:00.000Z', timing: given });
  assert.deepEqual([given, readTrainerLog(self).doc.rows], [row(), [row()]]);
  const options = { at: '2026-12-01T10:01:00.000Z' };
  options.timing = options;
  appendTrainerRow(self, row({ at: '2026-12-01T10:01:00.000Z' }), options);
  assert.deepEqual(Object.keys(options), ['at', 'timing']);
  assert.equal(readTrainerLog(self).doc.rows.length, 2);
});

test('#378 a clock that cannot be read, at any step of a write, changes neither the write nor its refusal: the write reports no step', () => {
  const real = performance.now.bind(performance);
  // The clock reads of one write, counted; then every one of them made to fail in turn (and every one after it).
  const reads = (run) => {
    let calls = 0;
    performance.now = () => { calls += 1; return real(); };
    try { run(); } catch { /* counted */ } finally { delete performance.now; }
    return calls;
  };
  const failingFrom = (from, run) => {
    let calls = 0;
    performance.now = () => { calls += 1; if (calls >= from) throw new Error('no clock'); return real(); };
    try { return run(); } finally { delete performance.now; }
  };
  const newer = Buffer.from(JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: [] }));
  const later = root();
  fs.writeFileSync(file(later), newer);
  const cases = {
    written: { make: () => { const dir = root(); appendTrainerRow(dir, row(), at('2026-12-01T10:00:00.000Z')); return dir; }, at: '2026-12-01T10:01:00.000Z' },
    newer: { make: () => later, at: '2026-12-01T10:00:00.000Z' },
  };
  for (const [name, { make, at: when }] of Object.entries(cases)) {
    const target = make();
    const count = reads(() => appendTrainerRow(target, row({ at: when }), { at: when, timing: {} }));
    assert.ok(count >= (name === 'written' ? 10 : 2), `${name}: ${count} clock reads`);
    for (let from = 1; from <= count; from += 1) {
      const dir = make();
      const timing = {};
      if (name === 'newer') {
        assert.throws(() => failingFrom(from, () => appendTrainerRow(dir, row({ at: when }), { at: when, timing })), (error) => error.code === 'TRAINER_NEWER', `read ${from}`);
        assert.ok(fs.readFileSync(file(dir)).equals(newer));
      } else {
        // The last read is the one right after the publication.
        assert.equal(failingFrom(from, () => appendTrainerRow(dir, row({ at: when }), { at: when, timing })).rows, 2, `read ${from}`);
        assert.equal(readTrainerLog(dir).doc.rows.length, 2, `read ${from}`);
      }
      assert.deepEqual(timing, {}, `${name}, read ${from}: no step at all`);
    }
  }
});

test('#378 the options of a write are read as they were: inherited or not enumerable, and nothing else of the object', () => {
  // Inherited.
  const inherited = root();
  appendTrainerRow(inherited, row(), Object.create({ at: '2026-12-01T10:00:00.000Z' }));
  // Not enumerable, and an option this function does not take that throws when read.
  const hidden = root();
  const options = Object.defineProperty({}, 'at', { value: '2026-12-01T10:00:00.000Z', enumerable: false });
  Object.defineProperty(options, 'other', { enumerable: true, get() { throw new Error('read'); } });
  appendTrainerRow(hidden, row(), options);
  assert.deepEqual([readTrainerLog(inherited).doc.rows.length, readTrainerLog(hidden).doc.rows.length], [1, 1]);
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

test('#363 t5: a date before the year 0000 or after 9999 is written signed, as ISO 8601 writes it', (t) => {
  inZone(t, 'UTC', () => new Date('0000-01-02T10:00:00.000Z').getFullYear() === 0, () => {
    const when = '0000-01-02T10:00:00.000Z';
    const read = { status: 'ok', doc: { schemaVersion: 1, kind: 'lab-trainer', createdAt: when, dropped: 0, lastDroppedAt: null, rows: [row({ at: when })] } };
    const week = summarizeTrainer(read, { now: Date.parse('0000-01-02T12:00:00.000Z'), period: '7d', current });
    assert.deepEqual([week.byDay[0].date, week.byDay[4].date, week.byDay[5].date, week.byDay.at(-1).date, week.retention.oldestKeptDate],
      ['-000001-12-27', '-000001-12-31', '0000-01-01', '0000-01-02', '0000-01-02']);
    const late = summarizeTrainer({ status: 'ok', doc: { ...read.doc, rows: [] } }, { now: Date.parse('+010000-01-03T12:00:00.000Z'), period: '7d', current });
    assert.deepEqual([late.byDay[0].date, late.byDay.at(-1).date], ['9999-12-28', '+010000-01-03']);
  });
});
