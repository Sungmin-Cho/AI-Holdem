// A study service nobody asks anything of, with a solve of its lab under way (#613): the real service and the real solver child. The
// rule itself, and what the lab says is under way, are in test/study-idle.test.js.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { descriptorPath, launch, lockPath, until, wait } from './helpers/study-service-fixtures.mjs';
import { skipOnWin32 } from './helpers/platform.js';

const IDLE_MS = 2500;
const SHORT = 'an idle window of seconds is below the per-checkpoint proof cost on win32';
// A flop on one thread: far from its goal for longer than either test looks (some 25 s on a fast machine).
const FLOP = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', board: ['Ks', '9d', '4c'], tree: 'minimal', depth: 10 };
const gone = (storeDir) => !fs.existsSync(descriptorPath(storeDir)) && !fs.existsSync(lockPath(storeDir));
/** The solver children of the process `pid` that are there now (it starts others for a moment: what asks the system of its processors). */
const solversOf = (pid) => execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,args='], { encoding: 'utf8' }).split('\n').map((line) => line.trim().split(/\s+/))
  .filter(([, parent, ...args]) => Number(parent) === pid && args.some((arg) => arg.endsWith('lab-solver-child.js'))).map(([child]) => Number(child));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; } };

/** A service with a flop solve that runs in its lab, and a moment before it was last asked anything. */
async function solving(t, testOptions) {
  const it = await launch(t, { testOptions: { idleTimeoutMs: IDLE_MS, checkpointMs: 50, ...testOptions } });
  // (A stop is answered once the iteration under way is over: seconds on a slow machine, which the fixtures' own request does not wait.)
  const ask = async (route, body) => {
    const response = await fetch(`http://127.0.0.1:${it.handle.port}${route}`, { method: 'POST', headers: { 'x-drill-token': it.token }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
    const answer = await response.json();
    assert.equal(response.status, 200, JSON.stringify(answer));
    return answer;
  };
  const { spotId } = await ask('/api/lab/spot', FLOP);
  const askedAt = Date.now();
  const { solve } = await ask('/api/lab/solve', { spotId, iterations: 1000, threads: 1 });
  // (The start is answered before its solver's process is there.)
  let solvers = [];
  await until(() => { solvers = solversOf(it.handle.pid); return solvers.length > 0; });
  assert.equal(solvers.length, 1, 'its solver runs in a child');
  return { ...it, ask, solveId: solve.solveId, askedAt, solver: solvers[0] };
}

test('a service with a solve under way outlives its idle time without a request; once the solve is stopped it ends in its idle time', async (t) => {
  if (skipOnWin32(t, SHORT)) return;
  const it = await solving(t);
  await wait(3 * IDLE_MS);
  assert.equal(gone(it.storeDir), false, 'nobody asked for three times its idle time, and it is there');
  assert.equal(alive(it.solver), true);
  await it.ask('/api/lab/stop', { solveId: it.solveId });
  const stoppedAt = Date.now();
  await until(() => gone(it.storeDir), 15_000);
  assert.ok(Date.now() - stoppedAt >= IDLE_MS / 2, 'not as the solve stops');
  await until(() => !alive(it.solver), 5000);
});

test('a solve that goes on past the bound keeps the service no longer: it ends in its idle time after that, and its solver with it', async (t) => {
  if (skipOnWin32(t, SHORT)) return;
  const it = await solving(t, { unwatchedWorkMs: IDLE_MS });
  await until(() => gone(it.storeDir), 15_000);
  const took = Date.now() - it.askedAt;
  assert.ok(took >= 2 * IDLE_MS - 200, `the bound, then the idle time: ${took} ms`);   // (a checkpoint, every 50 ms, sees either)
  assert.ok(took < 4 * IDLE_MS, `and not the solve's own end: ${took} ms`);
  await until(() => !alive(it.solver), 5000);
});
