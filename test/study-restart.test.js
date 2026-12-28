// #446: restarting a study service whose code is not the disk's - only on the user's click, only the instance the notice named,
// and with a measured run open only when it is confirmed a second time. Real service processes on temporary stores only: the
// real store and its services are never started, stopped or read. The races are held with files and a preload marker, not
// with sleeps.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { withPlatformDeadline, platformNow } from '../shared/platform-files.js';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { skipOnWin32 } from './helpers/platform.js';
import { launch, request, readDescriptor, until, lockPath, wait } from './helpers/study-service-fixtures.mjs';
import { startAppService } from '../tools/app-service.js';
import { startDrillServer } from '../tools/drill-server.js';
import { startDrill, withDrillLock } from '../tools/drill-cli.js';
import { ensureStudyService, inspectStudyService, stopStudyService } from '../tools/study-service.js';
import { studyCodeVersion } from '../tools/study-code-version.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OTHER_VERSION = 'abcdef0123456789';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';
const SPOT = { spotKey: '6max-100bb-btn-rfi-unopened', handClass: 'AJo' };
const sessionFile = (storeDir) => path.join(storeDir, '.training', 'drill-session.json');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const gone = (pid, ms) => until(() => !alive(pid), ms);

// What a service child wrote to its stderr lands in the diagnostics log (tools/study-service.js `openChildLog`): a stop that
// ends in an exception ends the child with a stack there and a non-zero status, which "the pid is gone" alone cannot tell.
const DIAGNOSTICS = createOwnedTempDir('holdem-study-restart-diagnostics');
process.env.AI_HOLDEM_PLATFORM_DIAGNOSTICS = DIAGNOSTICS;
const childLog = () => { try { return fs.readFileSync(path.join(DIAGNOSTICS, 'study-children.log'), 'utf8'); } catch { return ''; } };
async function assertCleanStop(child, pid, ...said) {
  await gone(pid, 30_000);
  // The status the child ended with: a stop that ends in an exception ends it with 1, whatever it logged before.
  if (child.exitCode === null && child.signalCode === null) await new Promise((resolve) => child.once('exit', resolve));
  assert.deepEqual([child.exitCode, child.signalCode], [0, null], `the service child ended with status ${child.exitCode} signal ${child.signalCode}`);
  const lines = childLog().split('\n').filter((line) => line.includes(`pid=${pid}`));
  for (const line of said) assert.ok(lines.some((row) => row.startsWith(line)), `no "${line}" of pid ${pid} in:\n${childLog()}`);
  assert.ok(lines.some((row) => row.startsWith('STUDY_CHILD_STOPPED')), `the service of pid ${pid} did not say it stopped`);
  // A crash leaves a stack or an error name behind: nothing but the service's own STUDY_CHILD_ lines is expected.
  const log = childLog();
  assert.doesNotMatch(log, /ReferenceError|TypeError|RangeError|UnhandledPromiseRejection|Uncaught|^\s+at .*:\d+:\d+\)?$/m, log);
}

