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
import { spawnSync } from 'node:child_process';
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
const trackChildren = () => {
  const children = [];
  return { children, onChild(child) { child.ref(); children.push(registerOwnedProcess(child, 'study service')); } };
};
function assertRefusedAtOnce(error, elapsed, children, storeDir) {
  assert.equal(error?.code, 'STUDY_LOCK_PERMISSION_DENIED', `${error?.code}: ${error?.message}`);
  assert.match(error.message, /new subdirectory.*recovery tool does not help/, 'the command line names the cause');
  assert.ok(elapsed < BUDGET / 2, `ended as soon as the child ended, not at the budget: ${elapsed} ms`);
  assert.equal(children.length, 1, 'one child was started');
  assert.equal(fs.existsSync(lockPath(storeDir)), false, 'no lock was left');
}

for (const errno of ['EACCES', 'EPERM']) {
  test(`#418: a child that cannot make the lock's directory (${errno}) ends the open with its own code at once; the store opens afterwards`,
    { timeout: 3 * BUDGET }, async (t) => {
      const api = await service();
      const storeDir = await storeWithTraining(t, api);
      const { children, onChild } = trackChildren();
      const started = Date.now();
      const error = await failureOf(api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: errno } }));
      assertRefusedAtOnce(error, Date.now() - started, children, storeDir);
      const again = await api.ensureStudyService(storeDir, { onChild });
      t.after(async () => { try { await api.stopStudyService(storeDir, { expectedInstanceId: again.instanceId }); } catch { /* ended already */ } });
      assert.equal(typeof again.studyUrl, 'string', 'the same store opens when nothing refuses the directory');
    });
}

test('#418: a child whose lock directory fails for another reason (ENOSPC) keeps the old judgment: the open ends at its budget as a damaged descriptor', { timeout: 3 * BUDGET }, async (t) => {
  const api = await service();
  const storeDir = await storeWithTraining(t, api);
  const { children, onChild } = trackChildren();
  const error = await failureOf(withPlatformDeadline(platformNow() + 4000,
    () => api.ensureStudyService(storeDir, { onChild, testOptions: { lockDirectoryError: 'ENOSPC' } })));
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', `${error?.code}: ${error?.message}`);
  assert.equal(children.length, 1, 'the child was started');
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

test('#418: a deny entry for creating subdirectories on the training directory ends the open with its own code; the store opens once it is removed',
  { timeout: 3 * BUDGET, skip: !WIN32 && 'a Windows deny entry' }, async (t) => {
    const api = await service();
    const storeDir = await storeWithTraining(t, api);
    const training = path.join(storeDir, '.training');
    denySubdirectories(training);
    let restored = false;
    const restore = () => { if (!restored) { restored = true; allowSubdirectories(training); } };
    t.after(restore);
    const { children, onChild } = trackChildren();
    const started = Date.now();
    const error = await failureOf(api.ensureStudyService(storeDir, { onChild }));
    assertRefusedAtOnce(error, Date.now() - started, children, storeDir);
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
