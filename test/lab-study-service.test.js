// The solver lab inside a real study service child: what the service's stop does when the lab cannot confirm its
// worker gone (#359), and how long one content release holds the drill lock there, the in-lock ownership proof
// included (#361; on Windows that proof is PowerShell children, so this is where the number means something).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { studyBudget } from './helpers/platform.js';
import { descriptorPath, lockPath, launch, request } from './helpers/study-service-fixtures.mjs';

const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const READS = 12;
const STOP_BUDGET = studyBudget({ coldStarts: 2, warmCalls: 4, extraMs: 30_000 });
const READ_BUDGET = studyBudget({ coldStarts: 1, warmCalls: READS + 10, extraMs: 60_000 });

const absent = (file) => { try { fs.lstatSync(file); return false; } catch (error) { return error.code === 'ENOENT'; } };

// The service's stderr and its diagnostic events go to the platform diagnostics directory. CI already sets one (and
// prints it after the run); a local run gets its own. Only what was appended after the launch is read back: the CI
// files are shared with every other test, and pids are reused.
async function launchWithDiagnostics(t, options = {}) {
  const before = process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS;
  const dir = before ?? createOwnedTempDir('holdem-lab-diagnostics');
  const files = { log: path.join(dir, 'study-children.log'), events: path.join(dir, 'events.jsonl'), proofs: path.join(dir, 'proofs.jsonl') };
  const starts = Object.fromEntries(Object.entries(files).map(([key, file]) => [key, fs.existsSync(file) ? fs.statSync(file).size : 0]));
  process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = dir;
  let launched;
  try { launched = await launch(t, options); }
  finally { if (before === undefined) delete process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS; else process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = before; }
  const appended = (key) => (fs.existsSync(files[key]) ? fs.readFileSync(files[key]).subarray(starts[key]).toString('utf8') : '');
  const rows = (key) => appended(key).split('\n').filter(Boolean).flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; } });
  return { ...launched, appended, rows };
}

test('#359: a stop whose listener close rejects still removes the descriptor and the lock, says why, and the next start succeeds', { timeout: STOP_BUDGET }, async (t) => {
  // The seam makes the listener's close reject after the listener is closed, as it does when the lab's worker could
  // not be confirmed gone.
  const { storeDir, handle, api, appended } = await launchWithDiagnostics(t, { testOptions: { closeFailure: true } });
  const result = await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  assert.deepEqual(result, { stopped: true, alreadyStopped: false });
  assert.equal(absent(descriptorPath(storeDir)), true, 'descriptor left behind');
  assert.equal(absent(lockPath(storeDir)), true, 'study lock left behind');
  const log = appended('log');
  assert.ok(log.split('\n').includes(`STUDY_CHILD_CLOSE LAB_FAILED pid=${handle.pid}`), `the service did not report the failed close:\n${log}`);
  // Nothing of it stands in the way of the next service.
  const second = await launch(t, {}, storeDir);
  assert.notEqual(second.handle.instanceId, handle.instanceId);
});

