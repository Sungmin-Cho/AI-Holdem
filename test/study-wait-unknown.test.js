// #437: the study service's client waits (`waitForLiveService`, and the ensure that has started a child) read a lock
// again where one read fails for a moment, and still fail at once where the read is a verdict.
//   - the lock `owner` was proved alive on reads `unknown` (its start time cannot be looked up just now): read again to
//     the deadline, with nothing adopted, signalled, reclaimed or started meanwhile; a dead owner, another pid or recorded
//     start time and an absent lock end the wait at once, as before;
//   - the lock directory replaced between the two directory reads of one read (a child's reclaim or install in progress)
//     is read again by the ensure that started that child, and fails at once everywhere else.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { launch, lockPath, service } from './helpers/study-service-fixtures.mjs';
import { withPlatformDeadline, platformNow } from '../shared/platform-files.js';
import { studyBudget } from './helpers/platform.js';

const WIN32 = process.platform === 'win32';
const BUDGET = studyBudget({ coldStarts: 1, warmCalls: 6, extraMs: 30_000 });
const failureOf = (promise) => promise.then(() => null, (error) => error);

// `read(call, real)` stands in for the lock read of the wait loop; `calls` lists what it answered.
async function withReader(api, read) {
  const calls = [];
  const restore = api.injectWaitLockReader((ctx, readLock) => {
    const real = readLock(ctx);
    const answer = read(calls.length + 1, real);
    calls.push(answer === real ? 'real' : (answer?.status ?? 'absent'));
    return answer;
  });
  return { calls, restore };
}