// The three calls the app makes of the study service, counted: a refusal must not reach `ensure`.
function countingStudy() {
  const calls = { ensure: 0, inspect: 0, stop: 0 };
  return { calls, studyService: {
    ensure: (...args) => { calls.ensure += 1; return ensureStudyService(...args); },
    inspect: (...args) => { calls.inspect += 1; return inspectStudyService(...args); },
    stop: (...args) => { calls.stop += 1; return stopStudyService(...args); },
  } };
}
async function appOn(t, storeDir, extra = {}) {
  const app = await startAppService(storeDir, extra);
  t.after(() => app.close());
  return app;
}
async function post(app, route, body) {
  const response = await fetch(`${app.origin}${route}`, {
    method: 'POST', headers: { authorization: `Bearer ${app.token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}
// The service a test restarted is not the test's own child: stop whichever one is there when the test ends.
function stopAfter(t, storeDir) {
  t.after(async () => {
    try {
      const running = await inspectStudyService(storeDir);
      if (running.status === 'running') await stopStudyService(storeDir, { expectedInstanceId: running.instanceId });
    } catch { /* gone, or not ours to judge */ }
  });
}
// The child the test started is kept: how it ended (status, signal) is part of what a stop must get right.
async function staleService(t, extra = {}, storeDir) {
  let child = null;
  const started = await launch(t, { testOptions: { codeVersion: OTHER_VERSION, ...extra }, onChild(c) { child = c; } }, storeDir);
  return { ...started, child };
}
const openRun = (storeDir) => startDrill(storeDir, { mode: 'assessment', idempotencyKey: randomUUID(), ...SPOT });
const control = (handle, storeDir, body) => {
  const descriptor = readDescriptor(storeDir);
  return request(descriptor.port, undefined, '/internal/shutdown', { body, headers: { 'x-study-control': descriptor.controlToken } });
};
const lockOwner = (storeDir) => {
  try { return fs.readFileSync(path.join(lockPath(storeDir).replace('study.lock.d', 'drill.lock.d'), 'pid'), 'utf8'); } catch { return null; }
};

test('#446: restart a stale service with no run open: a new instance of the disk\'s version, the old one gone', async (t) => {
  const { storeDir, handle, child } = await staleService(t);
  stopAfter(t, storeDir);
  const app = await appOn(t, storeDir);
  const opened = await post(app, '/api/study');
  assert.deepEqual(opened.body.version, { state: 'stale', instanceId: handle.instanceId });
  const restarted = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.deepEqual(restarted.body.version, { state: 'current' });
  const now = await inspectStudyService(storeDir);
  assert.notEqual(now.instanceId, handle.instanceId);
  assert.equal(now.serviceCodeVersion, studyCodeVersion());
  assert.equal(restarted.body.url, now.studyUrl);
  await assertCleanStop(child, handle.pid, 'STUDY_CHILD_STOPPED restart requested');
  assert.deepEqual(Object.keys(readDescriptor(storeDir)).length, 8);
});

test('#446: an ordinary stop (no guard) ends the service child cleanly, as before', async (t) => {
  const { storeDir, handle, child } = await staleService(t);
  const stopped = await stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  assert.deepEqual(stopped, { stopped: true, alreadyStopped: false });
  await assertCleanStop(child, handle.pid, 'STUDY_CHILD_STOPPED shutdown requested');
});

test('#446: the restart names the instance the notice named: another one, a stopped one and a replacement are refused and nothing is started', async (t) => {
  const first = await staleService(t);
  const { storeDir, handle } = first;
  stopAfter(t, storeDir);
  const app = await appOn(t, storeDir);
  for (const body of [{ expectedInstanceId: UNKNOWN_ID }]) {
    const refused = await post(app, '/api/study/restart', body);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'STALE_SERVICE');
  }
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId, 'the running service was not touched');
  for (const body of [undefined, {}, { expectedInstanceId: 'x' }, { expectedInstanceId: handle.instanceId, confirmOpenRun: 'true' },
    { expectedInstanceId: handle.instanceId, confirmOpenRun: false }, { expectedInstanceId: handle.instanceId, extra: 1 }, []]) {
    const refused = await post(app, '/api/study/restart', body);
    assert.equal(refused.body.code, body === undefined ? 'BAD_JSON' : 'USAGE', JSON.stringify(body));
  }
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId);
  // Stopped meanwhile: the old id names nothing, and no service is started for it.
  await stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  const stopped = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  assert.equal(stopped.body.code, 'STALE_SERVICE');
  assert.deepEqual(await inspectStudyService(storeDir), { status: 'stopped' });
  // Replaced meanwhile (B): A's id is refused and B is left as it is.
  const second = await ensureStudyService(storeDir, { testOptions: { codeVersion: OTHER_VERSION }, onChild(child) { child.ref(); registerOwnedProcess(child, 'study service B'); } });
  assert.notEqual(second.instanceId, handle.instanceId);
  const replaced = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  assert.equal(replaced.body.code, 'STALE_SERVICE');
  assert.equal(readDescriptor(storeDir).instanceId, second.instanceId);
});

test('#446: a service that says no version is not restarted by this flow, and no control request is sent', async (t) => {
  const { storeDir, handle } = await launch(t, { testOptions: { codeVersion: false } });
  const app = await appOn(t, storeDir);
  const refused = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  assert.equal(refused.status, 409);
  assert.equal(refused.body.code, 'UNVERSIONED_SERVICE');
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId);
  assert.ok(alive(handle.pid));
});

test('#446: with a measured run open the restart is refused until it is confirmed; the run and the instance are untouched', async (t) => {
  const { storeDir, handle } = await staleService(t);
  stopAfter(t, storeDir);
  const app = await appOn(t, storeDir);
  await openRun(storeDir);
  const before = fs.readFileSync(sessionFile(storeDir));
  const refused = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.body, { code: 'OPEN_RUN', measuredRunOpen: true });
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId);
  assert.ok(alive(handle.pid));
  assert.deepEqual(fs.readFileSync(sessionFile(storeDir)), before);
  assert.equal(lockOwner(storeDir), null, 'the refusal let the drill lock go');
  // The same run is still the service\'s to serve.
  const descriptor = readDescriptor(storeDir);
  assert.equal((await request(descriptor.port, descriptor.drillToken, '/api/current')).status, 200);
  // Confirmed: a new instance, the run\'s record as it was, and the lab shut for the open run.
  const confirmed = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId, confirmOpenRun: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  const now = await inspectStudyService(storeDir);
  assert.notEqual(now.instanceId, handle.instanceId);
  assert.deepEqual(fs.readFileSync(sessionFile(storeDir)), before);
  const next = readDescriptor(storeDir);
  const gate = await request(next.port, next.drillToken, '/api/lab/gate');
  assert.equal(gate.status, 200);
  assert.equal(gate.body.locked, true);
});

test('#446: a run that cannot be ruled out is "not known" (null): the drill lock held elsewhere, and a session that cannot be read', async (t) => {
  const { storeDir, handle } = await staleService(t);
  stopAfter(t, storeDir);
  const app = await appOn(t, storeDir);
  // The lock held by someone else (here, this process, for the time of the request).
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let entered;
  const inside = new Promise((resolve) => { entered = resolve; });
  const holder = withDrillLock(storeDir, async () => { entered(); await held; });
  await inside;
  const locked = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  release();
  await holder;
  assert.deepEqual(locked.body, { code: 'OPEN_RUN', measuredRunOpen: null });
  // A session file the guard cannot make sense of.
  fs.mkdirSync(path.join(storeDir, '.training'), { recursive: true });
  fs.writeFileSync(sessionFile(storeDir), '{ not json');
  const unreadable = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  assert.deepEqual(unreadable.body, { code: 'OPEN_RUN', measuredRunOpen: null });
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId);
  assert.ok(alive(handle.pid));
});

test('#446: a refusal whose drill lock cannot be released is its own error: nothing stopped, nothing ensured; the same service goes on (#578), and a confirmed restart works', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics; the injected release fault is POSIX-only')) return;
  const { storeDir, handle } = await staleService(t, { lockFault: true });
  stopAfter(t, storeDir);
  const counted = countingStudy();
  const app = await appOn(t, storeDir, { studyService: counted.studyService });
  const run = await openRun(storeDir);
  const drillLock = lockPath(storeDir).replace('study.lock.d', 'drill.lock.d');
  const refused = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  assert.equal(refused.body.code, 'STUDY_RESTART_RELEASE_FAILED', JSON.stringify(refused.body));
  assert.equal(readDescriptor(storeDir).instanceId, handle.instanceId, 'not stopped, and no other service ensured');
  assert.ok(alive(handle.pid));
  // The app asked once to stop (the guarded stop that was refused) and never to ensure: a service reused by an ensure would
  // leave every other observation here the same, so this is what pins it.
  assert.deepEqual(counted.calls, { ensure: 0, inspect: 1, stop: 1 });
  // The release failed once. The service finishes it by itself (#578): its next request that takes the lock takes it back,
  // or its timer has let it go by then. The same service serves the same run, and the lock is free again.
  const descriptor = readDescriptor(storeDir);
  const served = await fetch(`http://127.0.0.1:${descriptor.port}/api/current`, { headers: { 'x-drill-token': descriptor.drillToken }, signal: AbortSignal.timeout(60_000) });
  const seen = await served.json();
  assert.deepEqual([served.status, seen.sessionId], [200, run.sessionId], JSON.stringify(seen));
  assert.ok(alive(handle.pid));
  assert.throws(() => fs.lstatSync(drillLock), { code: 'ENOENT' }, 'the lock was let go');
  // The confirmed restart is what it was: the service goes down and a new one comes up.
  const confirmed = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId, confirmOpenRun: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.deepEqual(counted.calls, { ensure: 1, inspect: 2, stop: 2 }, 'ensure only after the confirmed stop');
  const next = readDescriptor(storeDir);
  assert.notEqual(next.instanceId, handle.instanceId);
  assert.equal(alive(handle.pid), false);
  const current = await request(next.port, next.drillToken, '/api/current');
  assert.deepEqual([current.status, current.body.sessionId], [200, run.sessionId], JSON.stringify(current.body));
  assert.throws(() => fs.lstatSync(drillLock), { code: 'ENOENT' }, 'taken and let go');
});

test('#446: a commit whose lock release fails still stops the service, and the next service and the next start are fine', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals; the injected release fault and the preload marker are POSIX-only')) return;
  const { storeDir, handle } = await staleService(t, { lockFault: true });
  stopAfter(t, storeDir);
  const stopped = await stopStudyService(storeDir, { expectedInstanceId: handle.instanceId, guard: 'unless-open-run' });
  assert.equal(stopped.stopped, true);
  await gone(handle.pid);
  const next = await ensureStudyService(storeDir, { onChild(child) { child.ref(); registerOwnedProcess(child, 'study service next'); } });
  assert.notEqual(next.instanceId, handle.instanceId);
  assert.equal((await openRun(storeDir)).queue.length > 0, true, 'a start takes the drill lock, whether the dead owner left it or its timer had let it go');
});

test('#446: the shutdown is scheduled whether or not its answer can be read: a destroyed answer socket does not cancel it', async (t) => {
  const storeDir = createOwnedTempDir('holdem-study-ack');
  let open;
  const gate = new Promise((resolve) => { open = resolve; });
  let entered;
  const inside = new Promise((resolve) => { entered = resolve; });
  let open2, entered2;
  const gate2 = new Promise((resolve) => { open2 = resolve; });
  const inside2 = new Promise((resolve) => { entered2 = resolve; });
  const scheduled = [];
  const server = await startDrillServer({ storeDir, token: 'ack-token', parentRegistry: { controlToken: 'ack-control', attach() {},
    async shutdown(body) {
      if (body.guard === undefined && scheduled.length >= 2) { entered2(); await gate2; } else { entered(); await gate; }
      return () => scheduled.push(body);
    } } });
  t.after(() => server.close());
  const instanceId = randomUUID();
  const req = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/internal/shutdown', agent: false,
    headers: { 'x-study-control': 'ack-control', 'content-type': 'application/json' } });
  req.on('error', () => {});
  req.end(JSON.stringify({ expectedInstanceId: instanceId, guard: 'confirmed' }));
  await inside;
  req.destroy();
  await until(() => req.destroyed);
  await wait(100);
  open();
  await until(() => scheduled.length === 1);
  assert.deepEqual(scheduled, [{ expectedInstanceId: instanceId, guard: 'confirmed' }]);
  // Answered normally, it is scheduled once (not by both of the events that follow the answer).
  const again = await request(server.port, undefined, '/internal/shutdown', { body: { expectedInstanceId: instanceId }, headers: { 'x-study-control': 'ack-control' } });
  assert.equal(again.status, 200);
  await until(() => scheduled.length === 2);
  await wait(100);
  assert.equal(scheduled.length, 2);
  // The unguarded stop (the CLI's `stop`) is what it always was: its callback, which a destroyed answer never calls.
  const unguarded = http.request({ host: '127.0.0.1', port: server.port, method: 'POST', path: '/internal/shutdown', agent: false,
    headers: { 'x-study-control': 'ack-control', 'content-type': 'application/json' } });
  unguarded.on('error', () => {});
  unguarded.end(JSON.stringify({ expectedInstanceId: instanceId }));
  await inside2;
  unguarded.destroy();
  await until(() => unguarded.destroyed);
  await wait(100);
  open2();
  await wait(300);
  assert.equal(scheduled.length, 2, 'not scheduled for an answer nobody could read');
  // A guard that is not one of the two is a usage error, and nothing is scheduled.
  const bad = await request(server.port, undefined, '/internal/shutdown', { body: { expectedInstanceId: instanceId, guard: 'whenever' }, headers: { 'x-study-control': 'ack-control' } });
  assert.equal(bad.status, 400);
  assert.equal(scheduled.length, 2);
});