test('#361: a lab content release in a real service holds the drill lock for the ownership proof and the record, and says how long', { timeout: READ_BUDGET }, async (t) => {
  const { handle, token, rows } = await launchWithDiagnostics(t);
  const port = Number(new URL(handle.studyUrl).port);
  const call = async (method, route, body) => {
    const answer = await request(port, token, route, { method, body, headers: body ? { 'content-type': 'application/json' } : {} });
    return { status: answer.status, ...answer.body };
  };
  const spot = await call('POST', '/api/lab/spot', RIVER);
  assert.equal(spot.status, 200, JSON.stringify(spot));
  let solve = (await call('POST', '/api/lab/solve', { spotId: spot.spotId })).solve;
  for (let k = 0; solve.state === 'running'; k += 1) {
    assert.ok(k < 600, 'the solve did not stand still');
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    solve = (await call('GET', `/api/lab/solve?id=${solve.solveId}`)).solve;
  }
  assert.equal(solve.state, 'done');
  const took = [];
  for (let k = 0; k < READS; k += 1) {
    const started = performance.now();
    const node = await call('POST', '/api/lab/node', { solveId: solve.solveId, path: [], revision: solve.revision });
    took.push(performance.now() - started);
    assert.equal(node.status, 200, JSON.stringify(node));
  }
  // One event per release (the spot and every read). The service writes it once the drill lock is released, which
  // is after the answer has gone out (the hold includes the release): the last one may come a moment after it.
  const lockEvents = () => rows('events').filter((row) => row.kind === 'lab-gate' && row.pid === handle.pid);
  let gates = lockEvents();
  for (const until = performance.now() + 10_000; gates.length < READS + 1 && performance.now() < until; gates = lockEvents()) {
    await new Promise((resolve) => { setTimeout(resolve, 50); });
  }
  assert.ok(gates.length >= READS + 1, `${gates.length} lab-gate events`);
  for (const row of gates) assert.ok(Number.isFinite(row.heldMs) && Number.isFinite(row.proofMs) && row.heldMs >= row.proofMs && row.proofMs >= 0, JSON.stringify(row));
  const summary = (values) => {
    const sorted = [...values].sort((a, b) => a - b);
    const at = (share) => sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
    return `n=${sorted.length} p50=${Math.round(at(0.5))} p90=${Math.round(at(0.9))} max=${Math.round(sorted.at(-1))}`;
  };
  // The ownership proofs the service made to answer (on Windows: PowerShell children, in and out of the lock).
  const proofs = rows('proofs').filter((row) => row.pid === handle.pid && row.phase === 'beforeRequest');
  t.diagnostic(`#361 ${process.platform} node ${process.versions.node}: drill lock held ms ${summary(gates.map((row) => row.heldMs))}`
    + ` | of it the proof ms ${summary(gates.map((row) => row.proofMs))}`
    + ` | without the proof ms ${summary(gates.map((row) => row.heldMs - row.proofMs))}`
    + ` | whole read ms ${summary(took)}`
    + (proofs.length ? ` | proof children ms ${summary(proofs.map((row) => row.ms))}` : ''));
});

const TRAINER_SAMPLES = 3;
const TRAINER_BUDGET = studyBudget({ coldStarts: 1, warmCalls: 4 * TRAINER_SAMPLES + 10, extraMs: 60_000 });
const TRAINER_BOUND = 2 * 1024 * 1024;