test('#437: a lock read `unknown` while the same lock, pid and recorded start time are being waited on is read again', { timeout: 3 * BUDGET }, async (t) => {
  const { storeDir, handle, api } = await launch(t);
  const fetched = [];
  const realFetch = globalThis.fetch;

  await t.test('alive, unknown, unknown, alive: the service is found running, and nothing was asked of it meanwhile', async () => {
    const { calls, restore } = await withReader(api, (call, real) => (call <= 2 ? { ...real, status: 'unknown' } : real));
    globalThis.fetch = (url, ...rest) => { fetched.push([calls.length, String(url)]); return realFetch(url, ...rest); };
    try {
      const found = await api.inspectStudyService(storeDir);
      assert.equal(found.status, 'running');
      assert.equal(found.instanceId, handle.instanceId);
    } finally { restore(); globalThis.fetch = realFetch; }
    assert.deepEqual(calls.slice(0, 3), ['unknown', 'unknown', 'real'], 'read again after each unknown');
    assert.ok(fetched.length > 0 && fetched.every(([seen]) => seen >= 3), `no request before the lock read alive again: ${JSON.stringify(fetched)}`);
  });

  await t.test('unknown to the deadline: refused with the same code, nothing sent to the service, the lock and descriptor kept', async () => {
    const before = [fs.readFileSync(path.join(lockPath(storeDir), 'pid'), 'utf8'), fs.readFileSync(path.join(storeDir, '.training', 'study-service.json'), 'utf8')];
    // The clock jumps past the wait's deadline after the fourth read, so the deadline is met without waiting for it.
    let skew = 0;
    const { calls, restore } = await withReader(api, (call, real) => { if (call === 4) skew += 60 * 60 * 1000; return { ...real, status: 'unknown' }; });
    fetched.length = 0;
    globalThis.fetch = (url, ...rest) => { fetched.push(String(url)); return realFetch(url, ...rest); };
    let error;
    try {
      const now = () => performance.now() + skew;
      error = await failureOf(withPlatformDeadline(now() + 10 * 60 * 60 * 1000, () => api.inspectStudyService(storeDir), { now }));
    } finally { restore(); globalThis.fetch = realFetch; }
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(error.message, /owner unknown pid=\d+ recorded=\S+/, 'the last unproven read is named');
    assert.deepEqual(calls, ['unknown', 'unknown', 'unknown', 'unknown'], 'read again until the deadline, not once');
    assert.deepEqual(fetched, [], 'no health or control request while the owner is not proved');
    assert.deepEqual([fs.readFileSync(path.join(lockPath(storeDir), 'pid'), 'utf8'), fs.readFileSync(path.join(storeDir, '.training', 'study-service.json'), 'utf8')], before);
    assert.equal((await api.inspectStudyService(storeDir)).instanceId, handle.instanceId, 'the service was left running');
  });

  await t.test('the verification that failed is not an answer while the lock reads unknown: it is read again, then verified', async () => {
    // The first health request is lost (a transport failure), and the lock read for it reads unknown: no answer is
    // taken from that, and nothing is asked of the service until the same lock reads alive again.
    const { calls, restore } = await withReader(api, (call, real) => (call === 2 ? { ...real, status: 'unknown' } : real));
    fetched.length = 0;
    let lost = 0;
    globalThis.fetch = (url, ...rest) => {
      fetched.push([calls.length, String(url)]);
      if (lost++ === 0) return Promise.reject(new TypeError('fetch failed'));
      return realFetch(url, ...rest);
    };
    try {
      const found = await api.inspectStudyService(storeDir);
      assert.equal(found.instanceId, handle.instanceId);
    } finally { restore(); globalThis.fetch = realFetch; }
    assert.deepEqual(calls.slice(0, 3), ['real', 'unknown', 'real']);
    assert.ok(fetched.slice(1).every(([seen]) => seen >= 3), `no request while the lock read unknown: ${JSON.stringify(fetched)}`);
  });

  await t.test('a lost verification followed by another live owner is refused at once: no third read, no second verification', async () => {
    // Call 2 is the read after the lost request. Another pid reading alive is a verdict, not an unproven owner.
    const { calls, restore } = await withReader(api, (call, real) => (call === 2 ? { ...real, pid: real.pid + 1 } : real));
    fetched.length = 0;
    globalThis.fetch = (url, ...rest) => {
      fetched.push(String(url));
      return fetched.length === 1 ? Promise.reject(new TypeError('fetch failed')) : realFetch(url, ...rest);
    };
    let error;
    try { error = await failureOf(api.inspectStudyService(storeDir)); } finally { restore(); globalThis.fetch = realFetch; }
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.equal(calls.length, 2, 'nothing read after the other owner');
    assert.equal(fetched.length, 1, 'no second verification');
  });

  await t.test('a wrong health answer with a valid descriptor stays closed when the lock then reads unknown', async () => {
    const { calls, restore } = await withReader(api, (call, real) => (call === 2 ? { ...real, status: 'unknown' } : real));
    fetched.length = 0;
    globalThis.fetch = (url, init, ...rest) => {
      fetched.push(String(url));
      // The probe with the wrong token is answered for real; the real health request is answered as another instance.
      if (init?.headers?.['x-drill-token'] === 'invalid-study-health-probe') return realFetch(url, init, ...rest);
      return Promise.resolve(new Response(JSON.stringify({ ok: true, protocolVersion: 1, capabilities: { study: true }, pid: handle.pid + 1 }), { status: 200 }));
    };
    let error;
    try { error = await failureOf(api.inspectStudyService(storeDir)); } finally { restore(); globalThis.fetch = realFetch; }
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(error.message, /health answer/, 'the answer that was refused is the failure');
    assert.deepEqual(calls.slice(0, 2), ['real', 'unknown']);
    assert.equal(fetched.length, 2, 'one verification, not a second');
  });

  await t.test('the lock reading unknown at the end of a verification is read again and verified afresh', async () => {
    // Call 1 is the loop's read, call 2 the verification's last read of the lock: unknown. Nothing is taken from that
    // verification; the same lock reads alive on the next turn and the whole verification is made again.
    const { calls, restore } = await withReader(api, (call, real) => (call === 2 ? { ...real, status: 'unknown' } : real));
    fetched.length = 0;
    globalThis.fetch = (url, ...rest) => { fetched.push(String(url)); return realFetch(url, ...rest); };
    try {
      assert.equal((await api.inspectStudyService(storeDir)).instanceId, handle.instanceId);
    } finally { restore(); globalThis.fetch = realFetch; }
    assert.deepEqual(calls.slice(0, 4), ['real', 'unknown', 'real', 'real']);
    assert.equal(fetched.length, 4, 'two verifications of two requests each');
  });

  await t.test('the lock reading unknown at the end of a verification and then a verdict ends the wait there, whatever it reads next', async () => {
    const verdicts = {
      dead: (real) => ({ ...real, status: 'dead' }),
      absent: () => null,
      'another pid': (real) => ({ ...real, pid: real.pid + 1 }),
    };
    for (const [name, verdict] of Object.entries(verdicts)) {
      // Call 2 is the verification's last read (unknown), call 3 the read after it (a verdict); the owner reads alive again after.
      const { calls, restore } = await withReader(api, (call, real) => (call === 2 ? { ...real, status: 'unknown' } : call === 3 ? verdict(real) : real));
      fetched.length = 0;
      globalThis.fetch = (url, ...rest) => { fetched.push(String(url)); return realFetch(url, ...rest); };
      let error;
      try { error = await failureOf(api.inspectStudyService(storeDir)); } finally { restore(); globalThis.fetch = realFetch; }
      assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', name);
      assert.equal(calls.length, 3, `${name}: no read after the verdict`);
      assert.equal(fetched.length, 2, `${name}: one verification, nothing adopted afterwards`);
    }
  });

  await t.test('unknown at the end of a verification, then an absent lock, stays refused when a descriptor read has to be made again', async () => {
    // The order the wait must not lose the verdict in: call 2 (the verification's last read) unknown, call 3 absent, and a
    // descriptor read that is refused once as a read to make again (a reclaim pending) right after it. Whatever else is read
    // meanwhile, the owner reads alive again afterwards: it must not be adopted on the strength of that.
    const file = path.join(fs.realpathSync(storeDir), '.training', 'study-service.json');
    const realOpen = fs.openSync;
    let armed = false, refused = 0;
    fs.openSync = function openSync(target, ...rest) {
      if (armed && refused === 0 && String(target) === file) {
        refused += 1;
        throw Object.assign(new Error('STUDY_DESCRIPTOR_CORRUPT'), { code: 'STUDY_DESCRIPTOR_CORRUPT', reclaimPending: true });
      }
      return realOpen.call(this, target, ...rest);
    };
    const { calls, restore } = await withReader(api, (call, real) => {
      if (call === 3) { armed = true; return null; }
      return call === 2 ? { ...real, status: 'unknown' } : real;
    });
    fetched.length = 0;
    globalThis.fetch = (url, ...rest) => { fetched.push(String(url)); return realFetch(url, ...rest); };
    let error;
    try { error = await failureOf(api.inspectStudyService(storeDir)); } finally { restore(); fs.openSync = realOpen; globalThis.fetch = realFetch; }
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.match(error.message, /owner absent/);
    assert.deepEqual(calls, ['real', 'unknown', 'absent'], 'nothing read after the absent lock');
    assert.equal(fetched.length, 2, 'one verification only');
  });

  await t.test('a changed valid descriptor stays refused when the lock reads unknown at the end of the verification', async () => {
    const file = path.join(storeDir, '.training', 'study-service.json');
    const original = fs.readFileSync(file, 'utf8');
    const changed = JSON.stringify({ ...JSON.parse(original), drillToken: 'e'.repeat(64) });
    // The descriptor on disk becomes another valid one after the verification's health answers, and the lock reads unknown
    // at its last read (call 2). The original descriptor is back by the next read; it must not make the refused
    // verification acceptable.
    const { calls, restore } = await withReader(api, (call, real) => {
      if (call === 3) fs.writeFileSync(file, original);
      return call === 2 ? { ...real, status: 'unknown' } : real;
    });
    let answers = 0;
    globalThis.fetch = async (url, ...rest) => {
      const response = await realFetch(url, ...rest);
      if (++answers === 2) fs.writeFileSync(file, changed);
      return response;
    };
    let error;
    try { error = await failureOf(api.inspectStudyService(storeDir)); } finally { restore(); globalThis.fetch = realFetch; fs.writeFileSync(file, original); }
    assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
    assert.ok(!/owner unknown/.test(error.message), 'the descriptor is what was refused');
    assert.equal(calls.length, 3);
    assert.equal((await api.inspectStudyService(storeDir)).instanceId, handle.instanceId, 'the service was left running');
  });

  await t.test('a verdict is not read again: dead, another pid, another recorded start time, absent', async () => {
    const verdicts = {
      dead: (real) => ({ ...real, status: 'dead' }),
      'another pid': (real) => ({ ...real, status: 'unknown', pid: real.pid + 1 }),
      'another start time': (real) => ({ ...real, status: 'unknown', startTime: `${real.startTime}x` }),
      'another lock': (real) => ({ ...real, status: 'unknown', stat: { ...real.stat, ino: real.stat.ino + 1n } }),
      absent: () => null,
    };
    for (const [name, verdict] of Object.entries(verdicts)) {
      const { calls, restore } = await withReader(api, (call, real) => verdict(real));
      let error;
      try { error = await failureOf(api.inspectStudyService(storeDir)); } finally { restore(); }
      assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT', name);
      assert.equal(calls.length, 1, `${name}: one read, no second`);
    }
  });
});