// ---- The race with another process: the guarded shutdown holds the drill lock until the listener is closed.

function cliStart(t, storeDir, marker) {
  const child = spawn(process.execPath, ['--import', path.join(ROOT, 'test/helpers/atomics-marker.mjs'), path.join(ROOT, 'tools/drill-cli.js'),
    'start', '--store-dir', storeDir, '--mode', 'assessment', '--idempotency-key', randomUUID(), '--spot-key', SPOT.spotKey, '--hand-class', SPOT.handClass],
  { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ATOMICS_MARKER: marker } });
  registerOwnedProcess(child, 'drill start');
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  const done = new Promise((resolve) => child.once('close', (status) => resolve({ status, stdout, stderr })));
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  return done;
}
const refused = async (port) => { try { await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(500) }); return false; } catch { return true; } };

test('#446: another process\'s start waits for the lock until the service\'s listener is closed, and writes nothing before', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals; the injected release fault and the preload marker are POSIX-only')) return;
  const dir = createOwnedTempDir('holdem-study-race');
  const restartHold = path.join(dir, 'restart-hold'), releaseHold = path.join(dir, 'release-hold'), marker = path.join(dir, 'marker');
  const { storeDir, handle } = await staleService(t, { restartHoldFile: restartHold, releaseHoldFile: releaseHold });
  stopAfter(t, storeDir);
  const descriptor = readDescriptor(storeDir);
  const answer = await control(handle, storeDir, { expectedInstanceId: handle.instanceId, guard: 'unless-open-run' });
  assert.equal(answer.status, 200, JSON.stringify(answer.body));
  // Committed: the service holds the lock, still listening, and refuses what it is asked.
  assert.equal(lockOwner(storeDir)?.split('\n')[0].trim(), String(handle.pid));
  for (const [route, body] of [['/api/current'], ['/api/start', { idempotencyKey: randomUUID(), mode: 'free' }]]) {
    const result = await request(descriptor.port, descriptor.drillToken, route, body === undefined ? {} : { body });
    assert.equal(result.status, 409, route);
    assert.equal(result.body.code, 'STUDY_RESTARTING', route);
  }
  assert.equal(fs.existsSync(sessionFile(storeDir)), false);
  const started = cliStart(t, storeDir, marker);
  await until(() => fs.existsSync(marker), 30_000);
  assert.equal(fs.existsSync(sessionFile(storeDir)), false, 'the other process is waiting: nothing written');
  fs.writeFileSync(restartHold, '');
  await until(() => refused(descriptor.port), 30_000);
  // Closed, and the lock is still the service\'s: the other process has still written nothing.
  assert.equal(lockOwner(storeDir)?.split('\n')[0].trim(), String(handle.pid), 'the lock outlives the listener until it is let go');
  assert.equal(fs.existsSync(sessionFile(storeDir)), false);
  fs.writeFileSync(releaseHold, '');
  const result = await started;
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(sessionFile(storeDir)), true, 'it started once the lock was let go - after the listener closed');
  await gone(handle.pid);
});

