// #383: the lobby journey's engine-fault step (test/browser/lobby-session-journey.mjs) on the real
// app service, game loop, relay and engine, without a browser. The host's fold meets a loop that
// fails on damaged engine state; after the bytes are restored and the game resumed, these tests
// pin what the relay and the resumed loop do with that fold. The table's side of the same paths is
// in test/table-ux.test.js (the action controller) and test/lobby-engine-fault.test.js (the
// journey's resume poll).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { startAppService } from '../tools/app-service.js';
import { inspectStudyService, stopStudyService } from '../tools/study-service.js';
import { readHand } from '../engine/state.js';
import { damageEngineState } from './browser/lobby-engine-fault.mjs';

const WINDOWS = process.platform === 'win32';
// A command (start, resume) may launch the study service and a relay, each on its own budget
// (tools/study-service.js), and a loop failure may first recover the relay and then read the
// engine: COMMAND_MS. Every other wait is for the loop to run engine steps (each with its own
// 60 s allowance) and publish them: WAIT_MS. These bound a stall; the tests take seconds.
const COMMAND_MS = WINDOWS ? 300000 : 180000;
const WAIT_MS = WINDOWS ? 300000 : 120000;
const TIMEOUT = 3 * COMMAND_MS + 6 * WAIT_MS;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what, read, budgetMs = WAIT_MS) {
  let last;
  for (const deadline = Date.now() + budgetMs; Date.now() < deadline; await sleep(50)) {
    last = await read();
    if (last?.done) return last.value;
  }
  assert.fail(`timed out waiting for ${what}; last ${JSON.stringify(last?.value ?? last)}`);
}
const gone = (pid) => { try { process.kill(pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; } };

// The loop runs in this process and parks on its relay in a long poll (/api/wait-action, global
// fetch). A failure of that poll is held until the relay this test killed no longer answers
// kill(pid, 0), so the loop's recovery meets a relay that is gone and not one still exiting (on
// Windows an exiting process answers for a moment after its start time can no longer be read,
// #319 F3·F5, and the loop's identity checks would then fail on that instead of the damage).
function relayWaits(t) {
  const original = globalThis.fetch;
  const waits = { inFlight: 0, killed: null, relayGone: null };
  globalThis.fetch = function (url, init) {
    if (!String(url).includes('/api/wait-action?')) return original.call(this, url, init);
    waits.inFlight += 1;
    return original.call(this, url, init).finally(() => { waits.inFlight -= 1; }).catch(async (error) => {
      if (waits.killed !== null) {
        for (const deadline = Date.now() + WAIT_MS; !gone(waits.killed) && Date.now() < deadline;) await sleep(20);
        waits.relayGone = gone(waits.killed);
      }
      throw error;
    });
  };
  t.after(() => { globalThis.fetch = original; });
  return waits;
}
const loopEvents = (sessionDir) => fs.readFileSync(path.join(sessionDir, 'loop.log'), 'utf8')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line).event);

// A heads-up cash game in which the host's decision is open, with the engine damaged under the
// engine's mutex while the loop waits on the host (as the journey does).
async function damagedHostTurn(t) {
  const root = createOwnedTempDir('host-fold-fault');
  const waits = relayWaits(t);
  const app = await startAppService(root, { resolver: async () => ({ player: null, upper: null, notices: [] }) });
  t.after(async () => {
    try { await app.close(); } finally {
      // App shutdown leaves the store's study service running; stop it before the store goes.
      const study = await inspectStudyService(root);
      if (study.status === 'running') await stopStudyService(root, { expectedInstanceId: study.instanceId });
    }
  });
  const headers = { authorization: `Bearer ${app.token}`, 'content-type': 'application/json' };
  const local = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(15000) });
  const command = async (kind, setup) => {
    const s = app.manager.snapshot();
    const payload = { kind, requestId: randomUUID(), expectedInstanceId: s.instanceId, expectedAppRevision: s.appRevision,
      expectedGameId: s.gameId, expectedSelectionVersion: s.selectionVersion, ...(setup ? { setup } : {}) };
    const response = await local(`${app.origin}/api/commands`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
    const receipt = await waitFor(`the ${kind} command`, async () => {
      const read = await (await local(`${app.origin}/api/commands/${payload.requestId}`, { headers })).json();
      return { done: read.status !== 'accepted', value: read };
    }, COMMAND_MS);
    assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt));
  };
  await command('start', { aiCount: 1, pace: 'instant', resultHoldSec: 0 });
  const game = app.manager.snapshot();
  const sessionDir = app.manager.current.sessionDir;
  const api = async (endpoint, init = {}) => {
    const response = await local(`${app.origin}/api/game/${game.gameId}/${endpoint}`,
      { ...init, headers: { ...headers, 'x-game-epoch': game.gameEpoch } });
    return { status: response.status, body: await response.json() };
  };
  const hostDecision = async () => (await waitFor('the host\'s open decision', async () => {
    const snapshot = await api('snapshot');
    const decisionId = snapshot.body?.view?.legal?.decisionId ?? null;
    const state = app.manager.snapshot().state;
    return { done: snapshot.status === 200 && decisionId !== null && state === 'playing', value: { decisionId, status: snapshot.status, state } };
  })).decisionId;
  const fold = (decisionId, requestId) => api('action', { method: 'POST', body: JSON.stringify({ decisionId, requestId, action: 'fold' }) });
  const manager = (state, budgetMs = WAIT_MS) => waitFor(`the manager in ${state}`, async () => {
    const s = app.manager.snapshot();
    return { done: s.state === state && !s.pendingRequestId, value: { state: s.state, error: s.error, errorDetail: s.errorDetail } };
  }, budgetMs);
  const receipt = () => JSON.parse(fs.readFileSync(path.join(sessionDir, 'ui-action-receipt.json'), 'utf8'));
  // The fold the engine recorded for a decision, from the archive of its hand (a heads-up fold
  // ends the hand). A receipt can also be consumed by a decision that advanced without the fold.
  const archivedAction = (decisionId) => waitFor(`the archived action of ${decisionId}`, async () => {
    const handNo = Number(/^d-(\d+)-/.exec(decisionId)?.[1]);
    let hand = null;
    try { hand = readHand(sessionDir, handNo); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const action = hand?.actions?.find((row) => row.decisionId === decisionId) ?? null;
    return { done: action !== null, value: action ?? { handNo, archived: hand !== null } };
  });
  const decisionId = await hostDecision();
  const status = await api('action-status');
  assert.deepEqual({ decisionId: status.body.decisionId, requestId: status.body.requestId }, { decisionId, requestId: null });
  let damaged = null;
  damageEngineState(sessionDir, { beforeWrite: (bytes) => {
    assert.equal(app.manager.snapshot().state, 'playing');
    damaged = bytes;
  } });
  // The loop fails on the damage, and the manager reports the engine's error (as the journey asserts).
  const failed = async () => {
    const s = await manager('error', COMMAND_MS);
    assert.deepEqual({ error: s.error, run: s.errorDetail?.run }, { error: 'ERROR', run: 'ERROR' }, JSON.stringify(s));
  };
  const restoreAndResume = async () => {
    fs.writeFileSync(path.join(sessionDir, 'state.json'), damaged);
    await command('resume');
    await manager('playing');
  };
  return { app, sessionDir, decisionId, api, fold, hostDecision, failed, restoreAndResume, receipt, archivedAction, waits };
}

