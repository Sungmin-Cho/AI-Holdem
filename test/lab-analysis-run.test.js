// The course of an analysis and its record on disk (#545 PR-A; tools/lab-analysis.js, tools/lab-analysis-store.js), with a
// solver, a gate and a clock of the tests' own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runAnalysis, solvePair } from '../tools/lab-analysis.js';
import { ANALYSES_LIMITS, readAnalyses, readAnalysis, writeAnalysis } from '../tools/lab-analysis-store.js';
import { documentText, unanswered } from '../training/solver/analysis-record.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { PAID, POSTFLOP, PRIZED, WTA, plannedRow, solvedRow } from './helpers/lab-analysis-rows.mjs';

const coded = (code) => Object.assign(new Error(code), { code });
const GAME = '22222222-2222-4222-8222-222222222222';
const DOC = { gameId: GAME, meta: { createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:01.000Z', savedAt: null, solveMs: 0 }, game: { seats: 6, hands: 3, unreadableHands: 0 } };

function setting(rows, { solve, commit = () => {} } = {}) {
  const saved = [];
  const steps = [];
  let live = true;
  const plans = new Map(rows.filter((row) => row.status === 'pending').map((row) => [row.id, planOf({ of: row.id })]));
  let clock = 0;
  const run = runAnalysis({ rows, plans, alive: () => live, now: () => (clock += 5), onStep: (row) => steps.push(nameOf(row)),
    // (Of one solve each: the plan says whose it is.)
    solve: async (plan, side) => { assert.deepEqual([plan, side], [planOf({ of: plan.of }), 'chip']); return solve(rows.find((row) => row.id === plan.of)); },
    commit: async (meta) => { await commit(saved.length); saved.push({ ...meta, rows: structuredClone(rows) }); } });
  return { run, saved, steps, end: () => { live = false; } };
}
const planOf = (fields) => ({ kind: 'postflop', prizes: WTA, prize: null, chipsBb: 100, ...fields });
// What a solve that gives a value says of it (analysis-record.js).
const { prize: _none, ...SOLVED_TO } = POSTFLOP;
const answered = (gap = 0.1, fields = {}) => ({ cause: null, detail: null, measured: SOLVED_TO, value: { gap, chosen: { kind: 'check', to: null }, best: { kind: 'check', to: null }, compared: 2, actions: 3, frequency: 0.25, outside: false,
  evBb: { chosen: 1, best: 1 + gap }, spotKeys: ['k'], ...fields } });
// Four decisions of one hand, called by their places: a, x (nothing to solve), b, c.
const NAMES = { '1:0': 'a', '1:1': 'x', '1:2': 'b', '1:3': 'c' };
const nameOf = (row) => (row === null ? null : NAMES[row.id]);
const three = () => [plannedRow({ at: 0 }), plannedRow({ at: 1, status: 'excluded', reason: 'multiway' }), plannedRow({ at: 2 }), plannedRow({ at: 3 })];
const statuses = (rows) => rows.map((row) => `${nameOf(row)}:${row.status}`).join(' ');
const solvedAs = (row) => ({ ...solvedRow({ loss: 0.1 }), id: row.id, at: row.at, decisionId: row.decisionId, input: row.input });

test('a run puts the plan on record first, then each decision as it is solved', async () => {
  const { run, saved, steps } = setting(three(), { solve: () => answered() });
  assert.deepEqual(await run, { state: 'done', code: null });
  assert.deepEqual(saved.map((at) => statuses(at.rows)), ['a:pending x:excluded b:pending c:pending', 'a:solved x:excluded b:pending c:pending',
    'a:solved x:excluded b:solved c:pending', 'a:solved x:excluded b:solved c:solved']);
  assert.deepEqual(steps, ['a', 'b', 'c', null]);
  assert.deepEqual(saved.map((at) => at.solveMs), [0, 5, 10, 15]);
});

test('a decision that is settled as another one is put on record is not solved once more', async () => {
  const rows = three();
  // (Another listener of the store solved `b` in the meantime: the commit that finds it says so in the rows.)
  const { run, saved, steps } = setting(rows, { solve: () => answered(), commit: (nth) => { if (nth === 1) rows[2] = { ...solvedAs(rows[2]), frequency: 1 }; } });
  assert.deepEqual(await run, { state: 'done', code: null });
  assert.deepEqual([steps, saved.length, rows[2].frequency], [['a', 'c', null], 3, 1]);
});

test('a decision that fails is not solved and the next one comes; a solver that cannot be ended ends the run', async () => {
  const rows = three();
  const one = setting(rows, { solve: (row) => { if (nameOf(row) === 'b') throw coded('LAB_FAILED'); return unanswered('deadline'); } });
  assert.deepEqual(await one.run, { state: 'done', code: null });
  assert.deepEqual(rows.map((row) => [nameOf(row), row.cause]), [['a', 'deadline'], ['x', null], ['b', 'failed'], ['c', 'deadline']]);
  const again = three();
  const two = setting(again, { solve: (row) => { if (nameOf(row) === 'b') throw coded('LAB_STUCK'); return unanswered('deadline'); } });
  assert.deepEqual(await two.run, { state: 'failed', code: 'LAB_STUCK' });
  assert.equal(statuses(again), 'a:not-solved x:excluded b:pending c:pending');
  // So does the gate that does not let it be solved.
  for (const code of ['GRID_LOCKED', 'STUDY_BUSY']) {
    const kept = three();
    const shut = setting(kept, { solve: (row) => { if (nameOf(row) === 'b') throw coded(code); return unanswered('deadline'); } });
    assert.deepEqual(await shut.run, { state: 'stopped', code });
    assert.equal(statuses(kept), 'a:not-solved x:excluded b:pending c:pending');
    assert.equal(shut.saved.length, 2);
  }
});

test('what the gate refuses is not kept: the decision is as it was, and the run says why it stopped', async () => {
  for (const [code, state] of [['GRID_LOCKED', 'stopped'], ['STUDY_BUSY', 'stopped'], ['LAB_ANALYSIS_UNWRITTEN', 'failed'], ['SOMETHING_ELSE', 'failed']]) {
    const rows = three();
    const { run, saved } = setting(rows, { solve: () => answered(), commit: (n) => { if (n === 2) throw coded(code); } });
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
  const during = setting(rows, { solve: (row) => { if (nameOf(row) === 'b') during.end(); return answered(); } });
  assert.equal(await during.run, null);
  assert.equal(during.saved.length, 2);
  assert.equal(statuses(rows), 'a:solved x:excluded b:pending c:pending');
  const failing = setting(three(), { solve: () => { failing.end(); throw coded('LAB_NOT_FOUND'); } });
  assert.equal(await failing.run, null);
  assert.equal(failing.saved.length, 1);
  const saving = setting(three(), { solve: () => answered(), commit: (n) => { if (n === 1) { saving.end(); throw coded('LAB_NOT_FOUND'); } } });
  assert.equal(await saving.run, null);
  assert.equal(saving.saved.length, 1);
});

// ---- a decision's two solves ---------------------------------------------------------------------------------------

const PRIZE = Object.freeze({ spec: 'the spot with its prizes' });
const priced = planOf({ spec: 'the spot', prizes: PAID, prize: PRIZE });
const pair = async (answers, { plan = priced, over = () => false } = {}) => {
  const asked = [];
  const row = plannedRow({ at: 0, prizes: plan.prizes });
  const made = await solvePair(row, plan, { alive: () => !over(asked.length), solve: async (one, side) => { asked.push([side, one.spec]); const answer = answers[side]; if (answer instanceof Error) throw answer; return answer; } });
  return { asked: asked.map(([side, spec]) => `${side}: ${spec}`), made, row };
};

test('a decision is solved in chips, then for the prizes, and its row says what both came to', async () => {
  const { asked, made } = await pair({ chip: answered(0.3), prize: { ...answered(0.5), measured: PRIZED.postflop } });
  assert.deepEqual(asked, ['chip: the spot', 'prize: the spot with its prizes']);
  assert.deepEqual([made.status, made.side, made.value.lossBb, made.value.lossPool, made.measured.prize], ['solved', null, { chip: 0.3, prize: 0.2 }, 20_000_000, PRIZED.postflop]);
  // Where prize money is a share of the chips there is one solve.
  const alone = await pair({ chip: answered(0.3) }, { plan: planOf({ spec: 'the spot' }) });
  assert.deepEqual([alone.asked, alone.made.value.lossBb], [['chip: the spot'], { chip: 0.3, prize: 0.3 }]);
});

test('without a value in chips the prizes are not solved; without one for the prizes there is none, and what broke is named', async () => {
  const rough = { ...unanswered('memory'), cause: 'accuracy', measured: { ...SOLVED_TO, exploitability: 0.02 } };
  const rarely = { ...rough, cause: null, detail: 'line-not-reached' };
  for (const answer of [rough, rarely, unanswered('deadline'), unanswered('memory'), coded('LAB_FAILED'), new TypeError('anything')]) {
    const failed = answer instanceof Error;
    const first = await pair({ chip: answer, prize: answered() });
    assert.deepEqual(first.asked, ['chip: the spot']);
    assert.deepEqual([first.made.side, first.made.cause, first.made.value, first.made.measured === null], ['chip', failed ? 'failed' : answer.cause, null, failed || answer.measured === null]);
    const second = await pair({ chip: answered(), prize: answer });
    assert.deepEqual(second.asked.length, 2);
    assert.deepEqual([second.made.side, second.made.cause, second.made.value, second.made.measured.exploitability], ['prize', failed ? 'failed' : answer.cause, null, SOLVED_TO.exploitability]);
    assert.deepEqual(second.made.measured.prize, failed || answer.measured === null ? null : answer.measured);
  }
});

test('what ends a run is thrown from either solve, and a run that is over starts no second one', async () => {
  for (const code of ['GRID_LOCKED', 'STUDY_BUSY', 'LAB_STUCK']) {
    await assert.rejects(pair({ chip: coded(code) }), { code });
    await assert.rejects(pair({ chip: answered(), prize: coded(code) }), { code });
  }
  // Stopped or replaced while the first one was solved, or while the second one was: whatever they throw is not the decision's.
  await assert.rejects(pair({ chip: coded('LAB_NOT_FOUND') }, { over: (asked) => asked === 1 }), { code: 'LAB_NOT_FOUND' });
  await assert.rejects(pair({ chip: answered(), prize: coded('LAB_NOT_FOUND') }, { over: (asked) => asked === 2 }), { code: 'LAB_NOT_FOUND' });
  const { asked, made, row } = await pair({ chip: answered(), prize: answered() }, { over: (count) => count === 1 });
  assert.deepEqual(asked, ['chip: the spot']);
  assert.equal(made, row, 'and the decision is as it was');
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
  fs.writeFileSync(file, '{"schemaVersion":3}');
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

test('the records of every game are read in the order of their names, as far as the bounds go, and what is not read is counted', async (t) => {
  const idOf = (n) => `${String(n).padStart(8, '0')}-3333-4333-8333-333333333333`;
  const rootWith = (files) => {
    const root = path.join(createOwnedTempDir('lab-analysis-store'), '.training');
    const dir = path.join(root, 'solver', 'analysis', 'v1');
    fs.mkdirSync(dir, { recursive: true });
    for (const [name, content] of files) {
      const file = path.join(dir, name);
      if (typeof content === 'number') { fs.writeFileSync(file, ''); fs.truncateSync(file, content); } else fs.writeFileSync(file, content);
    }
    return root;
  };
  const text = (n, extra = {}) => JSON.stringify({ ...JSON.parse(documentText({ ...DOC, gameId: idOf(n), decisions: [solvedRow({ at: 1, loss: 0.1 })] })), ...extra });
  const told = async (root, limits) => { const { read, unread } = await readAnalyses(root, limits); return [read.map(({ gameId, state }) => `${Number(gameId.slice(0, 8))} ${state}`), unread]; };
  assert.deepEqual({ ...ANALYSES_LIMITS }, { files: 200, bytes: 64 * 1024 * 1024 });
  // No folder, and one with nothing of ours in it.
  const none = path.join(createOwnedTempDir('lab-analysis-store'), '.training');
  assert.deepEqual(await readAnalyses(none), { read: [], unread: 0 });
  fs.mkdirSync(none);
  assert.deepEqual(await readAnalyses(none), { read: [], unread: 0 });
  assert.deepEqual(await told(rootWith([['notes.txt', 'x'], [`.${idOf(1)}.json.77.1.tmp`, 'x'], [`${idOf(1)}.json.bak`, 'x'], [`${idOf(1).replace('4333', '1333')}.json`, 'x']])), [[], 0]);
  // Whatever one of them is, the next is read.
  const OVER = 8 * 1024 * 1024 + 1;
  const every = rootWith([[`${idOf(5)}.json`, text(5)], [`${idOf(1)}.json`, '{'], [`${idOf(2)}.json`, OVER], [`${idOf(3)}.json`, text(3, { rules: '0' })], [`${idOf(4)}.json`, '{"schemaVersion":3}']]);
  assert.deepEqual(await told(every), [['1 corrupt', '2 unavailable', '3 outdated', '4 newer', '5 ok'], 0]);
  assert.equal((await readAnalyses(every)).read[4].doc.decisions.length, 1);
  assert.equal((await readAnalyses(every)).read[2].doc, null, 'of other rules: nothing of it is used');
  // The number of files, on both sides of it.
  const three = rootWith([1, 2, 3].map((n) => [`${idOf(n)}.json`, text(n)]));
  assert.deepEqual(await told(three, { files: 3, bytes: 1e6 }), [['1 ok', '2 ok', '3 ok'], 0]);
  assert.deepEqual(await told(three, { files: 2, bytes: 1e6 }), [['1 ok', '2 ok'], 1]);
  // The bytes: read exactly, one short, and those of a broken file. What is left does not hold the next one: it and the rest wait.
  const size = Buffer.byteLength(text(1));
  assert.deepEqual(await told(three, { files: 9, bytes: 3 * size }), [['1 ok', '2 ok', '3 ok'], 0]);
  assert.deepEqual(await told(three, { files: 9, bytes: 3 * size - 1 }), [['1 ok', '2 ok'], 1]);
  const broken = rootWith([[`${idOf(1)}.json`, 'x'.repeat(size)], [`${idOf(2)}.json`, text(2)], [`${idOf(3)}.json`, text(3)]]);
  assert.deepEqual(await told(broken, { files: 9, bytes: 2 * size }), [['1 corrupt', '2 ok'], 1]);
  // One that what is left does not hold is not read to find that out.
  const taken = t.mock.method(fs, 'readSync');
  assert.deepEqual(await told(three, { files: 9, bytes: size + 10 }), [['1 ok'], 2]);
  const bytesRead = taken.mock.calls.reduce((sum, { result }) => sum + result, 0);
  taken.mock.restore();
  assert.equal(bytesRead, size);
  // One over a file's own bound is that, whatever is left of the bytes: it takes none of them.
  const large = rootWith([[`${idOf(1)}.json`, text(1)], [`${idOf(2)}.json`, OVER], [`${idOf(3)}.json`, text(3)]]);
  assert.deepEqual(await told(large, { files: 9, bytes: 2 * size }), [['1 ok', '2 unavailable', '3 ok'], 0]);
  // A turn is given up after each file, and what is thrown there ends it.
  let turns = 0;
  await readAnalyses(three, undefined, async () => { turns += 1; });
  assert.equal(turns, 3);
  await assert.rejects(readAnalyses(three, undefined, async () => { throw Object.assign(new Error('gone'), { code: 'CLIENT_GONE' }); }), { code: 'CLIENT_GONE' });
  // One that is gone by the time it is read is not there; a folder that cannot be listed is not an empty one.
  const going = rootWith([1, 2].map((n) => [`${idOf(n)}.json`, text(n)]));
  const { read, unread } = await readAnalyses(going, undefined, async () => { fs.rmSync(path.join(going, 'solver', 'analysis', 'v1', `${idOf(2)}.json`), { force: true }); });
  assert.deepEqual([read.length, unread], [1, 0]);
  const file = rootWith([]);
  fs.rmSync(path.join(file, 'solver', 'analysis', 'v1'), { recursive: true });
  fs.writeFileSync(path.join(file, 'solver', 'analysis', 'v1'), 'x');
  await assert.rejects(readAnalyses(file), { code: 'UNAVAILABLE' });
  // The bound of the files as it is.
  const many = rootWith(Array.from({ length: 201 }, (_, k) => [`${idOf(k + 1)}.json`, text(k + 1)]));
  const all = await readAnalyses(many);
  assert.deepEqual([all.read.length, all.read.at(-1).gameId, all.unread], [200, idOf(200), 1]);
  fs.rmSync(path.join(many, 'solver', 'analysis', 'v1', `${idOf(7)}.json`));
  const fits = await readAnalyses(many);
  assert.deepEqual([fits.read.length, fits.read.at(-1).gameId, fits.unread], [200, idOf(201), 0]);
  if (process.platform === 'win32') return t.diagnostic('no links here');
  const linked = path.join(createOwnedTempDir('lab-analysis-store'), '.training');
  fs.mkdirSync(linked);
  fs.symlinkSync(path.join(three, 'solver'), path.join(linked, 'solver'));
  assert.deepEqual(await told(linked), [['1 unavailable', '2 unavailable', '3 unavailable'], 0], 'nothing is read through a link');
});
