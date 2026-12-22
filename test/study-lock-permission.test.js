// #418: a store whose `.training` refuses a new subdirectory (a deny entry on Windows, a read-only mode elsewhere) cannot
// take the study service's lock — the child cannot make the lock's temporary directory. The client used to wait out its
// whole budget and report STUDY_DESCRIPTOR_CORRUPT, the code of a damaged descriptor, which sends the user to the
// recovery tool; that tool removes nothing here and the open fails the same way again. The cause now has its own code,
// reached as soon as the child that was started has ended with it, and the store opens again once the permission is back.
//   - a refused open names STUDY_LOCK_PERMISSION_DENIED and leaves no lock behind;
//   - the same store opens after the permission is restored;
//   - a damaged descriptor, and a training directory that is not private, still end as STUDY_DESCRIPTOR_CORRUPT (the
//     judgment this code must not weaken); so does a child that ends for another reason (ENOSPC), which keeps being read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { descriptorPath, launch, lockPath, service } from './helpers/study-service-fixtures.mjs';
import { studyBudget } from './helpers/platform.js';

const WIN32 = process.platform === 'win32';
const BUDGET = studyBudget({ coldStarts: 3, warmCalls: 6, extraMs: 60_000 });
const failureOf = (promise) => promise.then(() => null, (error) => error);

// The real thing, on Windows only: a deny entry for "create subdirectories" on the training directory (what the issue
// describes), taken off again by name. The private-path check does not see it (it reads owner and mode, and on Windows
// the ACL's owner and allow entries), so the open gets as far as starting a child. Elsewhere that check refuses a
// directory that is not mode 0700 before any child starts, which is a damaged store as it always was — there the same
// failure of the child is made by the test seam `lockDirectoryError`.
function denySubdirectories(dir) {
  const result = spawnSync('icacls', [dir, '/deny', `${os.userInfo().username}:(AD)`], { encoding: 'utf8' });
  assert.equal(result.status, 0, `icacls deny: ${result.stdout}${result.stderr}`);
}
function allowSubdirectories(dir) {
  const result = spawnSync('icacls', [dir, '/remove:d', os.userInfo().username], { encoding: 'utf8' });
  assert.equal(result.status, 0, `icacls remove: ${result.stdout}${result.stderr}`);
}

// A store whose training directory exists and holds no lock: a first open and a stop make it.
async function storeWithTraining(t, api) {
  const storeDir = createOwnedTempDir('holdem-study-permission');
  const first = await launch(t, {}, storeDir);
  await api.stopStudyService(storeDir, { expectedInstanceId: first.handle.instanceId });
  assert.equal(fs.existsSync(lockPath(storeDir)), false, 'the first service left no lock');
  return storeDir;
}
// One poll after the child's end: a read of the lock and a short sleep (Windows reads take seconds under load). The old
// judgment ended at the whole open budget, a minute or more on Windows.
const AT_ONCE_MS = WIN32 ? 20_000 : 3_000;
const trackChildren = () => {
  const children = [];
  const exits = [];
  return {
    children,
    exits,
    onChild(child) {
      child.ref();
      children.push(registerOwnedProcess(child, 'study service'));
      const exit = { exitedAt: null, status: null };
      exit.done = new Promise((resolve) => child.once('exit', (status) => { exit.exitedAt = Date.now(); exit.status = status; resolve(); }));
      exits.push(exit);
    },
  };
};
function assertRefusedAtOnce(error, rejectedAt, exits, children, storeDir) {
  assert.equal(error?.code, 'STUDY_LOCK_PERMISSION_DENIED', `${error?.code}: ${error?.message}`);
  assert.match(error.message, /new subdirectory.*recovery tool does not help/, 'the command line names the cause');
  assert.equal(children.length, 1, 'one child was started');
  assert.equal(exits[0].status, 73, 'the child ended with the refusal status');
  assert.ok(rejectedAt >= exits[0].exitedAt, 'the verdict came after the child ended');
  assert.ok(rejectedAt - exits[0].exitedAt < AT_ONCE_MS, `ended with the child, not at the budget: ${rejectedAt - exits[0].exitedAt} ms after it`);
  assert.equal(fs.existsSync(lockPath(storeDir)), false, 'no lock was left');
}