test('#383 path 1: a fold refused while the loop fails is received after resume, on the same open decision', { timeout: TIMEOUT }, async (t) => {
  const game = await damagedHostTurn(t);
  // A relay fault while the host waits: the loop's recovery read finds the damage before any fold.
  // Kill the relay while the loop is parked on it, so the loop learns of the fault from that poll.
  await waitFor('the loop parked on its relay', async () => ({ done: game.waits.inFlight > 0, value: game.waits.inFlight }));
  const lock = JSON.parse(fs.readFileSync(path.join(game.sessionDir, 'lock.json'), 'utf8'));
  assert.ok(Number.isSafeInteger(lock.serverPid) && lock.serverPid > 0 && lock.serverPid !== process.pid);
  game.waits.killed = lock.serverPid;
  process.kill(lock.serverPid, 'SIGKILL');
  await game.failed();
  assert.equal(game.waits.relayGone, true, 'the loop learnt of the fault after the relay had gone');
  const events = loopEvents(game.sessionDir);
  const waitError = events.indexOf('user-wait-error'), recovered = events.indexOf('server-recovered');
  assert.ok(waitError >= 0 && recovered > waitError, `the loop recovered the relay before it read the damage: ${JSON.stringify(events.slice(-12))}`);
  // The fold arrives while the loop is down: refused without cancellation proof, so the table
  // keeps the request and offers its retry.
  const requestId = randomUUID();
  const refused = await game.fold(game.decisionId, requestId);
  assert.deepEqual(refused, { status: 409, body: { code: 'GAME_PAUSED' } });
  await game.restoreAndResume();
  // The same decision is open again, and the relay never received the fold.
  assert.equal(await game.hostDecision(), game.decisionId);
  const status = await game.api('action-status');
  assert.equal(status.status, 200);
  assert.deepEqual({ decisionId: status.body.decisionId, requestId: status.body.requestId, phase: status.body.phase ?? null },
    { decisionId: game.decisionId, requestId: null, phase: 'unreceived' });
  // The retry, with the original request, is accepted and the resumed loop applies it.
  assert.deepEqual(await game.fold(game.decisionId, requestId), { status: 200, body: { ok: true } });
  const applied = await waitFor('the retried fold to be applied', async () => {
    const row = game.receipt();
    return { done: row.requestId === requestId && row.phase === 'consumed', value: row };
  });
  assert.equal(applied.decisionId, game.decisionId);
  assert.equal((await game.archivedAction(game.decisionId)).action, 'fold');
});

test('#383 path 3: a fold accepted before the loop failed is applied after resume, and its retry is STALE_DECISION', { timeout: TIMEOUT }, async (t) => {
  const game = await damagedHostTurn(t);
  // The relay accepts the fold; the loop's step reads the damage and fails. The table lost this
  // response: it holds the request with only a retry on offer.
  const requestId = randomUUID();
  assert.deepEqual(await game.fold(game.decisionId, requestId), { status: 200, body: { ok: true } });
  await game.failed();
  assert.deepEqual({ requestId: game.receipt().requestId, decisionId: game.receipt().decisionId }, { requestId, decisionId: game.decisionId });
  await game.restoreAndResume();
  // The resumed loop applies the fold the relay had accepted: the decision closes on its own.
  const applied = await waitFor('the accepted fold to be applied', async () => {
    const row = game.receipt();
    return { done: row.requestId === requestId && row.phase === 'consumed', value: row };
  });
  assert.equal(applied.decisionId, game.decisionId);
  assert.equal((await game.archivedAction(game.decisionId)).action, 'fold', 'the engine applied the host\'s fold');
  const snapshot = await game.api('snapshot');
  assert.equal(snapshot.status, 200);
  assert.notEqual(snapshot.body?.view?.legal?.decisionId ?? null, game.decisionId, 'the decision has closed');
  // The table's retry of that request now meets a closed decision.
  assert.deepEqual(await game.fold(game.decisionId, requestId), { status: 409, body: { ok: false, code: 'STALE_DECISION' } });
  assert.equal(game.receipt().phase, 'consumed');
});
