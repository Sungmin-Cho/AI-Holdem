// The solver lab inside a real study service child: what the service's stop does when the lab has not seen its solver
// child end (#359), and how long one content release holds the drill lock there, the in-lock ownership proof included
// (#361; on Windows that proof is PowerShell children, so this is where the number means something).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { skipOnWin32, studyBudget } from './helpers/platform.js';
import { descriptorPath, lockPath, launch, request } from './helpers/study-service-fixtures.mjs';
import { LAB_LIMITS } from '../tools/lab-service.js';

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
  // The seam makes the listener's close reject after the listener is closed, as it does when the lab has not
  // seen its solver child end.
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

test('#445: a service stopped in the middle of a solve ends as it does without one, and the next one of the store solves', { timeout: STOP_BUDGET }, async (t) => {
  const { storeDir, handle, token, api, appended } = await launchWithDiagnostics(t);
  const lab = (service, secret) => async (method, route, body) => {
    const answer = await request(Number(new URL(service.studyUrl).port), secret, route, { method, body, headers: body ? { 'content-type': 'application/json' } : {} });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const call = lab(handle, token);
  const { spotId } = await call('POST', '/api/lab/spot', { ...RIVER, street: 'turn', turnLine: undefined, board: RIVER.board.slice(0, 4), tree: 'big' });
  const { solve } = await call('POST', '/api/lab/solve', { spotId, iterations: 1000 });
  assert.equal(solve.state, 'running');
  assert.deepEqual(await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId }), { stopped: true, alreadyStopped: false });
  assert.deepEqual([absent(descriptorPath(storeDir)), absent(lockPath(storeDir))], [true, true]);
  // The process itself goes too: nothing of the solver holds its event loop.
  const gone = () => { try { process.kill(handle.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
  for (const until = performance.now() + 20_000; !gone(); await new Promise((resolve) => { setTimeout(resolve, 20); })) assert.ok(performance.now() < until, 'the service process is still there');
  assert.ok(!appended('log').includes('STUDY_CHILD_CLOSE'), 'its solver child was seen to end');
  const second = await launch(t, {}, storeDir);
  const next = lab(second.handle, second.token);
  const river = await next('POST', '/api/lab/spot', RIVER);
  let again = (await next('POST', '/api/lab/solve', { spotId: river.spotId, iterations: 3 })).solve;
  while (again.state === 'running') { await new Promise((resolve) => { setTimeout(resolve, 20); }); again = (await next('GET', `/api/lab/solve?id=${again.solveId}`)).solve; }
  assert.equal(again.state, 'done');
});

test('#445: a service killed in the middle of a solve leaves no solver behind, and the next one of the store solves', { timeout: STOP_BUDGET }, async (t) => {
  if (skipOnWin32(t, 'a killed service leaves its lock directory delete-pending (as in REQ-010); the child ends with its parent on Windows in lab-solver-process')) return;
  const { storeDir, handle, children, token } = await launch(t);
  const lab = (service, secret) => async (method, route, body) => {
    const answer = await request(Number(new URL(service.studyUrl).port), secret, route, { method, body, headers: body ? { 'content-type': 'application/json' } : {} });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    return answer.body;
  };
  const call = lab(handle, token);
  const { spotId } = await call('POST', '/api/lab/spot', { ...RIVER, street: 'turn', turnLine: undefined, board: RIVER.board.slice(0, 4), tree: 'big' });
  const { solve } = await call('POST', '/api/lab/solve', { spotId, iterations: 1000 });
  assert.equal(solve.state, 'running');
  // Which process is its solver, read from the process table: it is only ever asked whether it is there, never signalled.
  const solversOf = (parent) => execFileSync('ps', ['-A', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n')
    .map((line) => line.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/)).filter((row) => row && Number(row[2]) === parent && row[3].includes('--lab-solver')).map((row) => Number(row[1]));
  let solvers = solversOf(handle.pid);
  for (const until = performance.now() + 10_000; solvers.length === 0 && performance.now() < until; solvers = solversOf(handle.pid)) await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(solvers.length, 1, 'its solver runs in a child of its own');
  children[0].kill('SIGKILL');
  const there = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };
  for (const until = performance.now() + 20_000; children[0].signalCode === null || there(solvers[0]); await new Promise((resolve) => { setTimeout(resolve, 20); })) {
    assert.ok(performance.now() < until, 'the service and its solver are gone');
  }
  const second = await launch(t, {}, storeDir);
  const next = lab(second.handle, second.token);
  const river = await next('POST', '/api/lab/spot', RIVER);
  let again = (await next('POST', '/api/lab/solve', { spotId: river.spotId, iterations: 3 })).solve;
  while (again.state === 'running') { await new Promise((resolve) => { setTimeout(resolve, 20); }); again = (await next('GET', `/api/lab/solve?id=${again.solveId}`)).solve; }
  assert.equal(again.state, 'done');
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
const TRAINER_BUDGET = studyBudget({ coldStarts: 1, warmCalls: 6 * TRAINER_SAMPLES + 14, extraMs: 60_000 });
const TRAINER_BOUND = 2 * 1024 * 1024;
// The design's budget for one answer against a full record (150 ms), on the share of it that grows with the record:
// the CPU time the service spends reading, checking, cutting, serializing, copying and comparing it. The wall time
// adds what the disk takes to stage, sync and rename the file, which on some Windows runners is over 150 ms for a
// one-row file (#378): that is reported with every step, not judged against this budget.
const TRAINER_CPU_MS = 150;
// What the budget judges (#467). The service reads process.cpuUsage() just outside the record call, and that counts
// every thread of the process: libuv's file pool, the collector's helpers, the solver's worker. The share of it that
// is the record's own is the CPU of the one thread that runs the call, which can exceed neither the process's CPU nor
// the wall time of the same call. So min(process CPU, wall) is a sound upper bound of that share: work of another
// thread cannot push a call whose wall time is under the budget over it, while a record call that really spends more than the budget on its own
// thread makes both values exceed it. The two readings cover the same call: the wall clock starts after the first
// CPU read and stops before the second, so the CPU interval is the wall one plus two clock reads (microseconds), and
// the wall time is rounded to the millisecond like the CPU time, which the budget's size makes immaterial. The CPU
// clock's coarse tick on Windows (about 15.6 ms) can only lower the CPU reading (see the limits below).
// What it guarantees and what it does not: an upper bound cannot tell a call that used 180 ms of its own thread from a
// call that used 30 ms of it while other threads used 150 ms in the same 200 ms, so a sample fails only when both
// readings are over the budget (a real overrun is, up to those grains), and a sample can pass only when one reading says the
// thread cannot have used more. A call over the budget by less than the rounding of the two readings (under 1 ms) is
// not told from one at the budget, and where the CPU clock counts in 15.6 ms ticks (Windows) a call over the budget by
// less than a tick can read under it, as it did before this bound (the old judgment shares that blind spot); the budget is a design size, not a measurement threshold at that grain.
const trainerCpuBound = (event) => Math.min(event.trainerCpuMs, event.trainerMs);
// What the user waits on: a drill operation, or another release of the lab, waits about this long for the drill lock
// (the shorter of the two: LAB_LIMITS, tried every lockRetryMs, lockRetries times; engine/state.js MUTEX_TIMEOUT_MS,
// not exported, for the drill's own operations, checked in the test). Every answer, the ownership proof and the record
// included, is held to well under it — a bound on one answer's hold (the gate's own interval), not a promise that a
// waiter gets its turn in time.
const DRILL_WAIT_MS = 3000;
const LOCK_WAIT_MS = Math.min(LAB_LIMITS.lockRetries * LAB_LIMITS.lockRetryMs, DRILL_WAIT_MS);
const HOLD_MARGIN_MS = 500;
const WRITE_STEPS = ['read', 'build', 'stage', 'look', 'publish'];
const KEPT_STEPS = ['read', 'keep', ...WRITE_STEPS.slice(1)];
const duration = (value) => Number.isFinite(value) && value >= 0;

test('#467: the trainer CPU budget judges the record call\'s own thread: another thread\'s CPU cannot fail it, the call\'s own overrun still does', () => {
  // The signature of the Windows Node 20 failure: 156 ms of process CPU over a 70 ms record call.
  assert.ok(trainerCpuBound({ trainerCpuMs: 156, trainerMs: 70 }) <= TRAINER_CPU_MS);
  assert.ok(trainerCpuBound({ trainerCpuMs: 4000, trainerMs: 149 }) <= TRAINER_CPU_MS);
  // A call that spends more than the budget on its own thread: both readings are over it.
  assert.ok(trainerCpuBound({ trainerCpuMs: 156, trainerMs: 160 }) > TRAINER_CPU_MS);
  assert.ok(trainerCpuBound({ trainerCpuMs: 400, trainerMs: 410 }) > TRAINER_CPU_MS);
  // The bound never exceeds either reading.
  assert.equal(trainerCpuBound({ trainerCpuMs: 20, trainerMs: 300 }), 20);
});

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
  // One answer to a new question (a resend writes no row): its row, and the lab-gate event of its release, every step
  // of the write timed.
  const answerOne = async (steps = WRITE_STEPS) => {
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
    const event = events.at(-1);
    assert.ok([event.heldMs, event.proofMs, event.trainerMs, event.trainerCpuMs].every(duration), JSON.stringify(event));
    // The hold is the gate's interval, from the lock taken: the proof and the record are within it (each value rounded).
    assert.ok(event.heldMs + 2 >= event.proofMs + event.trainerMs, JSON.stringify(event));
    assert.ok(event.trainerSteps && typeof event.trainerSteps === 'object', JSON.stringify(event));
    assert.deepEqual(Object.keys(event.trainerSteps), steps, JSON.stringify(event));
    assert.ok(Object.values(event.trainerSteps).every(duration), JSON.stringify(event));
    // The steps are within the record call (each value rounded: 1 ms a step).
    assert.ok(Object.values(event.trainerSteps).reduce((sum, ms) => sum + ms, 0) <= event.trainerMs + steps.length, JSON.stringify(event));
    return { doc, event };
  };
  // A real row of this service, the pattern of both fixtures. Its answer is the first record write since the service
  // started: its record cost is reported, its hold bounded with every answer's.
  const first = await answerOne();
  // Seeded rows carry a time no answer of this test has (same length, so the same bytes): the newest row is told
  // from them by its time.
  const pattern = { ...first.doc.rows[0], at: '2020-01-01T00:00:00.000Z' };
  const document = (list, dropped = 0) => Buffer.from(JSON.stringify({ schemaVersion: 1, kind: 'lab-trainer', createdAt: pattern.at, dropped, lastDroppedAt: null, rows: list }));
  const rowBytes = Buffer.byteLength(JSON.stringify(pattern));
  // ① Rows of this service as they are, as many as fit under the 2 MiB bound (a real row is about 1.1 KB: some 1,900
  // rows, never 2,000): the next row is cut for by bytes.
  const nearBytes = () => Array.from({ length: Math.floor((TRAINER_BOUND - document([]).length) / (rowBytes + 1)) }, () => structuredClone(pattern));
  // ② Exactly 2,000 valid rows, under the byte bound by more than two rows: half of them this service's, half of them
  // rows another build's rules could have written (no chart list: a format-valid row of other rules, counted as such).
  // 2,000 rows of this service's alone would pass 2 MiB first.
  const fullRows = () => Array.from({ length: 2000 }, (_, k) => (k % 2 ? structuredClone(pattern) : { ...structuredClone(pattern), versions: { ...pattern.versions, charts: [], rules: 'another' } }));
  const history = async () => {
    const started = performance.now();
    const answer = await call('POST', '/api/lab/trainer-history', { period: 'all' });
    return { answer, ms: performance.now() - started };
  };
  const measured = { bytes: [], rows: [] };
  const reads = [];
  for (const [name, make] of [['bytes', nearBytes], ['rows', fullRows]]) {
    for (let k = 0; k < TRAINER_SAMPLES; k += 1) {
      // A fixture of its own for every sample.
      const list = make();
      const before = document(list, 5);
      if (name === 'bytes') assert.ok(list.length < 2000 && before.length <= TRAINER_BOUND && before.length + rowBytes + 1 > TRAINER_BOUND, `${before.length} bytes, ${list.length} rows`);
      else assert.ok(list.length === 2000 && before.length < TRAINER_BOUND - 2 * rowBytes, `${before.length} bytes`);
      fs.writeFileSync(file, before);
      // Every row of the fixture is one the record reads as a row (none skipped as malformed), as the service says.
      const read = await history();
      assert.equal(read.answer.status, 200, JSON.stringify(read.answer));
      assert.deepEqual([read.answer.available, read.answer.retention.kept, read.answer.retention.skippedRows, read.answer.totals.answers], [true, list.length, 0, list.length]);
      if (name === 'rows') assert.equal(read.answer.totals.excluded.otherVersion, 1000, 'exactly the half of other rules: no row of this service\'s rules is taken for another version');
      reads.push(Math.round(read.ms));
      const { doc, event } = await answerOne();
      if (name === 'bytes') assert.ok(doc.rows.length < list.length + 1 && doc.dropped > 5 && fs.statSync(file).size <= TRAINER_BOUND, `${doc.rows.length} rows kept, ${doc.dropped} dropped`);
      else assert.deepEqual([doc.rows.length, doc.dropped], [2000, 6]);
      measured[name].push({ ...event, bytes: before.length, rows: list.length });
    }
  }
  // A damaged file a little under the read bound: kept aside byte for byte, and a new record started (reported).
  const damaged = Buffer.alloc(4 * 1024 * 1024 - 4096, 0x7b);
  fs.writeFileSync(file, damaged);
  const recovery = await answerOne(KEPT_STEPS);
  assert.deepEqual([recovery.doc.rows.length, recovery.doc.dropped], [1, 0]);
  const kept = fs.readdirSync(path.dirname(file)).filter((name) => name.startsWith('lab-trainer.corrupt-'));
  assert.equal(kept.length, 1);
  assert.ok(fs.readFileSync(path.join(path.dirname(file), kept[0])).equals(damaged));
  const steps = (m) => Object.entries(m.trainerSteps).map(([step, ms]) => `${step} ${ms}`).join(', ');
  const timing = (m) => `trainer ${m.trainerMs} ms (cpu ${m.trainerCpuMs}; ${steps(m)}; held ${m.heldMs}, proof ${m.proofMs})`;
  const line = (name) => `${name}: ${measured[name].map((m) => `${timing(m)} ${m.rows} rows, ${m.bytes} bytes`).join(' | ')}`;
  const all = [...measured.bytes, ...measured.rows];
  t.diagnostic(`#363 ${process.platform} node ${process.versions.node}: ${line('bytes')} || ${line('rows')}`
    + ` || first write after the start ${timing(first.event)} || a damaged ${damaged.length}-byte file kept aside ${timing(recovery.event)}`
    + ` || trends of the full record read and summed up (whole request) ${reads.join(', ')} ms`
    + ` || full-record answers whose wall time is over ${TRAINER_CPU_MS} ms (reported, #378): ${all.filter((m) => m.trainerMs > TRAINER_CPU_MS).length} of ${all.length}`);
  // The budget the design set, for every answer measured against a full record, on the work that grows with it.
  const cpu = all.map((m) => m.trainerCpuMs);
  for (const m of all) assert.ok(trainerCpuBound(m) <= TRAINER_CPU_MS, `trainer CPU ms ${cpu.join(', ')} (wall ${all.map((each) => each.trainerMs).join(', ')})`);
  // The CPU clock moved for them: a measure that reads no CPU time at all for six reads and writes of 2 MiB measures
  // nothing. (One answer alone may read 0 where the clock counts in ticks, as Windows does, about 15.6 ms.)
  assert.ok(cpu.reduce((sum, ms) => sum + ms, 0) > 0, `trainer CPU ms ${cpu.join(', ')}`);
  // And for every answer of this test, the first and the damaged file's included: one answer's hold stays well under
  // what a waiting drill operation waits.
  assert.match(fs.readFileSync(new URL('../engine/state.js', import.meta.url), 'utf8'), new RegExp(`const MUTEX_TIMEOUT_MS = ${DRILL_WAIT_MS};`));
  for (const m of [first.event, ...all, recovery.event]) {
    assert.ok(m.heldMs <= LOCK_WAIT_MS - HOLD_MARGIN_MS, `drill lock held ms ${[first.event, ...all, recovery.event].map((each) => each.heldMs).join(', ')} (wait ${LOCK_WAIT_MS})`);
  }
});