for (const errno of ['EACCES', 'EPERM']) {
  test(`#418: a child that cannot make the lock's directory (${errno}) ends the open with its own code at once; the store opens afterwards`,
    { timeout: 3 * BUDGET }, async (t) => {
      const api = await service();
      const storeDir = await storeWithTraining(t, api);
      const { children, exits, onChild } = trackChildren();
      const error = await failureOf(api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: errno } }));
      assertRefusedAtOnce(error, Date.now(), exits, children, storeDir);
      const again = await api.ensureStudyService(storeDir, { onChild });
      t.after(async () => { try { await api.stopStudyService(storeDir, { expectedInstanceId: again.instanceId }); } catch { /* ended already */ } });
      assert.equal(typeof again.studyUrl, 'string', 'the same store opens when nothing refuses the directory');
    });
}

test('#418: a child whose lock directory fails for another reason (ENOSPC) is not a refusal: the open keeps reading the lock after the child\'s end', { timeout: 3 * BUDGET }, async (t) => {
  const api = await service();
  const storeDir = await storeWithTraining(t, api);
  const { children, exits, onChild } = trackChildren();
  // After the child has ended (status 1), the open must go on reading: the third plain "no lock" read after its end stops
  // the open with a sentinel, which is how the test knows the open did not judge on any of them. Nothing here depends on how
  // fast the child starts or ends.
  const polled = new Error('the open read again after the child ended');
  let after = 0;
  const restore = api.injectSpawnedLockReader((ctx, read) => {
    const real = read(ctx);
    if (exits[0]?.exitedAt != null && real === null && ++after >= 3) throw polled;
    return real;
  });
  t.after(restore);
  const error = await failureOf(api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: 'ENOSPC' } }));
  restore();
  assert.equal(error, polled, `${error?.code}: ${error?.message}`);
  assert.equal(children.length, 1, 'the child was started');
  assert.equal(exits[0].status, 1, 'the injected ENOSPC ended the child as any other failed start');
  assert.equal(fs.existsSync(lockPath(storeDir)), false, 'no lock was left');
});

test('#418: the test option names only the three errno codes it knows; any other value is refused before a child starts', { timeout: 3 * BUDGET }, async (t) => {
  const api = await service();
  const storeDir = await storeWithTraining(t, api);
  const { children, onChild } = trackChildren();
  for (const value of ['EIO', 'eacces', 1, true]) {
    const error = await failureOf(api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: value } }));
    assert.equal(error?.name, 'TypeError', `${String(value)}: ${error?.name}: ${error?.message}`);
    assert.match(error.message, /invalid study test options/);
  }
  assert.equal(children.length, 0, 'no child was started for a refused option');
});

// The open that started a child must not call a refusal when what it reads after the child's end is another client's service
// coming up. Scripted: from the first read after the refusal, a second client opens the same store, and the reads show its lock
// as not yet proven, or as replaced, until the lock really exists; then the real reads follow.
// Another client of the same store is another process: in this process a second open joins the first one's pending
// promise (`inFlight`) and would end with its failure.
function otherClient(storeDir) {
  const href = new URL('../tools/study-service.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { ensureStudyService } from ${JSON.stringify(href)}; const h = await ensureStudyService(process.argv[1], {}); console.log(JSON.stringify({ instanceId: h.instanceId })); process.exit(0);`,
    storeDir], { stdio: ['ignore', 'pipe', 'pipe'] });
  registerOwnedProcess(child, 'other study client');
  const out = [], err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  return new Promise((resolve, reject) => child.once('close', (status) => {
    if (status !== 0) return reject(new Error(`other client ended ${status}: ${Buffer.concat(err).toString('utf8')}`));
    resolve(JSON.parse(Buffer.concat(out).toString('utf8')));
  }));
}

