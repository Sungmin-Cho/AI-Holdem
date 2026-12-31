// A study service nobody asks anything of, with a solve of its lab under way (#613): the real service and the real solver child. The
// rule itself, and what the lab says is under way, are in test/study-idle.test.js.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { descriptorPath, launch, lockPath, request, until, wait } from './helpers/study-service-fixtures.mjs';
import { skipOnWin32 } from './helpers/platform.js';

const IDLE_MS = 1500;
const SHORT = 'an idle window of seconds is below the per-checkpoint proof cost on win32';
// A flop on one thread: far from its goal for longer than either test looks (over 12 s on a fast machine).
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 10 };
const gone = (storeDir) => !fs.existsSync(descriptorPath(storeDir)) && !fs.existsSync(lockPath(storeDir));
/** The processes `pid` started that are there now. */
const childrenOf = (pid) => execFileSync('ps', ['-axo', 'pid=,ppid='], { encoding: 'utf8' }).trim().split('\n').map((line) => line.trim().split(/\s+/).map(Number))
  .filter(([, parent]) => parent === pid).map(([child]) => child);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };

/** A service with a flop solve that runs in its lab, and when it was last asked anything. */
async function solving(t, testOptions) {
  const it = await launch(t, { testOptions: { idleTimeoutMs: IDLE_MS, checkpointMs: 50, ...testOptions } });
  const ask = async (route, body) => { const { status, body: answer } = await request(it.handle.port, it.token, route, { body }); assert.equal(status, 200, JSON.stringify(answer)); return answer; };
  const { spotId } = await ask('/api/lab/spot', FLOP);
  const { solve } = await ask('/api/lab/solve', { spotId, iterations: 1000, threads: 1 });
  const askedAt = Date.now();
  const solvers = childrenOf(it.handle.pid);
  assert.equal(solvers.length, 1, 'its solver runs in a child');
  return { ...it, ask, solveId: solve.solveId, askedAt, solver: solvers[0] };
}

test('a service with a solve under way outlives its idle time without a request; once the solve is stopped it ends in its idle time', async (t) => {
  if (skipOnWin32(t, SHORT)) return;
  const it = await solving(t);
  await wait(3 * IDLE_MS);
  assert.equal(gone(it.storeDir), false, 'nobody asked for three times its idle time, and it is there');
  assert.equal(alive(it.solver), true);
  const { solve } = await it.ask('/api/lab/stop', { solveId: it.solveId });
  assert.notEqual(solve.state, 'running');
  const stoppedAt = Date.now();
  await until(() => gone(it.storeDir), 15_000);
  assert.ok(Date.now() - stoppedAt >= IDLE_MS - 100, 'not before its idle time');
  await until(() => !alive(it.solver), 5000);
});

test('a solve that goes on past the bound keeps the service no longer: it ends in its idle time after that, and its solver with it', async (t) => {
  if (skipOnWin32(t, SHORT)) return;
  const it = await solving(t, { unwatchedWorkMs: IDLE_MS });
  await wait(IDLE_MS + 300);
  assert.equal(gone(it.storeDir), false, 'within the bound the solve counts');
  await until(() => gone(it.storeDir), 15_000);
  const took = Date.now() - it.askedAt;
  assert.ok(took >= 2 * IDLE_MS - 200, `the bound, then the idle time: ${took} ms`);
  assert.ok(took < 10_000, `and not the solve's own end: ${took} ms`);
  await until(() => !alive(it.solver), 5000);
});