// A store whose study service was stopped, left with a dead owner's study lock and no descriptor.
async function deadOwnedLock(dir) {
  const href = new URL('../engine/state.js', import.meta.url).href;
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `import { acquireOwnedLock } from ${JSON.stringify(href)}; acquireOwnedLock(process.argv[1], process.argv[2]);`,
    dir, 'study.lock.d'], { stdio: ['ignore', 'ignore', 'pipe'] });
  let err = '';
  child.stderr.on('data', (chunk) => { err += chunk; });
  assert.equal(await new Promise((resolve) => child.on('close', resolve)), 0, err);
}
async function storeWithDeadLock(t) {
  const first = await launch(t);
  await first.api.stopStudyService(first.storeDir, { expectedInstanceId: first.handle.instanceId });
  await deadOwnedLock(path.join(first.storeDir, '.training'));
  return first;
}

// Replaces the lock directory with an identical one (another inode) right after its pid file is read and closed — between
// the two directory reads of one `readLock` — once armed, and at most once. Only the dead owner's own record is replaced.
function replaceLockAfterPidRead(storeDir, { skip = 0, only } = {}) {
  const lock = lockPath(fs.realpathSync(storeDir)); // the service opens the canonical path
  const pid = path.join(lock, 'pid');
  const realOpen = fs.openSync, realClose = fs.closeSync;
  const tracked = new Set();
  const state = { armed: false, swapped: false, skipped: 0, skippedLive: false };
  fs.openSync = function openSync(file, ...rest) {
    const fd = realOpen.call(this, file, ...rest);
    if (state.armed && !state.swapped && String(file) === pid) tracked.add(fd);
    return fd;
  };
  fs.closeSync = function closeSync(fd) {
    const result = realClose.call(this, fd);
    if (tracked.delete(fd) && state.armed && !state.swapped && state.skipped++ >= skip) {
      state.swapped = true; // first: the calls below go through these wrappers too
      const text = fs.readFileSync(pid, 'utf8');
      // Only the record the test left: a lock a started child already made is never swapped from under it.
      if (only !== undefined && text !== only) { state.skippedLive = true; return result; }
      const aside = `${lock}.replaced-by-test`;
      fs.renameSync(lock, aside);
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, 'pid'), text, { mode: 0o600 });
      fs.rmSync(aside, { recursive: true, force: true });
    }
    return result;
  };
  state.restore = () => { fs.openSync = realOpen; fs.closeSync = realClose; };
  return state;
}

