// The precomputed library inside a real study service child (#577 PR-B): a batch solved by its solver child and written to the folder, the
// service stopped in the middle of one, and what keeps a service that nobody asks anything from ending.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { labChart } from '../tools/drill-cli.js';
import { createLibraryStore } from '../tools/library-store.js';
import { bundleItems, bundleOf } from '../training/solver/library/grid.js';
import { SOLVE, UNITS } from '../training/solver/library/item.js';
import { madeUpItem } from './helpers/library-item.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { studyBudget } from './helpers/platform.js';
import { descriptorPath, launch, launchWithDiagnostics, lockPath, request, until, wait } from './helpers/study-service-fixtures.mjs';

const ITEMS = bundleItems(bundleOf('base'), labChart);
const missing = ['co-btn-3bp-20-light', 'co-btn-3bp-60-light'].map((id) => ITEMS.find(({ config }) => config === id)); // a short one, and one that takes a while
const SOLVE_MS = 240_000;
const absent = (file) => !fs.existsSync(file);
const gone = (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };
/**
 * Stops a service for `ms`, as a machine that sleeps does, between two looks at its own lock. Each look runs `ps` under a bound of three
 * seconds (engine/state.js): a service stopped in the middle of one for longer than that finds the bound over as it wakes, cannot tell its
 * own lock and ends, with a batch or without. That is not what is looked at here. Once it is stopped, whether it has a child does not change.
 */
async function sleepBetweenLooks(pid, ms) {
  const looking = () => execFileSync('ps', ['-A', '-o', 'ppid='], { encoding: 'utf8' }).split('\n').some((parent) => Number(parent) === pid);
  for (let tries = 1; ; tries += 1) {
    process.kill(pid, 'SIGSTOP');
    try { if (!looking()) { await wait(ms); return; } } finally { process.kill(pid, 'SIGCONT'); }
    assert.ok(tries < 50, 'the service is always in the middle of a look');
    await wait(25);
  }
}
const asked = ({ handle, token }) => async (route, body) => {
  const { status, body: said } = await request(Number(new URL(handle.studyUrl).port), token, `/api/${route}`, { body, headers: body ? { 'content-type': 'application/json' } : {} });
  assert.equal(status, 200, JSON.stringify(said));
  return said;
};

test('a batch is solved by the service’s own solver child, item after item; a service stopped in the middle of one leaves nothing half made', { timeout: studyBudget({ coldStarts: 2, warmCalls: 40, extraMs: SOLVE_MS + 60_000 }) }, async (t) => {
  const libraryDir = path.join(createOwnedTempDir('library-study'), 'library');
  const files = createLibraryStore({ dir: libraryDir });
  for (const item of ITEMS) if (!missing.includes(item)) assert.ok(files.write(item.hash, madeUpItem(item)));
  const service = await launch(t, { testOptions: { libraryDir } });
  const call = asked(service);
  assert.equal((await call('health')).capabilities.labLibrary, 1);
  const { run } = await call('lab/library-start', { bundle: 'base' });
  assert.deepEqual([run.bundle, run.state, run.total], ['base', 'running', 735]);
  await until(async () => { const { run: now } = await call('lab/library'); assert.deepEqual([now.state, now.failed, now.skipped], ['running', 0, []]); return now.done === ITEMS.indexOf(missing[1]); }, SOLVE_MS); // (those before the one it is at)
  const { end } = files.read(missing[0].hash);
  assert.ok(end.gapShare <= SOLVE.goal * UNITS.share && end.iterations > 0, JSON.stringify(end));
  // (The solve it is at now takes far longer than the stop.)
  assert.deepEqual(await service.api.stopStudyService(service.storeDir, { expectedInstanceId: service.handle.instanceId }), { stopped: true, alreadyStopped: false });
  assert.deepEqual([absent(descriptorPath(service.storeDir)), absent(lockPath(service.storeDir))], [true, true]);
  await until(() => gone(service.handle.pid), 20_000);
  assert.equal(files.read(missing[1].hash), null);
  assert.deepEqual(fs.readdirSync(libraryDir, { recursive: true }).filter((name) => /\.tmp$/.test(name)), []);
  // The next one of the store knows nothing of it: a batch goes on when the user says so.
  const next = asked(await launch(t, { testOptions: { libraryDir } }, service.storeDir));
  assert.equal((await next('lab/library')).run, null);
});

test('a service whose library would be in its store has none: it says so of no library, starts nothing and makes no folder', { timeout: studyBudget({ coldStarts: 1, warmCalls: 5 }) }, async (t) => {
  const storeDir = createOwnedTempDir('library-study-store');
  const libraryDir = path.join(storeDir, 'cache', 'library');
  const service = await launch(t, { testOptions: { libraryDir } }, storeDir);
  const { capabilities } = await asked(service)('health');
  assert.deepEqual([capabilities.solverLab, 'labLibrary' in capabilities], [1, false]);
  const { status } = await request(Number(new URL(service.handle.studyUrl).port), service.token, '/api/lab/library-start', { body: { bundle: 'base' }, headers: { 'content-type': 'application/json' } });
  assert.deepEqual([status, absent(path.dirname(libraryDir))], [404, true]);
});

test('a service nobody asks anything stays while its batch waits for a game, and ends by itself once there is no batch; looking makes no folder', { timeout: studyBudget({ coldStarts: 1, warmCalls: 20, extraMs: 60_000 }) }, async (t) => {
  const libraryDir = path.join(createOwnedTempDir('library-study-idle'), 'library');
  const idleTimeoutMs = 3000;
  // (The bound on a solve nobody watches is not the batch's: with one of a moment it stays all the same.)
  const service = await launchWithDiagnostics(t, { testOptions: { libraryDir, idleTimeoutMs, checkpointMs: 100, unwatchedWorkMs: 100 } });
  const call = asked(service);
  const lock = path.join(service.storeDir, 'loop.lock.d');
  fs.mkdirSync(lock);
  assert.ok((await call('lab/library')).bundles.every(({ have }) => have === 0));
  await call('lab/library-start', { bundle: 'base' });
  await until(async () => (await call('lab/library')).run.waiting === 'game');
  await wait(3 * idleTimeoutMs);
  const ended = (when) => `${when}: ${service.appended('log').slice(-1000)}`; // (with what it said as it ended)
  assert.equal(gone(service.handle.pid), false, ended('it is needed for the batch'));
  // A machine that slept for longer than that, as over a night: the time counts as time in which nobody asked, and the batch goes on.
  if (process.platform !== 'win32') {
    await sleepBetweenLooks(service.handle.pid, idleTimeoutMs + 1000);
    await wait(2000);
    assert.equal(gone(service.handle.pid), false, ended('it is needed still'));
    assert.equal((await call('lab/library')).run.waiting, 'game');
  }
  assert.equal((await call('lab/library-stop', {})).run.code, 'USER');
  await until(() => gone(service.handle.pid) && absent(descriptorPath(service.storeDir)), 30_000 + idleTimeoutMs);
  assert.equal(absent(libraryDir), true);
});
