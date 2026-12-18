// #388 (9): a short mutex directory left holding only a reclaim name (`pid.reclaim.<pid>.<hex>`, no `pid`) — what an
// unlink of a reclaim pin refused by another program leaves behind (#347). The waiter backs off while the reclaimer is
// alive; once it is gone, the waiter clears the name and takes the lock; while another program holds that name without
// sharing (Windows), the waiter's clearing fails at once with that error, and succeeds once the program lets go.
// This pins main's behaviour: no product change.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { withNamedLock } from '../engine/state.js';
import { holdWithoutSharing } from './helpers/sharing-holder.mjs';

const WIN32 = process.platform === 'win32';
const failureCode = (fn) => { try { fn(); return null; } catch (error) { return error.code; } };

// A dead reclaimer: a pid no system gives out (past every pid limit; the value test/state.test.js uses), so it cannot
// be given to a new process while the test runs.
const DEAD = 2147480000;

// A lock directory `held.lock.d` holding only the reclaim name of `reclaimer`.
function onlyReclaimName(reclaimer) {
  const root = createOwnedTempDir('holdem-reclaim-name');
  const dir = path.join(root, 'held.lock.d');
  fs.mkdirSync(dir);
  const name = `pid.reclaim.${reclaimer}.abcd1234`;
  fs.writeFileSync(path.join(dir, name), String(reclaimer));
  return { root, dir, name };
}

// The waiter: its rounds counted through the sleep between them; inside the lock it reports what the directory holds.
// #410: the wait runs on a clock this file advances, not on the real one. The sleep between rounds is replaced by a
// step of the wait's monotonic clock (hooks.monotonic) that is a WAIT_ROUNDS-th of the whole wait, so the wait ends
// after WAIT_ROUNDS rounds without the lock — as many on a loaded Windows runner as on an idle one. The wall-clock
// deadline of the same wait is REAL_DEADLINE_MS real milliseconds, far past anything these tests spend.
const WAIT_ROUNDS = 3;
const REAL_DEADLINE_MS = 60_000;
async function enter(root, { judgeRead } = {}) {
  let sleeps = 0;
  let inside = null;
  let virtualNow = 0;
  const outcome = await withNamedLock(root, 'held.lock.d', () => {
    const dir = path.join(root, 'held.lock.d');
    inside = { names: fs.readdirSync(dir), pid: fs.readFileSync(path.join(dir, 'pid'), 'utf8') };
    return 'entered';
  }, {
    timeoutMs: REAL_DEADLINE_MS,
    hooks: {
      ...(judgeRead ? { platform: 'win32', judgeRead } : {}),
      monotonic: () => virtualNow,
      sleep: () => { sleeps += 1; virtualNow += REAL_DEADLINE_MS / WAIT_ROUNDS; },
    },
  }).then((value) => value, (error) => error);
  return { outcome, sleeps, inside };
}

test('#388 (9): a reclaim name of a live reclaimer keeps the waiter out', async () => {
  const { root, dir, name } = onlyReclaimName(process.pid);
  const { outcome } = await enter(root);
  assert.equal(outcome?.code, 'LOCKED');
  assert.deepEqual(fs.readdirSync(dir), [name], 'the name stays');
});

test('#388 (9): a reclaim name of a dead reclaimer is cleared and the lock taken', async () => {
  assert.equal(failureCode(() => process.kill(DEAD, 0)), 'ESRCH');
  const { root, dir } = onlyReclaimName(DEAD);
  const { outcome, sleeps, inside } = await enter(root);
  assert.equal(outcome, 'entered');
  assert.deepEqual(inside, { names: ['pid'], pid: String(process.pid) });
  assert.equal(sleeps, 0, 'taken at once');
  assert.equal(fs.existsSync(dir), false, 'released');
});

test('#388 (9): a dead reclaimer\'s name held by another program fails the waiter at once, and clears once let go', {
  skip: !WIN32 && 'a program holding a file without sharing is Windows behaviour',
}, async (t) => {
  const { root, dir, name } = onlyReclaimName(DEAD);
  const gate = path.join(createOwnedTempDir('holdem-reclaim-name-gate'), 'go');
  const holder = holdWithoutSharing(path.join(dir, name), { goFile: gate, holdMs: 0 });
  t.after(() => holder.stop());
  await holder.held;
  const refused = await enter(root);
  // The error the clearing met, thrown at once — not the same error at the end of the wait.
  assert.ok(['EBUSY', 'EPERM'].includes(refused.outcome?.code), `${refused.outcome?.code} ${refused.outcome?.message} ${holder.output()}`);
  assert.equal(refused.sleeps, 0, 'no round waited');
  assert.deepEqual(fs.readdirSync(dir), [name], 'nothing installed; the name stays');
  holder.go();
  assert.equal(await holder.closed, 0, holder.output());
  const { outcome, inside } = await enter(root);
  assert.equal(outcome, 'entered');
  assert.deepEqual(inside, { names: ['pid'], pid: String(process.pid) });
});

// #410: the wait above no longer depends on how long a round takes. A Windows judging read that meets a name
// pending deletion (EPERM) leaves the lock unjudged for that round, and a round that stalls for longer than the
// 300 ms real deadline the wait used to have still ends in the lock taken, not in the error it met.
test('#410: a judging read that stalls past the old real-clock deadline does not decide the wait', async () => {
  const { root, dir } = onlyReclaimName(DEAD);
  const STALL_MS = 400;
  let refusals = 0;
  const { outcome, sleeps, inside } = await enter(root, {
    judgeRead: (stage) => {
      if (stage !== 'present' || ++refusals > 1) return;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, STALL_MS);
      throw Object.assign(new Error('refused (EPERM)'), { code: 'EPERM', syscall: 'stat' });
    },
  });
  assert.equal(refusals, 2, 'the first round was refused, the second looked');
  assert.equal(outcome, 'entered');
  assert.equal(sleeps, 1, 'one round waited');
  assert.deepEqual(inside, { names: ['pid'], pid: String(process.pid) });
  assert.equal(fs.existsSync(dir), false, 'released');
});