// `call` counts the reads made after the refusing child's end (1 = the first); `real` is what the read found. Each shows the
// open what a client sees while another client's service comes up, and the open must read again, not judge.
const sleepSync = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const COMING_UP = {
  'a lock that is not yet proven': (call, real) => (call === 1 || real === null ? { status: 'unknown', stat: null, exact: null } : real),
  'a lock that is replaced between its two reads': (call, real) => {
    if (call === 1 || real === null) throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT lock:replaced'), { code: 'STUDY_DESCRIPTOR_CORRUPT', lockReplaced: true });
    return real;
  },
  // A read that answers "no lock" for a lock that vanished while it was read (it is the other client's lock, installed in
  // its place): the answer is null although the lock is there. The first read waits until the other client's lock exists.
  'a read that answers no lock while the other client\'s lock is there': (call, real, lockFile) => {
    if (call > 1) return real;
    const until = Date.now() + BUDGET;
    while (!fs.existsSync(lockFile) && Date.now() < until) sleepSync(10);
    return null;
  },
};
// With `transientCheck`, the fresh path check of the verdict fails once the way a Windows lookup does for a moment (a
// pending-read failure): it is asked again, and the open still attaches to the other client's service.
const comingUpCases = [
  ...Object.entries(COMING_UP).map(([what, show]) => ({ what, show, transientCheck: false })),
  { what: 'a read that answers no lock while the other client\'s lock is there, and a path check that fails once for a moment', show: COMING_UP['a read that answers no lock while the other client\'s lock is there'], transientCheck: true },
];
for (const { what, show, transientCheck } of comingUpCases) {
  test(`#418: after the child's refusal, ${what} is another client's service coming up: the open reads again and attaches to it`,
    { timeout: 3 * BUDGET }, async (t) => {
      const api = await service();
      const storeDir = await storeWithTraining(t, api);
      const { exits, onChild } = trackChildren();
      let other = null;
      let calls = 0;
      let shown = 0;
      let checks = 0;
      const restore = api.injectSpawnedLockReader((ctx, read) => {
        if (exits[0]?.exitedAt == null) return read(ctx);
        if (other === null) { other = otherClient(storeDir); other.catch(() => {}); }
        calls += 1;
        const real = read(ctx);
        if (calls === 1) shown += 1; // every variant shows its coming-up lock on the first read (a throw must not skip the count)
        const answer = show(calls, real, lockPath(storeDir));
        if (answer !== real) shown += 1;
        return answer;
      }, (ctx, real) => {
        checks += 1;
        if (transientCheck && checks === 1) throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT read'), { code: 'STUDY_DESCRIPTOR_CORRUPT', reclaimPending: true });
        return real(ctx);
      });
      t.after(restore);
      const opened = await api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: 'EACCES' } }).then((handle) => ({ handle }), (error) => error);
      restore();
      const second = await other;
      t.after(async () => { try { await api.stopStudyService(storeDir, { expectedInstanceId: second.instanceId }); } catch { /* ended already */ } });
      assert.equal(exits[0].status, 73, 'the first child ended with the refusal status');
      assert.ok(!(opened instanceof Error), `the open ended with ${opened?.code}: ${opened?.message}`);
      assert.ok(shown > 0, 'the reads after the refusal showed the coming-up lock');
      if (transientCheck) assert.ok(checks >= 2, 'the path check failed once and was asked again');
      assert.equal(opened.handle.instanceId, second.instanceId, 'the open attached to the other client\'s service');
    });
}

test('#418: a deny entry for creating subdirectories on the training directory ends the open with its own code; the store opens once it is removed',
  { timeout: 3 * BUDGET, skip: !WIN32 && 'a Windows deny entry' }, async (t) => {
    const api = await service();
    const storeDir = await storeWithTraining(t, api);
    const training = path.join(storeDir, '.training');
    denySubdirectories(training);
    let restored = false;
    const restore = () => { if (!restored) { restored = true; allowSubdirectories(training); } };
    t.after(restore);
    const { children, exits, onChild } = trackChildren();
    const error = await failureOf(api.ensureStudyService(storeDir, { onChild }));
    assertRefusedAtOnce(error, Date.now(), exits, children, storeDir);
    restore();
    const again = await api.ensureStudyService(storeDir, { onChild });
    t.after(async () => { try { await api.stopStudyService(storeDir, { expectedInstanceId: again.instanceId }); } catch { /* ended already */ } });
    assert.equal(typeof again.studyUrl, 'string', 'the store opens again once the permission is back');
  });

test('#418: a directory that is not private is still refused as before, and its open does not start a service', { timeout: 3 * BUDGET, skip: WIN32 && 'POSIX modes' }, async (t) => {
  const api = await service();
  const storeDir = await storeWithTraining(t, api);
  const training = path.join(storeDir, '.training');
  fs.chmodSync(training, 0o500);
  t.after(() => fs.chmodSync(training, 0o700));
  const { children, onChild } = trackChildren();
  const error = await failureOf(api.ensureStudyService(storeDir, { onChild }));
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', `${error?.code}: ${error?.message}`);
  assert.equal(children.length, 0, 'no child was started for a directory that is not private');
});

test('#418: a damaged descriptor still ends as STUDY_DESCRIPTOR_CORRUPT, not as a permission failure', { timeout: 3 * BUDGET }, async (t) => {
  const api = await service();
  const { storeDir, handle } = await launch(t);
  await api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId });
  fs.writeFileSync(descriptorPath(storeDir), '{"damaged":');
  const error = await failureOf(api.ensureStudyService(storeDir));
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', `${error?.code}: ${error?.message}`);
});