const SKIP_WIN = WIN32 && 'the replacement lock is made with POSIX modes';

test('#437: a lock replaced between the two reads is read again by the ensure that started the child', { timeout: 3 * BUDGET, skip: SKIP_WIN }, async (t) => {
  const { storeDir, api } = await storeWithDeadLock(t);
  const swap = replaceLockAfterPidRead(storeDir, { only: fs.readFileSync(path.join(lockPath(storeDir), 'pid'), 'utf8') });
  // #579: the swap is made in the first read of the ensure's own poll. The child is stopped as it is spawned and let go once
  // that read is made, so however fast it is, it has not taken the lock over before the read the swap is made in.
  let stopped = null;
  const letGo = () => { if (stopped) { process.kill(stopped, 'SIGCONT'); stopped = null; } };
  t.after(() => letGo());
  const restoreReader = api.injectSpawnedLockReader((ctx, read) => {
    if (swap.swapped) return read(ctx);
    swap.armed = true;
    try { return read(ctx); } finally { swap.armed = false; letGo(); }
  });
  let handle;
  try {
    handle = await api.ensureStudyService(storeDir, {
      // Stopped first: registering it looks its identity up, which takes as long as the machine makes it.
      onChild(child) { process.kill(child.pid, 'SIGSTOP'); stopped = child.pid; registerOwnedProcess(child, 'study service'); child.ref(); },
    });
  } finally { letGo(); restoreReader(); swap.restore(); }
  t.after(() => api.stopStudyService(storeDir, { expectedInstanceId: handle.instanceId }).catch(() => {}));
  assert.equal(swap.skippedLive, false, 'the child had not yet made its own lock');
  assert.equal(swap.swapped, true, 'the lock was replaced inside the ensure\'s own read');
  assert.equal((await api.inspectStudyService(storeDir)).instanceId, handle.instanceId);
});

