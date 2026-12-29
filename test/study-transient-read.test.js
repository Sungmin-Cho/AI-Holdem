// #586: a real study service child whose own lock or descriptor cannot be read or written for a moment. The refusals are
// made inside the child by test/helpers/refuse-own-files-preload.mjs, as Windows makes them (EPERM: a name pending
// deletion, EBUSY: a file another program holds without sharing). On Windows the child runs with no option of its own; on
// macOS and Linux, where such an error is no moment, the test option `settleReads` has it judged as Windows does, so the
// same paths run there, and the last test pins what those systems do without it. The decisions alone, on a clock of the
// test's own, are test/study-self-check.test.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { studyBudget } from './helpers/platform.js';
import { openRun } from './helpers/lab-flop-worker.mjs';
import { pipelined } from './helpers/pipelined.mjs';
import { CONVERGE_MS, descriptorPath, launch, lockPath, serveChild, service, until, WIN32 } from './helpers/study-service-fixtures.mjs';
import { acquireOwnedLock, releaseOwnedLock, readOwnedLock } from '../engine/state.js';
import { createPrivateDirectory } from '../shared/platform-files.js';

const PRELOAD = new URL('./helpers/refuse-own-files-preload.mjs', import.meta.url).href;
const BUDGET = studyBudget({ coldStarts: 1, warmCalls: 8, extraMs: 60_000 });
const WAIT_MS = 4000;
// How long a test waits for a service to give its files up: the wait comes on top of what any other step may take.
const GIVES_UP_MS = WAIT_MS + CONVERGE_MS;
const RIVER = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', board: ['Ks', '9d', '4c', '7h', '2s'], tree: 'light' };
const absent = (file) => { try { fs.lstatSync(file); return false; } catch (error) { return error.code === 'ENOENT'; } };

// A child serving a new store. `refuse(place, code)` begins refusals and `lift()` ends them; `count(place)` is how many
// there were. `refuse(place, code, 'once')` is one refusal that is over by itself.
async function serve(t, { settleReads = !WIN32, ...options } = {}) {
  const storeDir = createOwnedTempDir('holdem-study-moment');
  const training = path.join(storeDir, '.training');
  createPrivateDirectory(training);
  const control = createOwnedTempDir('holdem-study-moment-control');
  const flag = path.join(control, 'refuse');
  const log = path.join(control, 'refusals.log');
  const child = serveChild(t, storeDir, { checkpointMs: 200, ...options, ...(settleReads ? { settleReads: true } : {}) }, {
    execArgv: ['--import', PRELOAD], env: { ...process.env, HOLDEM_TEST_OWN_FILES: JSON.stringify({ training, flag, log }) },
  });
  const written = () => { try { return JSON.parse(fs.readFileSync(descriptorPath(storeDir), 'utf8')); } catch { return null; } };
  await until(() => { assert.equal(child.child.exitCode, null, child.stderr()); return written(); });
  const first = written();
  const lines = () => { try { return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((line) => { const [what, at] = line.split(' '); return { what, at: Number(at) }; }); } catch { return []; } };
  const ask = (route, { method = 'GET', body, control = false } = {}) => {
    const asked = { answer: null };
    asked.done = fetch(`http://127.0.0.1:${first.port}${route}`, { method, signal: AbortSignal.timeout(60_000),
      headers: { ...(control ? { 'x-study-control': first.controlToken } : { 'x-drill-token': first.drillToken }), connection: 'close', ...(body ? { 'content-type': 'application/json' } : {}) }, body: body && JSON.stringify(body) })
      .then(async (response) => ({ status: response.status, body: await response.json() }), (error) => ({ status: null, error: String(error?.cause?.code ?? error?.message) }))
      .then((answer) => { asked.answer = answer; return answer; });
    return asked;
  };
  // The descriptor can be read a little before the start that writes it is over, and a refusal then ends the start (it is
  // no moment of a running service). A request is answered only after it.
  assert.equal((await ask('/api/health').done).status, 200, child.stderr());
  const stopped = () => /^STUDY_CHILD_STOPPED .*$/m.exec(child.stderr())?.[0] ?? null;
  // Waits for what only a service that goes on can do: one that stopped is told of at once, by its own words.
  const sees = (predicate) => until(() => { if (predicate()) return true; assert.equal(stopped(), null, child.stderr()); return false; });
  return { ...child, storeDir, training, first, written, ask, lines, stopped, sees,
    refuse: (place, code, once = '') => fs.writeFileSync(flag, `${place} ${code} ${once}`),
    lift: () => fs.rmSync(flag, { force: true }),
    count: (place) => lines().filter(({ what }) => what === place).length,
    exposures: () => fs.existsSync(path.join(training, 'grid-exposures.json')) };
}

