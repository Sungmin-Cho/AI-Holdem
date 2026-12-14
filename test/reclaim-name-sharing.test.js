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
async function enter(root, { timeoutMs = 300 } = {}) {
  let sleeps = 0;
  let inside = null;
  const outcome = await withNamedLock(root, 'held.lock.d', () => {
    const dir = path.join(root, 'held.lock.d');
    inside = { names: fs.readdirSync(dir), pid: fs.readFileSync(path.join(dir, 'pid'), 'utf8') };
    return 'entered';
  }, { timeoutMs, hooks: { sleep: () => { sleeps += 1; } } }).then((value) => value, (error) => error);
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