test('#437: a lock replaced between the two reads still fails at once where no child was started', { timeout: 3 * BUDGET, skip: SKIP_WIN }, async (t) => {
  const { storeDir, api } = await storeWithDeadLock(t);
  const swap = replaceLockAfterPidRead(storeDir, { only: fs.readFileSync(path.join(lockPath(storeDir), 'pid'), 'utf8') });
  swap.armed = true;
  let error;
  try { error = await failureOf(api.inspectStudyService(storeDir)); } finally { swap.restore(); }
  assert.equal(swap.swapped, true);
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
  assert.match(error.message, /lock:replaced/);
});

test('#437: a lock replaced between the two reads fails at once where the ensure started no child, whatever it read before', { timeout: 3 * BUDGET, skip: SKIP_WIN }, async (t) => {
  // An owner that is neither alive nor dead (a pid file that is no record): the ensure starts nothing and polls the lock.
  // Its first read is the one before the poll; the swap is made in the next, the poll's own.
  const { storeDir, api } = await launch(t);
  await api.stopStudyService(storeDir, { expectedInstanceId: (await api.inspectStudyService(storeDir)).instanceId });
  const lock = lockPath(storeDir);
  fs.rmSync(lock, { recursive: true, force: true });
  fs.mkdirSync(lock, { mode: 0o700 });
  fs.writeFileSync(path.join(lock, 'pid'), 'not a lock record\n', { mode: 0o600 });
  const swap = replaceLockAfterPidRead(storeDir, { skip: 1 });
  swap.armed = true;
  const started = Date.now();
  let error;
  try { error = await failureOf(api.ensureStudyService(storeDir, { onChild() { assert.fail('a child was started'); } })); } finally { swap.restore(); }
  assert.equal(swap.swapped, true);
  assert.equal(error?.code, 'STUDY_DESCRIPTOR_CORRUPT');
  assert.match(error.message, /lock:replaced/);
  assert.ok(Date.now() - started < 5000, 'failed at once, not at the deadline');
});
