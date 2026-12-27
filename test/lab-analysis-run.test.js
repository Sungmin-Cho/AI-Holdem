// The course of an analysis and its record on disk (#545 PR-A; tools/lab-analysis.js, tools/lab-analysis-store.js), with a
// solver, a gate and a clock of the tests' own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAnalysis } from '../tools/lab-analysis.js';
import { readAnalysis, writeAnalysis } from '../tools/lab-analysis-store.js';
import { notSolved } from '../training/solver/analysis-record.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { plannedRow, solvedRow } from './helpers/lab-analysis-rows.mjs';

const coded = (code) => Object.assign(new Error(code), { code });
const GAME = '22222222-2222-4222-8222-222222222222';
const DOC = { gameId: GAME, meta: { createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:01.000Z', savedAt: null, solveMs: 0 }, game: { seats: 6, hands: 3, unreadableHands: 0 } };

function setting(rows, { solve, commit = () => {} } = {}) {
  const saved = [];
  const steps = [];
  let live = true;
  const plans = new Map(rows.filter((row) => row.status === 'pending').map((row) => [row.id, { of: row.id }]));
  let clock = 0;
  const run = runAnalysis({ rows, plans, alive: () => live, now: () => (clock += 5), onStep: (row) => steps.push(nameOf(row)),
    solve: async (row, plan) => { assert.deepEqual(plan, { of: row.id }); return solve(row); },
    commit: async (meta) => { await commit(saved.length); saved.push({ ...meta, rows: structuredClone(rows) }); } });
  return { run, saved, steps, end: () => { live = false; } };
}
// Four decisions of one hand, called by their places: a, x (nothing to solve), b, c.
const NAMES = { '1:0': 'a', '1:1': 'x', '1:2': 'b', '1:3': 'c' };
const nameOf = (row) => (row === null ? null : NAMES[row.id]);
const three = () => [plannedRow({ at: 0 }), plannedRow({ at: 1, status: 'excluded', reason: 'multiway' }), plannedRow({ at: 2 }), plannedRow({ at: 3 })];
const statuses = (rows) => rows.map((row) => `${nameOf(row)}:${row.status}`).join(' ');
const solvedAs = (row) => ({ ...solvedRow({ loss: 0.1 }), id: row.id, at: row.at });

test('a run puts the plan on record first, then each decision as it is solved', async () => {
  const { run, saved, steps } = setting(three(), { solve: (row) => solvedAs(row) });
  assert.deepEqual(await run, { state: 'done', code: null });
  assert.deepEqual(saved.map((at) => statuses(at.rows)), ['a:pending x:excluded b:pending c:pending', 'a:solved x:excluded b:pending c:pending',
    'a:solved x:excluded b:solved c:pending', 'a:solved x:excluded b:solved c:solved']);
  assert.deepEqual(steps, ['a', 'b', 'c', null]);
  assert.deepEqual(saved.map((at) => at.solveMs), [0, 5, 10, 15]);
});

test('a decision that is settled as another one is put on record is not solved once more', async () => {
  const rows = three();
  // (Another listener of the store solved `b` in the meantime: the commit that finds it says so in the rows.)
  const { run, saved, steps } = setting(rows, { solve: (row) => solvedAs(row), commit: (nth) => { if (nth === 1) rows[2] = { ...solvedAs(rows[2]), frequency: 1 }; } });
  assert.deepEqual(await run, { state: 'done', code: null });
  assert.deepEqual([steps, saved.length, rows[2].frequency], [['a', 'c', null], 3, 1]);
});

test('a decision that fails is not solved and the next one comes; a solver that cannot be ended ends the run', async () => {
  const rows = three();
  const one = setting(rows, { solve: (row) => { if (nameOf(row) === 'b') throw coded('LAB_FAILED'); return notSolved(row, 'deadline'); } });
  assert.deepEqual(await one.run, { state: 'done', code: null });
  assert.deepEqual(rows.map((row) => [nameOf(row), row.cause]), [['a', 'deadline'], ['x', null], ['b', 'failed'], ['c', 'deadline']]);
  const again = three();
  const two = setting(again, { solve: (row) => { if (nameOf(row) === 'b') throw coded('LAB_STUCK'); return notSolved(row, 'deadline'); } });
  assert.deepEqual(await two.run, { state: 'failed', code: 'LAB_STUCK' });
  assert.equal(statuses(again), 'a:not-solved x:excluded b:pending c:pending');
  // So does the gate that does not let it be solved.
  for (const code of ['GRID_LOCKED', 'STUDY_BUSY']) {
    const kept = three();
    const shut = setting(kept, { solve: (row) => { if (nameOf(row) === 'b') throw coded(code); return notSolved(row, 'deadline'); } });
    assert.deepEqual(await shut.run, { state: 'stopped', code });
    assert.equal(statuses(kept), 'a:not-solved x:excluded b:pending c:pending');
    assert.equal(shut.saved.length, 2);
  }
});

test('what the gate refuses is not kept: the decision is as it was, and the run says why it stopped', async () => {
  for (const [code, state] of [['GRID_LOCKED', 'stopped'], ['STUDY_BUSY', 'stopped'], ['LAB_ANALYSIS_UNWRITTEN', 'failed'], ['SOMETHING_ELSE', 'failed']]) {
    const rows = three();
    const { run, saved } = setting(rows, { solve: (row) => solvedAs(row), commit: (n) => { if (n === 2) throw coded(code); } });
    assert.deepEqual(await run, { state, code: code === 'SOMETHING_ELSE' ? 'LAB_FAILED' : code });
    assert.equal(saved.length, 2);
    assert.equal(statuses(rows), 'a:solved x:excluded b:pending c:pending');
  }
  // From the very first: nothing is solved.
  let solved = 0;
  const { run } = setting(three(), { solve: () => { solved += 1; }, commit: () => { throw coded('GRID_LOCKED'); } });
  assert.deepEqual(await run, { state: 'stopped', code: 'GRID_LOCKED' });
  assert.equal(solved, 0);
});

test('a run that is no longer the service\'s writes nothing more, wherever it was', async () => {
  const rows = three();
  const during = setting(rows, { solve: (row) => { if (nameOf(row) === 'b') during.end(); return solvedAs(row); } });
  assert.equal(await during.run, null);
  assert.equal(during.saved.length, 2);
  assert.equal(statuses(rows), 'a:solved x:excluded b:pending c:pending');
  const failing = setting(three(), { solve: () => { failing.end(); throw coded('LAB_NOT_FOUND'); } });
  assert.equal(await failing.run, null);
  assert.equal(failing.saved.length, 1);
  const saving = setting(three(), { solve: (row) => row, commit: (n) => { if (n === 1) { saving.end(); throw coded('LAB_NOT_FOUND'); } } });
  assert.equal(await saving.run, null);
  assert.equal(saving.saved.length, 1);
});

// ---- on disk ---------------------------------------------------------------------------------------------------------

test('a record is read back as it was written, whole or not at all', () => {
  const root = path.join(createOwnedTempDir('lab-analysis-store'), '.training');
  fs.mkdirSync(root);
  assert.deepEqual(readAnalysis(root, GAME), { state: 'absent', doc: null });
  const decisions = [solvedRow({ loss: 0.1 }), plannedRow()];
  writeAnalysis(root, { ...DOC, decisions });
  const file = path.join(root, 'solver', 'analysis', 'v1', `${GAME}.json`);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), [`${GAME}.json`], 'no temporary file is left');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const { state, doc } = readAnalysis(root, GAME);
  assert.equal(state, 'ok');
  assert.deepEqual(doc.decisions, decisions);
  writeAnalysis(root, { ...DOC, decisions: [] });
  assert.deepEqual(readAnalysis(root, GAME).doc.decisions, []);
  // A document that is not one of the module's is refused before the one on disk is touched.
  assert.throws(() => writeAnalysis(root, { ...DOC, decisions: [{ ...plannedRow(), value: 1 }] }));
  assert.equal(readAnalysis(root, GAME).state, 'ok');
  for (const text of ['', '{', '[]', '{"schemaVersion":1}', '\ufffe']) { fs.writeFileSync(file, text); assert.deepEqual(readAnalysis(root, GAME), { state: 'corrupt', doc: null }, text); }
  fs.writeFileSync(file, Buffer.from([0x7b, 0xff, 0x7d]));
  assert.equal(readAnalysis(root, GAME).state, 'corrupt');
  fs.writeFileSync(file, '{"schemaVersion":2}');
  assert.deepEqual(readAnalysis(root, GAME), { state: 'newer', doc: null });
});