test('#586: a service whose own files are refused for a moment stays, and answers only once they are read', { timeout: BUDGET }, async (t) => {
  const it = await serve(t);
  const same = (where) => {
    assert.equal(it.stopped(), null, where);
    assert.equal(it.written().instanceId, it.first.instanceId, where);
  };
  // `place` is refused at two looks and `begin` done meanwhile, `still` holding at the second. On Windows one look is two
  // PowerShell children and has no limit a test could count on: the second could come after the four seconds the service has,
  // which would then rightly stop. There the refusal is made once and is over by itself, and `still` is left to the others.
  const moment = async (place, code, begin, still) => {
    const before = it.count(place);
    it.refuse(place, code, WIN32 ? 'once' : '');
    const begun = begin();
    await it.sees(() => it.count(place) >= before + (WIN32 ? 1 : 2));
    if (!WIN32) { still(begun); it.lift(); }
    return begun;
  };
  // What is asked while `place` is refused is not answered however often it is looked at again, and is once it is not.
  // (On Windows a look ends with a second ACL proof: refused there, everything it read is worth nothing yet.)
  for (const [place, code] of [['read:descriptor', 'EPERM'], ['read:lock', 'EBUSY'], ...(WIN32 ? [['after:descriptor', 'EPERM']] : [])]) {
    const waiting = await moment(place, code, () => it.ask('/api/health'),
      ({ answer }) => assert.equal(answer, null, `${place}: answered while its files could not be read`));
    const { status, body } = await waiting.done;
    assert.deepEqual([status, body?.instanceId], [200, it.first.instanceId], `${place}: ${it.stderr()}`);
    same(place);
  }
  // The descriptor is gone, or damaged, and writing it anew is refused at its open, at either ACL proof of the new file
  // (before and after it is written; on Windows, the only system that makes them), or after it was cut to nothing.
  const lose = () => fs.unlinkSync(descriptorPath(it.storeDir));
  const damage = () => fs.writeFileSync(descriptorPath(it.storeDir), '{');
  for (const [place, code, spoil] of [['open:descriptor', 'EPERM', lose], ...(WIN32 ? [['proof:descriptor', 'EPERM', lose], ['proved:descriptor', 'EPERM', lose]] : []), ['write:descriptor', 'EBUSY', damage]]) {
    await moment(place, code, spoil, () => assert.equal(it.written(), null, place));
    await it.sees(() => it.written() !== null);
    assert.equal((await it.ask('/api/health').done).status, 200, `${place}: ${it.stderr()}`);
    same(place);
  }
  // The lab's proof alone, under the drill lock: no answer and no record of what it would have shown until it is made.
  it.refuse('gate:descriptor', 'EPERM');
  const spot = it.ask('/api/lab/spot', { method: 'POST', body: RIVER });
  await it.sees(() => it.count('gate:descriptor') >= 2);
  assert.deepEqual([spot.answer, it.exposures()], [null, false], 'a lab answer left, or was recorded, without the proof');
  it.lift();
  assert.equal((await spot.done).status, 200, it.stderr());
  assert.equal(it.exposures(), true);
  same('gate');
  // An open measurement run is what a lab request is told, with no proof asked for: the moment does not hide it, from one
  // that waits for the moment to pass as the run is opened, nor from one that comes after.
  const refusedBefore = it.count('gate:descriptor');
  it.refuse('gate:descriptor', 'EPERM');
  const waits = it.ask('/api/lab/spot', { method: 'POST', body: RIVER });
  await it.sees(() => it.count('gate:descriptor') > refusedBefore);
  assert.equal(waits.answer, null);
  fs.writeFileSync(path.join(it.training, 'session.next'), JSON.stringify(openRun()), { mode: 0o600 });
  fs.renameSync(path.join(it.training, 'session.next'), path.join(it.training, 'drill-session.json'));
  const locked = ({ status, body }) => [status, body?.code];
  assert.deepEqual(locked(await waits.done), [409, 'GRID_LOCKED']);
  const before = it.count('gate:descriptor');
  assert.deepEqual([...locked(await it.ask('/api/lab/spot', { method: 'POST', body: RIVER }).done), it.count('gate:descriptor')], [409, 'GRID_LOCKED', before]);
  it.lift();
  same('measurement run');
  fs.unlinkSync(path.join(it.training, 'drill-session.json'));
  // Two that hold the drill lock across a wait, and a stop behind them, heard in one turn while the files are refused: neither
  // finds the lock held by the other (the synchronous wait for it is three seconds, and ends LOCKED), and the stop is heard.
  // (On Windows it is the first one's own look that is refused, once: the other two are heard in that same turn.)
  const current = { path: '/api/current', headers: { 'x-drill-token': it.first.drillToken } };
  let answered = 0;
  const heard = await moment(WIN32 ? 'ask:descriptor' : 'read:descriptor', 'EBUSY', () => ({ done: pipelined(it.first.port, [current, current,
    { method: 'POST', path: '/internal/shutdown', headers: { 'x-study-control': it.first.controlToken }, body: { expectedInstanceId: it.first.instanceId } }],
  { onAnswers: (n) => { answered = n; } }).then((answers) => ({ answers }), (error) => ({ error })) }),
  () => assert.equal(answered, 0, 'answered while its files could not be read'));
  const { answers, error } = await heard.done;
  assert.ok(answers, `${error} ${it.stderr()}`);
  const [one, two, stop] = answers;
  assert.deepEqual([two, stop.status], [one, 200], JSON.stringify(answers));
  assert.notEqual(JSON.parse(one.text).code, 'LOCKED');
  const { code, err } = await it.closed;
  assert.match(err, /^STUDY_CHILD_STOPPED shutdown requested /m);
  assert.deepEqual([code, absent(lockPath(it.storeDir)), absent(descriptorPath(it.storeDir))], [0, true, true], err);
});