test('#446: a slow disposal of the lab does not keep the listener open or the lock held', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals; the injected release fault and the preload marker are POSIX-only')) return;
  const dir = createOwnedTempDir('holdem-study-dispose');
  const disposeHold = path.join(dir, 'dispose-hold');
  const { storeDir, handle } = await staleService(t, { disposeHoldFile: disposeHold });
  stopAfter(t, storeDir);
  const descriptor = readDescriptor(storeDir);
  const stopping = stopStudyService(storeDir, { expectedInstanceId: handle.instanceId, guard: 'unless-open-run' });
  await until(() => refused(descriptor.port), 30_000);
  assert.ok(alive(handle.pid), 'the service is still going: its disposal is held');
  const result = await cliStart(t, storeDir, path.join(dir, 'marker'));
  assert.equal(result.status, 0, result.stderr);
  fs.writeFileSync(disposeHold, '');
  assert.equal((await stopping).stopped, true);
  await gone(handle.pid);
});

test('#446: a disposal that outlasts its bound is left behind: the replacement comes up, the listener and the lock were let go earlier', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals; the disposal hold is POSIX-only')) return;
  const dir = createOwnedTempDir('holdem-study-dispose-late');
  const disposeHold = path.join(dir, 'dispose-hold');
  const { storeDir, handle, child } = await staleService(t, { disposeHoldFile: disposeHold });
  stopAfter(t, storeDir);
  const app = await appOn(t, storeDir);
  await openRun(storeDir);
  // Held for as long as the client's whole budget could be: the restart must not wait for it.
  const confirmed = await post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId, confirmOpenRun: true });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
  assert.notEqual(readDescriptor(storeDir).instanceId, handle.instanceId);
  // The bound fired and the process ended by itself (status 0, no stack) while the disposal was still held.
  await assertCleanStop(child, handle.pid, 'STUDY_CHILD_STOPPED restart confirmed', 'STUDY_CHILD_CLOSE disposal-outlasted');
  fs.writeFileSync(disposeHold, '');
});

