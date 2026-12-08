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
import { damageEngineState } from './browser/lobby-engine-fault.mjs';

const TIMEOUT = process.platform === 'win32' ? 300000 : 90000;
const WAIT_MS = process.platform === 'win32' ? 120000 : 30000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(what, read) {
  let last;
  for (const deadline = Date.now() + WAIT_MS; Date.now() < deadline; await sleep(50)) {
    last = await read();
    if (last?.done) return last.value;
  }
  assert.fail(`timed out waiting for ${what}; last ${JSON.stringify(last?.value ?? last)}`);
}

// A heads-up cash game in which the host's decision is open, with the engine damaged under the
// engine's mutex while the loop waits on the host (as the journey does).
async function damagedHostTurn(t) {
  const root = createOwnedTempDir('host-fold-fault');
  const app = await startAppService(root, { resolver: async () => ({ player: null, upper: null, notices: [] }) });
  t.after(() => app.close());
  const headers = { authorization: `Bearer ${app.token}`, 'content-type': 'application/json' };
  const command = async (kind, setup) => {
    const s = app.manager.snapshot();
    const payload = { kind, requestId: randomUUID(), expectedInstanceId: s.instanceId, expectedAppRevision: s.appRevision,
      expectedGameId: s.gameId, expectedSelectionVersion: s.selectionVersion, ...(setup ? { setup } : {}) };
    const response = await fetch(`${app.origin}/api/commands`, { method: 'POST', headers, body: JSON.stringify(payload) });
    assert.equal(response.status, 202, JSON.stringify(await response.clone().json()));
    const receipt = await waitFor(`the ${kind} command`, async () => {
      const read = await (await fetch(`${app.origin}/api/commands/${payload.requestId}`, { headers })).json();
      return { done: read.status !== 'accepted', value: read };
    });
    assert.equal(receipt.status, 'succeeded', JSON.stringify(receipt));
  };
  await command('start', { aiCount: 1, pace: 'instant', resultHoldSec: 0 });
  const game = app.manager.snapshot();
  const sessionDir = app.manager.current.sessionDir;
  const api = async (endpoint, init = {}) => {
    const response = await fetch(`${app.origin}/api/game/${game.gameId}/${endpoint}`,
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
  const manager = (state) => waitFor(`the manager in ${state}`, async () => {
    const s = app.manager.snapshot();
    return { done: s.state === state && !s.pendingRequestId, value: { state: s.state, error: s.error, errorDetail: s.errorDetail } };
  });
  const receipt = () => JSON.parse(fs.readFileSync(path.join(sessionDir, 'ui-action-receipt.json'), 'utf8'));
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
    const s = await manager('error');
    assert.deepEqual({ error: s.error, run: s.errorDetail?.run }, { error: 'ERROR', run: 'ERROR' }, JSON.stringify(s));
  };
  const restoreAndResume = async () => {
    fs.writeFileSync(path.join(sessionDir, 'state.json'), damaged);
    await command('resume');
    await manager('playing');
  };
  return { app, sessionDir, decisionId, api, fold, hostDecision, failed, restoreAndResume, receipt };
}

test('#383 path 1: a fold refused while the loop fails is received after resume, on the same open decision', { timeout: TIMEOUT }, async (t) => {
  const game = await damagedHostTurn(t);
  // A relay fault while the host waits: the loop's recovery read finds the damage before any fold.
  const lock = JSON.parse(fs.readFileSync(path.join(game.sessionDir, 'lock.json'), 'utf8'));
  assert.ok(Number.isSafeInteger(lock.serverPid) && lock.serverPid > 0 && lock.serverPid !== process.pid);
  process.kill(lock.serverPid, 'SIGKILL');
  await game.failed();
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
  const snapshot = await game.api('snapshot');
  assert.notEqual(snapshot.body?.view?.legal?.decisionId ?? null, game.decisionId, 'the decision has closed');
  // The table's retry of that request now meets a closed decision.
  assert.deepEqual(await game.fold(game.decisionId, requestId), { status: 409, body: { ok: false, code: 'STALE_DECISION' } });
  assert.equal(game.receipt().phase, 'consumed');
});