test('#586: a service whose own lock stays refused stops by itself, with nobody asking, after about four seconds', { timeout: BUDGET }, async (t) => {
  const it = await serve(t);
  it.refuse('read:lock', 'EBUSY');
  await until(() => it.stopped() !== null, GIVES_UP_MS);
  it.lift();
  const { code, err } = await it.closed;
  assert.match(err, /^STUDY_CHILD_STOPPED checkpoint STUDY_DESCRIPTOR_CORRUPT .*fs=EBUSY/m);
  const [first] = it.lines();
  const stopped = it.lines().find(({ what }) => what === 'stopped');
  assert.ok(stopped.at - first.at >= WAIT_MS - 50, `it gave up after ${stopped.at - first.at} ms`);
  assert.ok(stopped.at - first.at < WAIT_MS + 20_000, `it stayed for ${stopped.at - first.at} ms`);
  assert.deepEqual([code, absent(lockPath(it.storeDir)), absent(descriptorPath(it.storeDir))], [0, true, true], err);
});

test('#586: a request that waits for a service that gives up is refused as the stop begins, not left hanging', {
  timeout: BUDGET, skip: WIN32 && 'the same code on every system, and one more service start on Windows',
}, async (t) => {
  // The stop is held before it closes the listener: what the request hears is the service's own refusal, not a connection
  // cut at the end of the stop.
  const held = path.join(createOwnedTempDir('holdem-study-moment-stop'), 'go');
  const it = await serve(t, { disposeHoldFile: held });
  t.after(() => fs.writeFileSync(held, ''));
  it.refuse('read:descriptor', 'EPERM');
  const waiting = it.ask('/api/health');
  await until(() => waiting.answer !== null, GIVES_UP_MS);
  assert.deepEqual([waiting.answer.status, waiting.answer.body?.code], [500, 'STUDY_DESCRIPTOR_CORRUPT'], it.stderr());
  await until(() => it.stopped() !== null);
  assert.equal(it.child.exitCode, null);
  it.lift();
  fs.writeFileSync(held, '');
  assert.equal((await it.closed).code, 0);
});

test('#586: a service whose idle time ran out while its files were refused answers who waited, then idles out', {
  timeout: BUDGET, skip: WIN32 && 'the same code on every system, and one more service start on Windows',
}, async (t) => {
  const idleTimeoutMs = 1000;
  const it = await serve(t, { idleTimeoutMs });
  it.refuse('read:descriptor', 'EPERM');
  const waiting = it.ask('/internal/nothing', { control: true });
  await it.sees(() => it.count('read:descriptor') >= 2 && Date.now() - it.lines()[0].at > idleTimeoutMs + 200);
  it.lift();
  // (A request with the control token is no activity: what keeps the service up for it is that it waits.)
  const { status, body } = await waiting.done;
  assert.deepEqual([status, body?.code], [404, 'NOT_FOUND'], it.stderr());
  assert.match((await it.closed).err, /^STUDY_CHILD_STOPPED idle /m);
});