test('#446: an acknowledged guarded stop is given its own time to finish: a caller budget spent before the disposal ended does not cancel the restart', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals; the disposal hold is POSIX-only')) return;
  const dir = createOwnedTempDir('holdem-study-dispose-budget');
  const disposeHold = path.join(dir, 'dispose-hold');
  const { storeDir, handle, child } = await staleService(t, { disposeHoldFile: disposeHold });
  stopAfter(t, storeDir);
  // The caller's budget is 2 s; the service's disposal is held for about 3 s, which is within its own bound: the client must
  // wait for the descriptor and the lock to go, not give up at the end of what verification left of the first budget.
  const release = setTimeout(() => fs.writeFileSync(disposeHold, ''), 3000);
  t.after(() => clearTimeout(release));
  const stopped = await withPlatformDeadline(platformNow() + 2000,
    () => stopStudyService(storeDir, { expectedInstanceId: handle.instanceId, guard: 'confirmed' }));
  assert.deepEqual(stopped, { stopped: true, alreadyStopped: false });
  assert.equal(fs.existsSync(path.join(storeDir, '.training', 'study.lock.d')), false);
  await assertCleanStop(child, handle.pid, 'STUDY_CHILD_STOPPED restart confirmed');
});

test('#446: a guarded stop whose disposal fails is not held up by the bound\'s timer: the child ends at once, with status 0', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals')) return;
  const { storeDir, handle, child } = await staleService(t, { closeFailure: true });
  const began = Date.now();
  const stopped = await stopStudyService(storeDir, { expectedInstanceId: handle.instanceId, guard: 'confirmed' });
  assert.deepEqual(stopped, { stopped: true, alreadyStopped: false });
  // A stop returns once the service's pid is gone. The bound is 5 s: a timer left running after the rejection would keep the
  // process up that long, and the stop would take that long.
  assert.ok(Date.now() - began < 3000, `the stop took ${Date.now() - began} ms`);
  await assertCleanStop(child, handle.pid, 'STUDY_CHILD_STOPPED restart confirmed', 'STUDY_CHILD_CLOSE LAB_FAILED');
});