test('#363: an answer recorded against a full trainer record in a real service: which bound cuts it, and how long the record takes inside the drill lock', { timeout: TRAINER_BUDGET }, async (t) => {
  const { handle, token, rows, storeDir } = await launchWithDiagnostics(t);
  const port = Number(new URL(handle.studyUrl).port);
  const call = async (method, route, body) => {
    const answer = await request(port, token, route, { method, body, headers: body ? { 'content-type': 'application/json' } : {} });
    return { status: answer.status, ...answer.body };
  };
  const spot = await call('POST', '/api/lab/spot', RIVER);
  assert.equal(spot.status, 200, JSON.stringify(spot));
  let solve = (await call('POST', '/api/lab/solve', { spotId: spot.spotId })).solve;
  for (let k = 0; solve.state === 'running'; k += 1) {
    assert.ok(k < 600, 'the solve did not stand still');
    await new Promise((resolve) => { setTimeout(resolve, 50); });
    solve = (await call('GET', `/api/lab/solve?id=${solve.solveId}`)).solve;
  }
  const file = path.join(storeDir, '.training', 'lab-trainer.json');
  const read = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const timed = () => rows('events').filter((row) => row.kind === 'lab-gate' && row.pid === handle.pid && Number.isFinite(row.trainerMs));
  // One answer to a new question (a resend writes no row): its row, and the lab-gate event of its release.
  const answerOne = async () => {
    const deal = await call('POST', '/api/lab/deal', { solveId: solve.solveId });
    assert.equal(deal.status, 200, JSON.stringify(deal));
    const seen = timed().length;
    const started = Date.now();
    const answer = await call('POST', '/api/lab/answer', { questionId: deal.question.questionId, action: 0 });
    const ended = Date.now();
    assert.deepEqual([answer.status, answer.recorded], [200, true], JSON.stringify(answer));
    // Written once the drill lock is released, after the reply: the last event may come a moment later.
    let events = timed();
    for (const until = performance.now() + 10_000; events.length <= seen && performance.now() < until; events = timed()) await new Promise((resolve) => { setTimeout(resolve, 20); });
    assert.equal(events.length, seen + 1, 'one timed lab-gate event for the answer (the deal\'s carries no trainerMs)');
    const doc = read();
    const last = doc.rows.at(-1);
    assert.deepEqual(last.question.hand, deal.question.hand, 'the newest row is this answer');
    assert.ok(Date.parse(last.at) >= started - 1000 && Date.parse(last.at) <= ended + 1000);
    return { doc, event: events.at(-1) };
  };
  // A real row of this service, the pattern of both fixtures.
  const pattern = (await answerOne()).doc.rows[0];
  const document = (list, dropped = 0) => Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'lab-trainer', createdAt: pattern.at, dropped, lastDroppedAt: null, rows: list }));
  // ① Fewer than 2,000 rows, a byte or so under the 2 MiB bound: the new row is cut for by bytes. (Rows padded to that
  // size: the record keeps rows as they are, and what costs is their bytes.)
  const nearBytes = () => {
    const room = TRAINER_BOUND - Buffer.byteLength(JSON.stringify(pattern)) / 2;
    // As many rows as fit under the bound unpadded, a few less (a real row's size depends on the question dealt, about
    // 1.1 KB: some 1,900 rows), and never 2,000: the rows bound must not be the one that cuts.
    const count = Math.min(1990, Math.floor(room / (Buffer.byteLength(JSON.stringify({ ...pattern, pad: '' })) + 1)) - 8);
    const base = document(Array.from({ length: count }, () => ({ ...pattern, pad: '' }))).length;
    const each = Math.floor((room - base) / count);
    const list = Array.from({ length: count }, () => ({ ...pattern, pad: 'x'.repeat(each) }));
    list[0].pad += 'x'.repeat(Math.floor(room - document(list).length));
    return list;
  };
  // ② Exactly 2,000 small rows, well under the byte bound: the new row is cut for by rows.
  const fullRows = () => { const { versions: _v, ...small } = pattern; return Array.from({ length: 2000 }, () => ({ ...small })); };
  const measured = { bytes: [], rows: [] };
  for (const [name, make] of [['bytes', nearBytes], ['rows', fullRows]]) {
    for (let k = 0; k < TRAINER_SAMPLES; k += 1) {
      // A fixture of its own for every sample.
      const list = make();
      const before = document(list, 5);
      if (name === 'bytes') assert.ok(list.length < 2000 && before.length <= TRAINER_BOUND && before.length > TRAINER_BOUND - Buffer.byteLength(JSON.stringify(pattern)), `${before.length} bytes, ${list.length} rows`);
      else assert.ok(list.length === 2000 && before.length < TRAINER_BOUND - 2 * Buffer.byteLength(JSON.stringify(pattern)), `${before.length} bytes`);
      fs.writeFileSync(file, before);
      const { doc, event } = await answerOne();
      if (name === 'bytes') assert.ok(doc.rows.length < list.length + 1 && doc.dropped > 5 && fs.statSync(file).size <= TRAINER_BOUND, `${doc.rows.length} rows kept, ${doc.dropped} dropped`);
      else assert.deepEqual([doc.rows.length, doc.dropped], [2000, 6]);
      measured[name].push({ trainerMs: event.trainerMs, heldMs: event.heldMs, proofMs: event.proofMs, bytes: before.length, rows: list.length });
    }
  }
  const line = (name) => `${name}: ${measured[name].map((m) => `trainer ${m.trainerMs} ms (held ${m.heldMs}, proof ${m.proofMs}; ${m.rows} rows, ${m.bytes} bytes)`).join(' | ')}`;
  t.diagnostic(`#363 ${process.platform} node ${process.versions.node}: ${line('bytes')} || ${line('rows')}`);
  // The bound the design set: the record's whole share of an answer's hold (read, check, cut, write, publish).
  for (const name of ['bytes', 'rows']) {
    const sorted = measured[name].map((m) => m.trainerMs).sort((a, b) => a - b);
    assert.ok(sorted[Math.floor(sorted.length / 2)] <= 150, `${name}: median trainerMs ${sorted.join(', ')}`);
  }
});