for (const [name, replace] of [['gone', false], ['another owner\'s', true]]) {
  test(`#586: a service whose lock is ${name} once it can look again stops at once`, {
    timeout: BUDGET, skip: WIN32 && 'a lock folder is not moved aside under a running child on Windows; the judgement is test/study-self-check.test.js',
  }, async (t) => {
    const it = await serve(t);
    it.refuse('read:lock', 'EBUSY');
    const waiting = it.ask('/api/health');
    await it.sees(() => it.count('read:lock') >= 2);
    assert.equal(it.stopped(), null);
    fs.renameSync(lockPath(it.storeDir), path.join(it.training, 'retired.lock.d'));
    const other = replace ? acquireOwnedLock(it.training, 'study.lock.d') : null;
    if (other) t.after(() => { releaseOwnedLock(other); });
    it.lift();
    const { err } = await it.closed;
    assert.match(err, replace ? /^STUDY_CHILD_STOPPED checkpoint STUDY_DESCRIPTOR_CORRUPT .*own lock status=alive/m : /^STUDY_CHILD_STOPPED checkpoint STUDY_DESCRIPTOR_CORRUPT .*own lock absent/m);
    const [first] = it.lines();
    assert.ok(it.lines().find(({ what }) => what === 'stopped').at - first.at < WAIT_MS, 'it waited on a lock that is not its own');
    assert.notEqual((await waiting.done).status, 200);
    if (other) assert.equal(readOwnedLock(it.training, 'study.lock.d')?.pid, process.pid, 'the other owner\'s lock was removed');
  });
}

for (const [name, replace] of [['gone', false], ['another owner\'s', true]]) {
  test(`#586: a service whose lock is ${name} does not answer the request that finds it so, and stops at once`, {
    timeout: BUDGET, skip: WIN32 && 'a lock folder is not moved aside under a running child on Windows; the same code on every system',
  }, async (t) => {
    // (Nothing is refused here. The next checkpoint can be a second away, and may still be the one that finds it.)
    const it = await serve(t, { checkpointMs: 1000 });
    fs.renameSync(lockPath(it.storeDir), path.join(it.training, 'retired.lock.d'));
    const other = replace ? acquireOwnedLock(it.training, 'study.lock.d') : null;
    if (other) t.after(() => { releaseOwnedLock(other); });
    assert.notEqual((await it.ask('/api/health').done).status, 200, it.stderr());
    const { err } = await it.closed;
    assert.match(err, replace ? /^STUDY_CHILD_STOPPED (request|checkpoint) STUDY_DESCRIPTOR_CORRUPT .*own lock status=alive/m : /^STUDY_CHILD_STOPPED (request|checkpoint) STUDY_DESCRIPTOR_CORRUPT .*own lock absent/m);
    if (other) assert.equal(readOwnedLock(it.training, 'study.lock.d')?.pid, process.pid, 'the other owner\'s lock was removed');
  });
}

test('#586: the test option takes only true, at the launcher and in the child, and is not passed on when it is not given', { timeout: BUDGET }, async (t) => {
  const api = await service();
  const storeDir = createOwnedTempDir('holdem-study-moment-option');
  for (const settleReads of [false, 'yes', null]) {
    await assert.rejects(api.ensureStudyService(storeDir, { testOptions: { settleReads } }), TypeError, String(settleReads));
  }
  createPrivateDirectory(path.join(storeDir, '.training'));
  const { code, err } = await serveChild(t, storeDir, { settleReads: false }).closed;
  assert.deepEqual([code, /invalid study test options/.test(err), absent(lockPath(storeDir))], [1, true, true], err);
  const { children } = await launch(t, { testOptions: { idleTimeoutMs: 60_000 } });
  assert.deepEqual(children[0].spawnargs.filter((arg) => arg.includes('settleReads')), []);
});

test('#586: on macOS and Linux a service stops at the first refusal, at a checkpoint, a request or the lab\'s proof', {
  timeout: BUDGET, skip: WIN32 && 'what the other systems do',
}, async (t) => {
  for (const [who, place, reason] of [['checkpoint', 'read:lock', /^STUDY_CHILD_STOPPED checkpoint STUDY_DESCRIPTOR_CORRUPT .*fs=EPERM/m],
    ['publish', 'open:descriptor', /^STUDY_CHILD_STOPPED checkpoint EPERM /m],
    ['request', 'ask:descriptor', /^STUDY_CHILD_STOPPED request STUDY_DESCRIPTOR_CORRUPT .*fs=EPERM/m],
    ['lab', 'gate:descriptor', /^STUDY_CHILD_STOPPED request STUDY_DESCRIPTOR_CORRUPT .*fs=EPERM/m]]) {
    await t.test(who, async (t) => {
      const it = await serve(t, { settleReads: false });
      it.refuse(place, 'EPERM');
      if (who === 'publish') fs.unlinkSync(descriptorPath(it.storeDir));
      const asked = who === 'request' ? it.ask('/api/health') : who === 'lab' ? it.ask('/api/lab/spot', { method: 'POST', body: RIVER }) : null;
      await until(() => it.stopped() !== null);
      it.lift();
      const { err } = await it.closed;
      assert.match(err, reason);
      assert.equal(it.lines().findIndex(({ what }) => what === 'stopped'), 1, 'it looked again before it stopped');
      if (asked) assert.notEqual((await asked.done).status, 200);
    });
  }
});