test('#446: a study open that overlaps the old service\'s disposal does not take the restart\'s replacement down with it', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals; the disposal hold is POSIX-only')) return;
  const dir = createOwnedTempDir('holdem-study-overlap');
  const disposeHold = path.join(dir, 'dispose-hold');
  const { storeDir, handle } = await staleService(t, { disposeHoldFile: disposeHold });
  stopAfter(t, storeDir);
  const app = await appOn(t, storeDir);
  const descriptor = readDescriptor(storeDir);
  const restart = post(app, '/api/study/restart', { expectedInstanceId: handle.instanceId });
  // The old service has closed its listener and is held in its disposal: its descriptor and lock are still there.
  await until(() => refused(descriptor.port), 30_000);
  // Another open now starts verifying that service (the lobby's study button in a second tab, `open` on the command line).
  const overlapping = ensureStudyService(storeDir).then((value) => ({ value }), (error) => ({ error }));
  await wait(400);
  fs.writeFileSync(disposeHold, '');
  const restarted = await restart;
  assert.equal(restarted.status, 200, JSON.stringify(restarted.body));
  assert.notEqual(restarted.body.version.state, 'stale');
  const now = await inspectStudyService(storeDir);
  assert.equal(now.status, 'running');
  assert.notEqual(now.instanceId, handle.instanceId);
  assert.equal(restarted.body.url, now.studyUrl);
  await overlapping;
});

