// #418: a store whose `.training` refuses a new subdirectory (a deny entry on Windows, a read-only mode elsewhere) cannot
// take the study service's lock — the child cannot make the lock's temporary directory. The client used to wait out its
// whole budget and report STUDY_DESCRIPTOR_CORRUPT, the code of a damaged descriptor, which sends the user to the
// recovery tool; that tool removes nothing here and the open fails the same way again. The cause now has its own code,
// reached as soon as the child that was started has ended with it, and the store opens again once the permission is back.
//   - a refused open names STUDY_LOCK_PERMISSION_DENIED and leaves no lock behind;
//   - the same store opens after the permission is restored;
//   - a damaged descriptor, and a training directory that is not private, still end as STUDY_DESCRIPTOR_CORRUPT (the
//     judgment this code must not weaken).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { descriptorPath, launch, lockPath, service } from './helpers/study-service-fixtures.mjs';
import { withPlatformDeadline, platformNow } from '../shared/platform-files.js';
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

test('#418: a child whose lock directory fails for another reason (ENOSPC) keeps the old judgment: the open ends at its budget as a damaged descriptor', { timeout: 3 * BUDGET }, async (t) => {
  const api = await service();
  const storeDir = await storeWithTraining(t, api);
  const { children, exits, onChild } = trackChildren();
  const error = await failureOf(withPlatformDeadline(platformNow() + 4000,
    () => api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: 'ENOSPC' } })));
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', `${error?.code}: ${error?.message}`);
  assert.equal(children.length, 1, 'the child was started');
  // The four seconds may end before a slow child (Windows cold starts) reaches the lock directory: wait for the child to end,
  // so the verdict above is known to be about a child that did fail on ENOSPC, with the status every failed start has.
  let giveUp;
  try {
    await Promise.race([exits[0].done, new Promise((resolve, reject) => { giveUp = setTimeout(() => reject(new Error('the child did not end')), BUDGET); })]);
  } finally { clearTimeout(giveUp); }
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

const COMING_UP = {
  'a lock that is not yet proven': () => ({ status: 'unknown', stat: null, exact: null }),
  'a lock that is replaced between its two reads': () => { throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT lock:replaced'), { code: 'STUDY_DESCRIPTOR_CORRUPT', lockReplaced: true }); },
};
for (const [what, show] of Object.entries(COMING_UP)) {
  test(`#418: after the child's refusal, ${what} is another client's service coming up: the open reads again and attaches to it`,
    { timeout: 3 * BUDGET }, async (t) => {
      const api = await service();
      const storeDir = await storeWithTraining(t, api);
      const { exits, onChild } = trackChildren();
      let other = null;
      let shown = 0;
      const restore = api.injectSpawnedLockReader((ctx, read) => {
        if (exits[0]?.exitedAt == null) return read(ctx);
        if (other === null) { other = otherClient(storeDir); other.catch(() => {}); }
        const real = read(ctx);
        if (real !== null) return real;
        shown += 1;
        return show();
      });
      t.after(restore);
      const opened = await api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: 'EACCES' } }).then((handle) => ({ handle }), (error) => error);
      restore();
      const second = await other;
      t.after(async () => { try { await api.stopStudyService(storeDir, { expectedInstanceId: second.instanceId }); } catch { /* ended already */ } });
      assert.equal(exits[0].status, 73, 'the first child ended with the refusal status');
      assert.ok(shown > 0, 'the reads after the refusal showed the coming-up lock');
      assert.equal(opened instanceof Error ? opened.code : undefined, undefined, `${opened?.code}: ${opened?.message}`);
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