test('what cannot be read is not called broken, and a game id is one', (t) => {
  const root = path.join(createOwnedTempDir('lab-analysis-store'), '.training');
  fs.mkdirSync(path.join(root, 'solver', 'analysis', 'v1', `${GAME}.json`), { recursive: true });
  assert.deepEqual(readAnalysis(root, GAME), { state: 'unavailable', doc: null }, 'a directory in its place');
  for (const id of ['', '..', '../x', 'a/b', GAME.toUpperCase() + 'x', null, `${GAME}\0`]) {
    assert.throws(() => readAnalysis(root, id), { code: 'NOT_FOUND' }, String(id));
    assert.throws(() => writeAnalysis(root, { ...DOC, gameId: id, decisions: [] }), { code: 'NOT_FOUND' }, String(id));
  }
  if (process.platform === 'win32') return t.diagnostic('no links here');
  const other = path.join(createOwnedTempDir('lab-analysis-store'), 'elsewhere');
  fs.mkdirSync(other);
  const linked = path.join(createOwnedTempDir('lab-analysis-store'), '.training');
  fs.mkdirSync(linked);
  fs.symlinkSync(other, path.join(linked, 'solver'));
  assert.equal(readAnalysis(linked, GAME).state, 'unavailable');
  assert.throws(() => writeAnalysis(linked, { ...DOC, decisions: [] }), { code: 'UNSAFE_PATH' });
  assert.deepEqual(fs.readdirSync(other), [], 'nothing is written through a link');
});