test('#446: a listener whose close is not confirmed leaves the drill lock held', async (t) => {
  if (skipOnWin32(t, 'POSIX lock semantics and signals; the injected release fault and the preload marker are POSIX-only')) return;
  const dir = createOwnedTempDir('holdem-study-unconfirmed');
  const { storeDir, handle } = await staleService(t, { releaseHoldFile: path.join(dir, 'never') });
  const stopping = stopStudyService(storeDir, { expectedInstanceId: handle.instanceId, guard: 'unless-open-run' }).catch(() => {});
  const descriptor = readDescriptor(storeDir);
  await until(() => refused(descriptor.port), 30_000);
  await wait(300);
  assert.equal(lockOwner(storeDir)?.split('\n')[0].trim(), String(handle.pid), 'not let go while the close is not settled');
  fs.writeFileSync(path.join(dir, 'never'), '');
  await stopping;
  await gone(handle.pid);
});

// ---- The start that is already in the service when the restart is committed.

test('#446: a start the server hands to the drill is refused by the service\'s guard before it takes the lock, and writes nothing', async (t) => {
  const storeDir = createOwnedTempDir('holdem-study-startguard');
  const calls = [];
  const server = await startDrillServer({ storeDir, token: 'guard-token', startGuard() { calls.push('guard'); throw Object.assign(new Error('STUDY_RESTARTING'), { code: 'STUDY_RESTARTING' }); } });
  t.after(() => server.close());
  const result = await request(server.port, 'guard-token', '/api/start', { body: { idempotencyKey: randomUUID(), mode: 'free' } });
  assert.equal(result.status, 409);
  assert.equal(result.body.code, 'STUDY_RESTARTING');
  assert.deepEqual(calls, ['guard']);
  assert.equal(fs.existsSync(path.join(storeDir, '.training')), false, 'no lock, no session, no ledger');
  const open = await startDrillServer({ storeDir: createOwnedTempDir('holdem-study-startopen'), token: 'guard-token' });
  t.after(() => open.close());
  assert.equal((await request(open.port, 'guard-token', '/api/start', { body: { idempotencyKey: randomUUID(), mode: 'free' } })).status, 200, 'without a guard it starts');
});

test('#446: startDrill asks its guard before it takes the lock', async (t) => {
  const storeDir = createOwnedTempDir('holdem-study-beforelock');
  await assert.rejects(startDrill(storeDir, { mode: 'free', idempotencyKey: randomUUID() }, { beforeLock() { throw Object.assign(new Error('STUDY_RESTARTING'), { code: 'STUDY_RESTARTING' }); } }),
    { code: 'STUDY_RESTARTING' });
  assert.equal(fs.existsSync(path.join(storeDir, '.training')), false);
});
