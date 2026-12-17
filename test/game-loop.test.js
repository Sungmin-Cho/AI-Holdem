import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  processStartTime,
  ownedProcessStartTime,
  serverProcessStartTime,
  validOwnedIdentity,
  readOwnedLock,
  writeJsonAtomic,
} from '../engine/state.js';
import { createStartTimeProbe, isRunning, reusedPidRecord, skipOnWin32 } from './helpers/platform.js';
import {
  createGameLoop,
  exitCodeFor,
  parseGameLoopArgs,
  prepareGameSession,
  engineInitFlags,
  applyModeDefaults,
  initializePreparedSession,
} from '../tools/game-loop.js';
import { createPlayerRuntime, spawnCli } from '../tools/player-runtime.js';
import { gameEpochOf } from '../publish-contract.js';
import { prepareSession } from '../engine/session-catalog.js';
import { evaluationIdOf } from '../training/contracts.js';
import { createTrainingControl } from '../tools/training-control.js';
import { createProfileStore } from '../tools/training-stores.js';
import { inspectStudyService, stopStudyService } from '../tools/study-service.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import {
  execFileAsync,
  ROOT,
  CLI,
  SERVER,
  REAL_LSOF,
  VALID_REVIEW,
  tmpGame,
  readJson,
  snapshotTree,
  initGame,
  runCoachCli,
  seedQueuedCoach,
  seedRunningCoach,
  TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
  seedReservedCoach,
  seedEmptyCoachAuthority,
  startCoachOrphan,
  makeAdapter,
  resolverFor,
  makeCoachAdapter,
  resolverForCoach,
  waitUntilDead,
  WIN32_SCALE,
  waitFor,
  waitForUserSnapshot,
  preferredUserAction,
  postUserAction,
  startRun,
  stopRun,
  readLine,
  startExternalServer,
  terminateIfAlive,
  putAiFirst,
  injectCurrentHandCard,
  decisionIdOfMessage,
  chipTotal,
  readLoopLog,
  writeLoopStateFixture,
  setupCoachHand,
  waitForCoachNote,
  setupUserFirst,
  holdNamedLock,
  cliJson,
  putUserOnTheButton,
  seedFinishedGame,
  expandFinishedGameToTwoHands,
  sha256Text,
  seedGameOverSnapshot,
  finalizingLoop,
  coachInvocations,
  publishInvocations,
  nonReviewPublishInvocations,
  flagValue,
  assert205Evidence,
  assert205UnconfirmedCommand,
} from './helpers/game-loop-fixtures.mjs';

const GAME_LOOP = path.join(ROOT, 'tools/game-loop.js');
// #192 O4-rest 6: a coach-control.js build that predates E3's spawn-protocol flags.
const OLD_COACH_CLI_SHIM = path.join(ROOT, 'test/helpers/old-coach-cli-shim.mjs');
const REVIEW_TEST_TIMEOUT = process.platform === 'win32' ? 200_000 : 40_000;
const REAL_PS = fs.existsSync('/bin/ps') ? '/bin/ps' : '/usr/bin/ps';

test('#196 legacy run forwards an explicit fresh-session grant after resume', {timeout:20000*WIN32_SCALE},async t=>{
  const {gameDir,loop}=await setupAiFirst(t,{adapter:makeAdapter({onDecide:async()=>({raw:'invalid'})})});
  await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  const decisionId=loop.pendingDecision.decisionId;
  await loop.requestStop();
  const adapter=makeAdapter({sessionIdFor:()=> 'legacy-fresh-session',onDecide:async({sessionId,message})=>({raw:sessionId==='legacy-fresh-session'?JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'}):'invalid'})});
  const args=applyModeDefaults(parseGameLoopArgs(['--game-dir',gameDir,'--port','0','--resume','--retry-decision',decisionId,'--fresh-session']));
  const {loop:restored}=await prepareGameSession(args,{resolver:resolverFor(adapter),loopOptions:{waitMs:0}});
  t.after(()=>restored.requestStop());
  await restored.resume();
  await runUntilUserBoundary(restored,gameDir);
  assert.equal(adapter.calls.length,1);
  assert.equal(adapter.decideCalls.length,1);
  assert.equal(readJson(path.join(gameDir,'loop-state.json')).metrics.filter(x=>x.decisionId===decisionId).length,1);
});

test('#196 fresh-session retry recreates only the parked seat before retrying its original decision', { timeout: 15_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({
    sessionIdFor: (_input, n) => `seat-session-${n}`,
    onDecide: async ({ sessionId, message }) => {
      if (sessionId === 'seat-session-1') return { raw: 'invalid' };
      return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
    },
  });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const pending = loop.pendingDecision;

  await loop.retryDecision(pending.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'fresh-session-red' },
  });
  await runUntilUserBoundary(loop, gameDir);

  assert.equal(adapter.calls.length, 2);
  assert.deepEqual(adapter.decideCalls.map(({ sessionId }) => sessionId), [
    'seat-session-1', 'seat-session-1', 'seat-session-2',
  ]);
  assert.equal(adapter.decideCalls[2].message.includes('[교정]'), false);
  assert.equal(readJson(path.join(gameDir, '.player-sessions.json')).p1.sessionId, 'seat-session-2');
  const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics[0];
  assert.equal(metric.freshSession, true);
  assert.equal(metric.sessionRepaired, true);
});

test('#196 fresh-session authorization rejects non-boolean close receipts and a raced generation', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  for (const closeConfirmed of ['false', 1, {}]) await t.test(`close=${JSON.stringify(closeConfirmed)}`, async (st) => {
    const { gameDir, loop } = await setupAiFirst(st, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }) });
    await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    const statePath = path.join(gameDir, 'loop-state.json');
    const state = readJson(statePath);
    writeJsonAtomic(statePath, { ...state, pendingDecision: { ...state.pendingDecision, closeConfirmed } });
    await assert.rejects(loop.retryDecision(state.pendingDecision.decisionId), { code: 'PLAYER_RECOVERY_REQUIRED' });
    await assert.rejects(loop.retryDecision(state.pendingDecision.decisionId, {
      freshAuthorization: { source: 'app', requestId: `bad-close-${String(closeConfirmed)}` },
    }), { code: 'PLAYER_RECOVERY_REQUIRED' });
  });

  let race = false;
  let gameDir;
  const adapter = makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) });
  const setup = await setupAiFirst(t, { adapter, loopOpts: { onEngineInvoke: async (args) => {
    if (!race || args[0] !== 'step' || args.includes('--expect-version')) return;
    const filename = path.join(gameDir, 'loop-state.json');
    const state = readJson(filename);
    writeJsonAtomic(filename, { ...state, pendingDecision: { ...state.pendingDecision, generation: state.pendingDecision.generation + 1 } });
  } } });
  gameDir = setup.gameDir;
  const { loop } = setup;
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const pending = loop.pendingDecision;
  race = true;
  await assert.rejects(loop.retryDecision(pending.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'generation-race' },
  }), { code: 'INVALID_TRANSITION' });
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).pendingDecision.generation, pending.generation + 1);

  let releaseStep;
  let stepEntered = false;
  let armStopRace = false;
  const stepGate = new Promise((resolve) => { releaseStep = resolve; });
  const stoppedSetup = await setupAiFirst(t, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }), loopOpts: {
    onEngineInvoke: async (args) => {
      if (armStopRace && args[0] === 'step' && !args.includes('--expect-version') && !stepEntered) {
        stepEntered = true;
        await stepGate;
      }
    },
  } });
  await assert.rejects(stoppedSetup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const stoppedPending = stoppedSetup.loop.pendingDecision;
  armStopRace = true;
  const retrying = stoppedSetup.loop.retryDecision(stoppedPending.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'stop-race' },
  });
  retrying.catch(() => {});
  await waitFor(() => stepEntered, 'retry validation step did not enter', 5_000 * WIN32_SCALE);
  const stopped = stoppedSetup.loop.requestStop();
  releaseStep();
  await stopped;
  await assert.rejects(retrying, { code: 'STOPPING' });
  assert.equal(Object.hasOwn(readJson(path.join(stoppedSetup.gameDir, 'loop-state.json')).pendingDecision, 'freshAuthorization'), false);
});

test('#196 retry preflight rejects a same-generation ABA identity replacement without overwriting its bytes', { timeout: 50_000 * WIN32_SCALE }, async (t) => {
  const replacements = [
    ['decisionId', (pending) => `${pending.decisionId}-aba`],
    ['playerId', () => 'user'],
    ['stateVersion', (pending) => pending.stateVersion + 1],
    ['schemaVersion', () => 1],
    ['gameEpoch', () => 'aba-game-epoch'],
  ];
  for (const [field, mutate] of replacements) await t.test(field, async (st) => {
    let armed = false;
    let gameDir;
    let replacementBytes = null;
    const adapter = makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) });
    const setup = await setupAiFirst(st, { adapter, loopOpts: { onEngineInvoke: async (args) => {
      if (!armed || args[0] !== 'step' || args.includes('--expect-version')) return;
      armed = false;
      const filename = path.join(gameDir, 'loop-state.json');
      const state = readJson(filename);
      writeJsonAtomic(filename, {
        ...state,
        pendingDecision: { ...state.pendingDecision, [field]: mutate(state.pendingDecision) },
      });
      replacementBytes = fs.readFileSync(filename);
    } } });
    gameDir = setup.gameDir;
    await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    const original = setup.loop.pendingDecision;
    armed = true;
    await assert.rejects(setup.loop.retryDecision(original.decisionId, {
      freshAuthorization: { source: 'app', requestId: `aba-${field}` },
    }), { code: 'INVALID_TRANSITION' });
    const filename = path.join(gameDir, 'loop-state.json');
    assert.ok(replacementBytes);
    assert.deepEqual(fs.readFileSync(filename), replacementBytes);
    assert.equal(readJson(filename).pendingDecision[field], mutate(original));
  });
});

test('#196 retry rechecks strict close receipt after engine preflight before granting fresh authority', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let armed = false;
  let gameDir;
  let replacementBytes = null;
  const setup = await setupAiFirst(t, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }), loopOpts: {
    onEngineInvoke: async (args) => {
      if (!armed || args[0] !== 'step' || args.includes('--expect-version')) return;
      armed = false;
      const filename = path.join(gameDir, 'loop-state.json');
      const state = readJson(filename);
      writeJsonAtomic(filename, { ...state, pendingDecision: { ...state.pendingDecision, closeConfirmed: false } });
      replacementBytes = fs.readFileSync(filename);
    },
  } });
  gameDir = setup.gameDir;
  await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  armed = true;
  await assert.rejects(setup.loop.retryDecision(setup.loop.pendingDecision.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'close-aba' },
  }), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.deepEqual(fs.readFileSync(path.join(gameDir, 'loop-state.json')), replacementBytes);
});

test('#196 retry rejects malformed fresh authorization without changing the parked record', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const malformed = [
    { source: 'unknown', requestId: 'x' },
    { source: 'app', requestId: 1 },
    [],
  ];
  for (const authorization of malformed) await t.test(JSON.stringify(authorization), async (st) => {
    const { gameDir, loop } = await setupAiFirst(st, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }) });
    await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    const filename = path.join(gameDir, 'loop-state.json');
    const before = fs.readFileSync(filename);
    await assert.rejects(loop.retryDecision(loop.pendingDecision.decisionId, {
      freshAuthorization: authorization,
    }), { code: 'BAD_FRESH_AUTHORIZATION' });
    assert.deepEqual(fs.readFileSync(filename), before);
  });
});

test('#196 fresh warmup stop and crash windows preserve an ordinary retry path', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  let releaseWarmup;
  let warmupEntered = false;
  const warmupGate = new Promise((resolve) => { releaseWarmup = resolve; });
  const adapter = makeAdapter({
    onWarmup: async (_input) => {
      if (adapter.calls.length === 2) {
        warmupEntered = true;
        await warmupGate;
      }
    },
    onDecide: async () => ({ raw: 'invalid' }),
  });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const decisionId = loop.pendingDecision.decisionId;
  const sessionsBeforeWarmup = fs.readFileSync(path.join(gameDir, '.player-sessions.json'));
  await loop.retryDecision(decisionId, { freshAuthorization: { source: 'app', requestId: 'stop-warmup' } });
  const running = startRun(loop);
  await waitFor(() => warmupEntered, 'fresh warmup did not start', 5_000 * WIN32_SCALE);
  const stopping = loop.requestStop();
  releaseWarmup();
  await stopping;
  await running;
  const stopped = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  assert.equal(stopped.status, 'recovery_required');
  assert.equal(stopped.code, 'INTERRUPTED');
  assert.equal(Object.hasOwn(stopped, 'freshAuthorization'), false);
  assert.equal(adapter.decideCalls.length, 2);
  assert.deepEqual(fs.readFileSync(path.join(gameDir, '.player-sessions.json')), sessionsBeforeWarmup);

  const sessionBefore = readJson(path.join(gameDir, '.player-sessions.json'));
  writeJsonAtomic(path.join(gameDir, 'loop-state.json'), {
    ...readJson(path.join(gameDir, 'loop-state.json')),
    pendingDecision: { ...stopped, status: 'running', closeConfirmed: true, freshSessionReady: true, freshSessionId: 'orphan-new-session' },
  });
  const afterMarker = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
  t.after(() => afterMarker.requestStop().catch(() => {}));
  await afterMarker.resume();
  assert.equal(afterMarker.pendingDecision.status, 'recovery_required');
  assert.equal(afterMarker.pendingDecision.code, 'INTERRUPTED');
  assert.deepEqual(readJson(path.join(gameDir, '.player-sessions.json')), sessionBefore);
  await afterMarker.requestStop();

  const crashed = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  writeJsonAtomic(path.join(gameDir, 'loop-state.json'), {
    ...readJson(path.join(gameDir, 'loop-state.json')),
    pendingDecision: { ...crashed, status: 'running', closeConfirmed: undefined, freshSessionReady: true },
  });
  const afterDrop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
  t.after(() => afterDrop.requestStop().catch(() => {}));
  await afterDrop.resume();
  assert.equal(afterDrop.pendingDecision.status, 'unsafe');
  assert.equal(afterDrop.pendingDecision.code, 'CHILD_CLOSE_UNCONFIRMED');
});

test('#196 fresh warmup failures remain retryable unless the runtime failure is fatal', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  for (const [code, fatal] of [['CLI_FAILED', false], ['RUNTIME_CLOSED', true], ['CHILD_CLOSE_UNCONFIRMED', true]]) await t.test(code, async (st) => {
    const adapter = makeAdapter({
      onWarmup: async () => {
        if (adapter.calls.length === 2) throw Object.assign(new Error(code), { code });
      },
      onDecide: async () => ({ raw: 'invalid' }),
    });
    const { gameDir, loop } = await setupAiFirst(st, { adapter });
    await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    const before = fs.readFileSync(path.join(gameDir, '.player-sessions.json'));
    const id = loop.pendingDecision.decisionId;
    await loop.retryDecision(id, { freshAuthorization: { source: 'app', requestId: `failure-${code}` } });
    if (fatal) await assert.rejects(loop.run(), { code });
    else await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    const pending = loop.pendingDecision;
    assert.equal(pending.status, fatal ? 'unsafe' : 'recovery_required');
    assert.equal(pending.code, code);
    assert.deepEqual(fs.readFileSync(path.join(gameDir, '.player-sessions.json')), before);
    if (!fatal) assert.ok(readLoopLog(gameDir).some((entry) => entry.event === 'player-session-recreate-failed' && entry.code === code));
    if (fatal) {
      const unsafeDecisionId = pending.decisionId;
      await loop.requestStop();
      assert.equal(readJson(path.join(gameDir, 'loop-state.json')).pendingDecision.status, 'unsafe');
      const restored = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
      st.after(() => restored.requestStop().catch(() => {}));
      await restored.resume();
      assert.equal(restored.pendingDecision.status, 'unsafe');
      await assert.rejects(restored.retryDecision(unsafeDecisionId, {
        freshAuthorization: { source: 'app', requestId: `fatal-retry-${code}` },
      }), { code: 'PLAYER_RECOVERY_REQUIRED' });
    }
  });
});

test('stop turns an in-flight ordinary RUNTIME_CLOSED decision into durable INTERRUPTED recovery', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let releaseDecision;
  let decisionEntered = false;
  let decisionSettled;
  const decisionGate = new Promise((resolve) => { releaseDecision = resolve; });
  const settled = new Promise((resolve) => { decisionSettled = resolve; });
  const adapter = makeAdapter({ onDecide: async () => {
    decisionEntered = true;
    try {
      await decisionGate;
      throw Object.assign(new Error('disposed while deciding'), { code: 'RUNTIME_CLOSED' });
    } finally {
      decisionSettled();
    }
  } });
  adapter.dispose = async () => {
    releaseDecision();
    await settled;
  };
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  const running = startRun(loop);
  await waitFor(() => decisionEntered, 'ordinary decision did not enter', 5_000 * WIN32_SCALE);
  await loop.requestStop();
  await running;
  const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  assert.equal(pending.status, 'recovery_required');
  assert.equal(pending.code, 'INTERRUPTED');
  assert.notEqual(pending.status, 'unsafe');
});

test('stop during restored-session repair warmup preserves sessions and records INTERRUPTED instead of STOPPING', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const original = makeAdapter();
  const { gameDir, loop } = await setupAiFirst(t, { adapter: original });
  await loop.requestStop();
  const before = fs.readFileSync(path.join(gameDir, '.player-sessions.json'));
  let releaseWarmup;
  let warmupEntered = false;
  const warmupGate = new Promise((resolve) => { releaseWarmup = resolve; });
  const adapter = makeAdapter({
    onWarmup: async () => { warmupEntered = true; await warmupGate; },
    onDecide: async () => { throw Object.assign(new Error('persisted session rejected'), { code: 'CLI_FAILED' }); },
  });
  const restored = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0, waitMs: 0 } });
  t.after(() => restored.requestStop().catch(() => {}));
  await restored.resume();
  const running = startRun(restored);
  await waitFor(() => warmupEntered, 'repair warmup did not enter', 5_000 * WIN32_SCALE);
  const stopping = restored.requestStop();
  releaseWarmup();
  await stopping;
  await running;
  const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  assert.equal(pending.status, 'recovery_required');
  assert.equal(pending.code, 'INTERRUPTED');
  assert.notEqual(pending.code, 'STOPPING');
  assert.deepEqual(fs.readFileSync(path.join(gameDir, '.player-sessions.json')), before);
});

test('#196 a nonfatal fresh warmup failure permits a later fresh retry to recreate and decide', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({
    sessionIdFor: (_input, n) => `retry-session-${n}`,
    onWarmup: async () => {
      if (adapter.calls.length === 2) throw Object.assign(new Error('first fresh warmup failed'), { code: 'CLI_FAILED' });
    },
    onDecide: async ({ sessionId, message }) => ({
      raw: sessionId === 'retry-session-1'
        ? 'invalid'
        : JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }),
    }),
  });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const decisionId = loop.pendingDecision.decisionId;
  await loop.retryDecision(decisionId, { freshAuthorization: { source: 'app', requestId: 'fresh-failure-one' } });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(loop.pendingDecision.code, 'CLI_FAILED');
  await loop.retryDecision(decisionId, { freshAuthorization: { source: 'app', requestId: 'fresh-failure-two' } });
  await runUntilUserBoundary(loop, gameDir);
  assert.equal(adapter.calls.length, 3);
  assert.equal(readJson(path.join(gameDir, '.player-sessions.json')).p1.sessionId, 'retry-session-3');
  assert.ok(readLoopLog(gameDir).some((entry) => entry.event === 'player-session-recreate-failed' && entry.code === 'CLI_FAILED'));
});

test('#196 fresh authorization is removed across resume and fresh budget expiry never dispatches a child', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const id = loop.pendingDecision.decisionId;
  await loop.retryDecision(id, { freshAuthorization: { source: 'api', requestId: 'resume-strip' } });
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).pendingDecision.status, 'retry_authorized');
  await loop.requestStop();
  const resumed = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  assert.equal(resumed.pendingDecision.status, 'recovery_required');
  assert.equal(Object.hasOwn(resumed.pendingDecision, 'freshAuthorization'), false);
  await resumed.requestStop();

  let clock = 0;
  const exhausted = makeAdapter({
    onWarmup: async () => { if (exhausted.calls.length === 2) clock = 40; },
    onDecide: async () => ({ raw: 'invalid' }),
  });
  const setup = await setupAiFirst(t, { adapter: exhausted, loopOpts: { playerBudget: { softMs: 10, hardMs: 40 }, monotonicNow: () => clock } });
  await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  await setup.loop.retryDecision(setup.loop.pendingDecision.decisionId, { freshAuthorization: { source: 'app', requestId: 'budget-expiry' } });
  await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(exhausted.decideCalls.length, 2);
  assert.equal(setup.loop.pendingDecision.code, 'TIMEOUT');
  assert.equal(setup.loop.pendingDecision.closeConfirmed, true);
});

test('#196 resume strips a hand-injected fresh grant from recovery_required and unsafe records', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  for (const status of ['recovery_required', 'unsafe']) await t.test(status, async (st) => {
    const { gameDir, loop } = await setupAiFirst(st, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }) });
    await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    await loop.requestStop();
    const filename = path.join(gameDir, 'loop-state.json');
    const state = readJson(filename);
    writeJsonAtomic(filename, {
      ...state,
      pendingDecision: {
        ...state.pendingDecision,
        status,
        freshAuthorization: { source: 'app', requestId: `injected-${status}` },
      },
    });
    const restored = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
    st.after(() => restored.requestStop().catch(() => {}));
    await restored.resume();
    assert.equal(restored.pendingDecision.status, status);
    assert.equal(Object.hasOwn(restored.pendingDecision, 'freshAuthorization'), false);
  });
});

test('#196 a fresh grant lost to recovery leaves an ordinary retry with no warmup and byte-identical sessions', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }) });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const decisionId = loop.pendingDecision.decisionId;
  await loop.retryDecision(decisionId, { freshAuthorization: { source: 'app', requestId: 'lost-before-run' } });
  const before = fs.readFileSync(path.join(gameDir, '.player-sessions.json'));
  await loop.requestStop();
  const adapter = makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) });
  const restored = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0, waitMs: 0 } });
  t.after(() => restored.requestStop().catch(() => {}));
  await restored.resume();
  assert.equal(restored.pendingDecision.status, 'recovery_required');
  assert.equal(Object.hasOwn(restored.pendingDecision, 'freshAuthorization'), false);
  await restored.retryDecision(decisionId);
  await assert.rejects(restored.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(adapter.calls.length, 0);
  assert.deepEqual(fs.readFileSync(path.join(gameDir, '.player-sessions.json')), before);
});

test('#196 fresh retry records the warmup, recreation, retry outcome, and exact remaining decision budget', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let clock = 0;
  const adapter = makeAdapter({
    sessionIdFor: (_input, n) => `observed-session-${n}`,
    onWarmup: async () => { if (adapter.calls.length === 2) clock = 25; },
    onDecide: async ({ sessionId, message }) => ({
      raw: sessionId === 'observed-session-1'
        ? 'invalid'
        : JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }),
    }),
  });
  const { gameDir, loop } = await setupAiFirst(t, {
    adapter,
    loopOpts: { playerBudget: { softMs: 10, hardMs: 100 }, monotonicNow: () => clock },
  });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  await loop.retryDecision(loop.pendingDecision.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'fresh-observability' },
  });
  await runUntilUserBoundary(loop, gameDir);
  assert.deepEqual(adapter.decideCalls.map((call) => call.timeoutMs), [100, 100, 75]);
  const log = readLoopLog(gameDir);
  assert.ok(log.some((entry) => entry.event === 'player-call' && entry.purpose === 'fresh-warmup'));
  assert.ok(log.some((entry) => entry.event === 'player-session-recreated' && entry.reason === 'user_fresh_session'));
  const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics[0];
  assert.equal(metric.outcome, 'retried_accepted');
  assert.equal(metric.freshSession, true);
});

test('#196 fresh budget expiry after close receipt drop writes the new session but makes no decision', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let freshWarmupFinished = false;
  let observedDrop = false;
  let gameDir;
  const adapter = makeAdapter({
    sessionIdFor: (_input, n) => `drop-session-${n}`,
    onWarmup: async () => { if (adapter.calls.length === 2) freshWarmupFinished = true; },
    onDecide: async () => ({ raw: 'invalid' }),
  });
  const monotonicNow = () => {
    if (!freshWarmupFinished) return 0;
    const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
    if (pending?.freshSessionReady !== true) return 0;
    if (pending.closeConfirmed === true) return 39;
    observedDrop = true;
    return 40;
  };
  const setup = await setupAiFirst(t, {
    adapter,
    loopOpts: { playerBudget: { softMs: 10, hardMs: 40 }, monotonicNow },
  });
  gameDir = setup.gameDir;
  await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const before = fs.readFileSync(path.join(gameDir, '.player-sessions.json'));
  await setup.loop.retryDecision(setup.loop.pendingDecision.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'drop-then-expire' },
  });
  await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(observedDrop, true);
  assert.equal(adapter.decideCalls.length, 2);
  assert.notDeepEqual(fs.readFileSync(path.join(gameDir, '.player-sessions.json')), before);
  assert.equal(setup.loop.pendingDecision.code, 'TIMEOUT');
});

test('#196 a crash after the fresh session file write but before its decision is unsafe and keeps that file byte-for-byte', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  let releaseDecision;
  let freshDecisionEntered = false;
  const decisionGate = new Promise((resolve) => { releaseDecision = resolve; });
  const adapter = makeAdapter({
    sessionIdFor: (_input, n) => `crash-session-${n}`,
    onDecide: async ({ sessionId, message }) => {
      if (sessionId === 'crash-session-1') return { raw: 'invalid' };
      freshDecisionEntered = true;
      await decisionGate;
      return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
    },
  });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  await loop.retryDecision(loop.pendingDecision.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'pre-decision-crash' },
  });
  const running = startRun(loop);
  await waitFor(() => freshDecisionEntered, 'fresh decision did not enter', 5_000 * WIN32_SCALE);
  const capturedState = fs.readFileSync(path.join(gameDir, 'loop-state.json'));
  const capturedSessions = fs.readFileSync(path.join(gameDir, '.player-sessions.json'));
  const capturedPending = JSON.parse(capturedState).pendingDecision;
  assert.equal(capturedPending.status, 'running');
  assert.equal(Object.hasOwn(capturedPending, 'closeConfirmed'), false);
  assert.equal(capturedPending.freshSessionReady, true);
  const stopping = loop.requestStop();
  releaseDecision();
  await stopping;
  await assert.rejects(running, { code: 'STOPPING' });
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), capturedState);
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), capturedSessions);
  const restored = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
  t.after(() => restored.requestStop().catch(() => {}));
  await restored.resume();
  assert.equal(restored.pendingDecision.status, 'unsafe');
  assert.equal(restored.pendingDecision.code, 'CHILD_CLOSE_UNCONFIRMED');
  assert.deepEqual(fs.readFileSync(path.join(gameDir, '.player-sessions.json')), capturedSessions);
});

test('#196 a crash after fresh marker readiness and session-file write but before close receipt drop is retryable', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  let gameDir;
  let capturedState = null;
  let capturedSessions = null;
  const adapter = makeAdapter({
    sessionIdFor: (_input, n) => `marker-session-${n}`,
    onDecide: async ({ sessionId, message }) => ({
      raw: sessionId === 'marker-session-1'
        ? 'invalid'
        : JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }),
    }),
  });
  const setup = await setupAiFirst(t, {
    adapter,
    loopOpts: { log: (entry) => {
      if (entry.event !== 'player-session-recreated' || entry.reason !== 'user_fresh_session' || capturedState) return;
      capturedState = fs.readFileSync(path.join(gameDir, 'loop-state.json'));
      capturedSessions = fs.readFileSync(path.join(gameDir, '.player-sessions.json'));
    } },
  });
  gameDir = setup.gameDir;
  await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  await setup.loop.retryDecision(setup.loop.pendingDecision.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'marker-file-before-drop' },
  });
  await runUntilUserBoundary(setup.loop, gameDir);
  assert.ok(capturedState);
  const capturedPending = JSON.parse(capturedState).pendingDecision;
  assert.equal(capturedPending.status, 'running');
  assert.equal(capturedPending.closeConfirmed, true);
  assert.equal(capturedPending.freshSessionReady, true);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), capturedState);
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), capturedSessions);
  const restored = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
  t.after(() => restored.requestStop().catch(() => {}));
  await restored.resume();
  assert.equal(restored.pendingDecision.status, 'recovery_required');
  assert.equal(restored.pendingDecision.code, 'INTERRUPTED');
  assert.deepEqual(fs.readFileSync(path.join(gameDir, '.player-sessions.json')), capturedSessions);
});

// #320 D4: everything this test asserts holds once p2 decides after the retry — p2 keeps its session,
// p1 has a new one. It used to wait for the next user boundary instead (next hand start, coach,
// publish) under a fixed 5 s helper wait, and a stalled runner failed it there ("user boundary was
// not reached"). It now waits for that decision itself and stops the run.
test('#196 fresh retry recreates only the parked seat in a multi-AI game', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let afterRetry = false;
  let p2Decided;
  const p2DecidedAfterRetry = new Promise((resolve) => { p2Decided = resolve; });
  const adapter = makeAdapter({
    sessionIdFor: (input, n) => `${input.playerId}-session-${n}`,
    onDecide: async ({ sessionId, message }) => {
      if (afterRetry && sessionId.startsWith('p2-')) p2Decided(sessionId);
      return {
        raw: sessionId === 'p1-session-1'
          ? 'invalid'
          : JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }),
      };
    },
  });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, ai: 2 });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const before = readJson(path.join(gameDir, '.player-sessions.json'));
  await loop.retryDecision(loop.pendingDecision.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'only-p1-recreated' },
  });
  afterRetry = true;
  const running = startRun(loop);
  const p2Session = await Promise.race([
    p2DecidedAfterRetry,
    running.then(() => { throw new Error('the loop stopped before p2 decided after the retry'); }),
  ]);
  // The stop lands mid-hand (hand over, coach, next hand): the run ends at the next step it refuses.
  await loop.requestStop();
  await running.then(() => {}, (error) => assert.equal(error.code, 'STOPPING', String(error?.stack ?? error)));
  const after = readJson(path.join(gameDir, '.player-sessions.json'));
  assert.deepEqual(adapter.calls.map((call) => call.playerId), ['p1', 'p2', 'p1']);
  assert.equal(p2Session, before.p2.sessionId, 'p2 decided on its own session');
  assert.deepEqual(adapter.decideCalls.slice(-2).map((call) => call.sessionId), [after.p1.sessionId, before.p2.sessionId],
    'after the retry p1 decides on its new session, then p2 on its old one');
  assert.notEqual(after.p1.sessionId, before.p1.sessionId);
  assert.deepEqual(after.p2, before.p2);
});

test('#196 immediate stop strips fresh authorization from every nonterminal retry status', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  for (const status of ['retry_authorized', 'recovery_required', 'unsafe']) await t.test(status, async (st) => {
    const { gameDir, loop } = await setupAiFirst(st, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }) });
    await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    const filename = path.join(gameDir, 'loop-state.json');
    const state = readJson(filename);
    writeJsonAtomic(filename, {
      ...state,
      pendingDecision: {
        ...state.pendingDecision,
        status,
        freshAuthorization: { source: 'app', requestId: `stop-${status}` },
      },
    });
    await loop.requestStop();
    const pending = readJson(filename).pendingDecision;
    assert.equal(pending.status, status);
    assert.equal(Object.hasOwn(pending, 'freshAuthorization'), false);
  });
});

test('#196 retry rejects each stale pending identity for ordinary and fresh authorization', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const variants = [
    ['decisionId', (pending) => `${pending.decisionId}-other`],
    ['playerId', () => 'user'],
    ['stateVersion', (pending) => pending.stateVersion + 1],
    ['gameEpoch', () => 'different-game-epoch'],
  ];
  for (const [fresh, label] of [[false, 'ordinary'], [true, 'fresh']]) {
    for (const [field, mutate] of variants) await t.test(`${label}:${field}`, async (st) => {
      const { gameDir, loop } = await setupAiFirst(st, { adapter: makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) }) });
      await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
      const filename = path.join(gameDir, 'loop-state.json');
      const state = readJson(filename);
      const pending = { ...state.pendingDecision, [field]: mutate(state.pendingDecision) };
      writeJsonAtomic(filename, { ...state, pendingDecision: pending });
      await assert.rejects(loop.retryDecision(pending.decisionId, fresh ? {
        freshAuthorization: { source: 'app', requestId: `${label}-${field}` },
      } : undefined), { code: 'STALE_PLAYER_DECISION' });
      const retained = readJson(filename).pendingDecision;
      assert.equal(retained.status, 'recovery_required');
      assert.equal(Object.hasOwn(retained, 'freshAuthorization'), false);
    });
  }
});

test('#196 a managed pause waits for fresh warmup to make exactly one decision', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  // Existing warmup-entry coverage is complemented by the restored run-entry
  // authorization/pause boundary below.
  let releaseWarmup;
  let freshWarmupEntered = false;
  const freshWarmup = new Promise((resolve) => { releaseWarmup = resolve; });
  const adapter = makeAdapter({
    onWarmup: async () => {
      if (adapter.calls.length === 2) {
        freshWarmupEntered = true;
        await freshWarmup;
      }
    },
    onDecide: async ({ message }, callNo) => ({
      raw: callNo < 3 ? 'invalid' : JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }),
    }),
  });
  const { loop } = await setupAiFirst(t, { adapter, loopOpts: { controlProtocolVersion: 1, playerBudget: { softMs: 500, hardMs: 5000 } } });
  const running = startRun(loop);
  await waitFor(() => loop.playState === 'paused', 'initial recovery did not park', 5_000 * WIN32_SCALE);
  await loop.retryDecision(loop.pendingDecision.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'pause-through-fresh-warmup' },
  });
  await waitFor(() => freshWarmupEntered, 'fresh warmup did not start', 5_000 * WIN32_SCALE);
  const pausing = loop.pause();
  releaseWarmup();
  await waitFor(() => adapter.decideCalls.length === 3, 'fresh decision did not run once', 5_000 * WIN32_SCALE);
  await pausing;
  assert.equal(loop.playState, 'paused');
  assert.equal(adapter.decideCalls.length, 3);
  await loop.endGame('fresh-warmup-pause-end');
  await running;
});

test('#196 overlapping fresh and ordinary retries reject the delayed stale authorization after a real re-park', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  let releaseFirstStep;
  let firstStepEntered = false;
  let armRace = false;
  const firstStep = new Promise((resolve) => { releaseFirstStep = resolve; });
  const adapter = makeAdapter({ onDecide: async () => ({ raw: 'invalid' }) });
  const { loop } = await setupAiFirst(t, { adapter, loopOpts: { onEngineInvoke: async (args) => {
    if (armRace && !firstStepEntered && args[0] === 'step' && !args.includes('--expect-version')) {
      firstStepEntered = true;
      await firstStep;
    }
  } } });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const original = loop.pendingDecision;
  armRace = true;
  const delayedFresh = loop.retryDecision(original.decisionId, {
    freshAuthorization: { source: 'app', requestId: 'delayed-fresh' },
  });
  delayedFresh.catch(() => {});
  await waitFor(() => firstStepEntered, 'first retry did not reach validation step', 5_000 * WIN32_SCALE);
  await loop.retryDecision(original.decisionId);
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(loop.pendingDecision.status, 'recovery_required');
  assert.equal(loop.pendingDecision.generation, original.generation + 1);
  releaseFirstStep();
  await assert.rejects(delayedFresh, { code: 'INVALID_TRANSITION' });
  assert.equal(loop.pendingDecision.generation, original.generation + 1);
  assert.equal(Object.hasOwn(loop.pendingDecision, 'freshAuthorization'), false);
});

test('#196 pause after restored retry authorization waits until the decision is consumed', {timeout:40000*WIN32_SCALE},async t=>{
  for(const fresh of [false,true])await t.test(fresh?'fresh':'ordinary',async st=>{
    const original=await setupAiFirst(st,{adapter:makeAdapter({onDecide:async()=>({raw:'invalid'})}),loopOpts:{controlProtocolVersion:1}});
    const originalRun=startRun(original.loop);
    await waitFor(()=>original.loop.playState==='paused','original did not park');
    await original.loop.requestStop();
    await originalRun.catch(error=>{if(error.code!=='CHILD_FAILED'||!error.cause?.killed)throw error;});
    let release,enter,authorizedSteps=0;
    const entered=new Promise(r=>enter=r),gate=new Promise(r=>release=r);
    const adapter=makeAdapter({onDecide:async({message})=>({raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})})});
    const loop=createGameLoop({gameDir:original.gameDir,resolver:resolverFor(adapter),opts:{port:0,waitMs:0,startPaused:true,
      controlProtocolVersion:1,onEngineInvoke:async args=>{
        if(args[0]==='step'&&!args.includes('--expect-version')&&loop.pendingDecision?.status==='retry_authorized'&&++authorizedSteps===3){enter();await gate;}
      }}});
    st.after(()=>{release();return loop.requestStop();});
    await loop.resume();const running=startRun(loop);
    await waitFor(()=>loop.playState==='paused','restored run did not park');
    const warmups=adapter.calls.length;
    await loop.retryDecision(loop.pendingDecision.decisionId,{freshAuthorization:fresh?{source:'app',requestId:'pre-warmup-pause'}:null});
    await Promise.race([entered,new Promise((_,reject)=>setTimeout(()=>reject(new Error('run-entry gate not reached')),5000*WIN32_SCALE))]);
    const pausing=loop.pause();release();await pausing;
    assert.equal(loop.playState,'paused');
    assert.equal(adapter.decideCalls.length,1,'the authorized decision must run before pause');
    assert.equal(adapter.calls.length,warmups+Number(fresh));
    assert.equal(loop.pendingDecision,null);
    await loop.endGame('post-authorization-pause-end');await running;
  });
});

test('#196 a failed resume publication rolls back fresh authorization without warming a seat',{timeout:20000*WIN32_SCALE},async t=>{
  let armed=false,gameDir;
  const adapter=makeAdapter({onDecide:async()=>({raw:'invalid'})});
  const f=await setupAiFirst(t,{adapter,loopOpts:{controlProtocolVersion:1,onEngineInvoke:args=>{
    if(armed&&args[0]==='step'&&readJson(path.join(gameDir,'loop-state.json')).pendingDecision?.status==='retry_authorized'){
      throw Object.assign(new Error('view preflight failed'),{code:'RESUME_VIEW_REJECTED'});
    }
  }}});gameDir=f.gameDir;
  const running=startRun(f.loop);await waitFor(()=>f.loop.playState==='paused','initial recovery did not park');
  const pending=f.loop.pendingDecision,warmups=adapter.calls.length;armed=true;
  await assert.rejects(f.loop.retryDecision(pending.decisionId,{freshAuthorization:{source:'app',requestId:'rollback-fresh'}}),{code:'RESUME_VIEW_REJECTED'});
  assert.equal(f.loop.pendingDecision.status,'recovery_required');
  assert.equal(Object.hasOwn(f.loop.pendingDecision,'freshAuthorization'),false);
  assert.equal(adapter.calls.length,warmups);
  await f.loop.requestStop();await running.catch(error=>{if(error.code!=='CHILD_FAILED'||!error.cause?.killed)throw error;});
});

// #410: an arrival bound with the file's platform scale — on win32 every step behind the loop is a PowerShell child
// (WIN32_SCALE) — not a product latency assertion. The unscaled 3 s cut the REQ-007 rejection wait on loaded runners.
async function waitWhileRunning(runPromise, predicate, message, timeoutMs = 3_000 * WIN32_SCALE) {
  return Promise.race([
    waitFor(predicate, message, timeoutMs),
    runPromise.then(
      () => { throw new Error(`loop stopped before condition: ${message}`); },
      (error) => { throw error; },
    ),
  ]);
}

async function waitForUserAction(gameDir, predicate = () => true, timeoutMs = 3_000 * WIN32_SCALE) {
  return waitFor(() => {
    const state = readJson(path.join(gameDir, 'state.json'));
    const actions = state.hand?.actions ?? state.lastHand?.actions ?? [];
    return actions.find((action) => action.playerId === 'user' && predicate(action)) ?? null;
  }, 'user action was not applied', timeoutMs);
}

async function startOwnedLoopHolder(gameDir, { signalLog = null, ignoreTerm = false } = {}) {
  const stateUrl = pathToFileURL(path.join(ROOT, 'engine/state.js')).href;
  const script = `
    import fs from 'node:fs';
    import { acquireOwnedLock, releaseOwnedLock } from ${JSON.stringify(stateUrl)};
    const gameDir = ${JSON.stringify(gameDir)};
    const signalLog = ${JSON.stringify(signalLog)};
    const handle = acquireOwnedLock(gameDir, 'loop.lock.d');
    process.on('SIGTERM', () => {
      if (signalLog) fs.appendFileSync(signalLog, 'loop:SIGTERM\\n');
      if (${ignoreTerm ? 'true' : 'false'}) return;
      releaseOwnedLock(handle);
      process.exit(0);
    });
    process.stdout.write('ready\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  assert.equal(await readLine(child), 'ready');
  return child;
}

async function startReplacingLoopHolder(gameDir, token, signalLog) {
  const stateUrl = pathToFileURL(path.join(ROOT, 'engine/state.js')).href;
  const serverUrl = pathToFileURL(SERVER).href;
  const replacementScript = `
    import fs from 'node:fs';
    import { startServer } from ${JSON.stringify(serverUrl)};
    const running = await startServer({
      gameDir: ${JSON.stringify(gameDir)}, port: 0, token: ${JSON.stringify(token)}
    });
    fs.appendFileSync(${JSON.stringify(signalLog)}, 'replacement:ready:' + process.pid + '\\n');
    process.once('SIGTERM', async () => {
      fs.appendFileSync(${JSON.stringify(signalLog)}, 'replacement:SIGTERM\\n');
      await running.close();
      process.exit(0);
    });
  `;
  const script = `
    import fs from 'node:fs';
    import { spawn } from 'node:child_process';
    import { acquireOwnedLock, releaseOwnedLock } from ${JSON.stringify(stateUrl)};
    const handle = acquireOwnedLock(${JSON.stringify(gameDir)}, 'loop.lock.d');
    let stopping = false;
    process.on('SIGTERM', async () => {
      if (stopping) return;
      stopping = true;
      fs.appendFileSync(${JSON.stringify(signalLog)}, 'loop:SIGTERM\\n');
      const replacement = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(replacementScript)}], {
        stdio: 'ignore'
      });
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline) {
        try {
          const lock = JSON.parse(fs.readFileSync(${JSON.stringify(path.join(gameDir, 'lock.json'))}, 'utf8'));
          if (lock.serverPid === replacement.pid) break;
        } catch {}
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      releaseOwnedLock(handle);
      process.exit(0);
    });
    process.stdout.write('ready\\n');
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  assert.equal(await readLine(child), 'ready');
  return child;
}

function spawnBootstrapWorker(gameDir) {
  const loopUrl = pathToFileURL(path.join(ROOT, 'tools/game-loop.js')).href;
  const script = `
    import { createGameLoop } from ${JSON.stringify(loopUrl)};
    const adapter = {
      kind: 'fake', watchdog: { t1Ms: 10, t2Ms: 10 },
      async warmup({playerId}) { return {sessionId: 's-' + playerId, raw: 'ready'}; },
      async decide() { return {raw: '{}'}; },
      async dispose() {}
    };
    const loop = createGameLoop({
      gameDir: ${JSON.stringify(gameDir)},
      resolver: async () => ({player: adapter, upper: adapter, notices: []}),
      opts: {port: 0, waitMs: 0}
    });
    try {
      await loop.bootstrap({ai: 1, stack: 100});
      process.once('SIGTERM', async () => { await loop.requestStop(); process.exit(0); });
      process.stdout.write(JSON.stringify({ok: true, pid: process.pid}) + '\\n');
      setInterval(() => {}, 1000);
    } catch (error) {
      process.stdout.write(JSON.stringify({ok: false, code: error.code}) + '\\n');
      await loop.requestStop().catch(() => {});
      process.exit(0);
    }
  `;
  return spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

async function startLoggedServer(gameDir, token, signalLog, label) {
  const serverUrl = pathToFileURL(SERVER).href;
  const script = `
    import fs from 'node:fs';
    import { startServer } from ${JSON.stringify(serverUrl)};
    const running = await startServer({
      gameDir: ${JSON.stringify(gameDir)}, port: 0, token: ${JSON.stringify(token)}
    });
    process.once('SIGTERM', async () => {
      fs.appendFileSync(${JSON.stringify(signalLog)}, ${JSON.stringify(`${label}:SIGTERM\n`)});
      await running.close();
      process.exit(0);
    });
    process.stdout.write(String(running.port) + '\\n');
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const port = Number(await readLine(child));
  await waitFor(() => {
    const lock = readJson(path.join(gameDir, 'lock.json'));
    return lock.serverPid === child.pid && lock.port === port ? lock : null;
  }, `${label} server did not own lock`);
  return { child, port };
}

async function startHealthOnlyServer({ acceptsEveryToken = false, requestLog = null } = {}) {
  const script = `
    const fs = require('node:fs');
    const http = require('node:http');
    const server = http.createServer((req, res) => {
      if (${JSON.stringify(requestLog)}) fs.appendFileSync(${JSON.stringify(requestLog)}, req.method + ' ' + req.url + '\\n');
      const health = req.url === '/api/health';
      const permissive = ${acceptsEveryToken ? 'true' : 'false'} && req.url.startsWith('/api/snapshot');
      const body = health ? '{"ok":true}' : (permissive
        ? '{"revision":0,"view":null,"log":[],"coach":[]}'
        : '{"ok":false,"code":"UNAUTHORIZED"}');
      res.writeHead(health || permissive ? 200 : 401, {'Content-Type':'application/json'});
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const port = await new Promise((resolve, reject) => {
    let stdout = '';
    const timer = setTimeout(() => reject(new Error('health-only server timeout')), 3_000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const line = stdout.split('\n')[0];
      if (/^\d+$/.test(line)) {
        clearTimeout(timer);
        resolve(Number(line));
      }
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`health-only server exited: ${code}`));
    });
  });
  return { child, port };
}

async function startToggleAuthRelay(token, controlPath, requestLog) {
  fs.writeFileSync(controlPath, 'normal');
  const script = `
    const fs = require('node:fs');
    const http = require('node:http');
    const token = ${JSON.stringify(token)};
    const controlPath = ${JSON.stringify(controlPath)};
    const requestLog = ${JSON.stringify(requestLog)};
    let revision = 0;
    const mode = () => { try { return fs.readFileSync(controlPath, 'utf8').trim(); } catch { return 'normal'; } };
    const send = (res, status, body) => {
      res.writeHead(status, {'Content-Type':'application/json'});
      res.end(JSON.stringify(body));
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      fs.appendFileSync(requestLog, req.method + ' ' + url.pathname + '\\n');
      if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, {ok:true});
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        if (mode() !== 'foreign' && url.searchParams.get('token') !== token) {
          return send(res, 401, {ok:false,code:'UNAUTHORIZED'});
        }
        return send(res, 200, {revision,view:null,log:[],coach:[]});
      }
      if (req.method === 'POST' && url.pathname === '/api/publish') {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => { revision += 1; send(res, 200, {ok:true,revision}); });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/wait-action') {
        const timer = setInterval(() => {
          if (mode() !== 'foreign') return;
          clearInterval(timer);
          req.socket.destroy();
        }, 10);
        req.once('close', () => clearInterval(timer));
        return;
      }
      send(res, 404, {ok:false});
    });
    process.once('SIGTERM', () => server.close(() => process.exit(0)));
    server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const port = Number(await readLine(child));
  return { child, port };
}

async function startRejectOnceRelay(token, logPath) {
  const script = `
    const fs = require('node:fs');
    const http = require('node:http');
    const token = ${JSON.stringify(token)};
    let publishes = 0;
    const send = (res, status, body) => {
      res.writeHead(status, {'Content-Type':'application/json'});
      res.end(JSON.stringify(body));
    };
    const server = http.createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.method === 'GET' && url.pathname === '/api/health') return send(res, 200, {ok:true});
      if (req.method === 'GET' && url.pathname === '/api/snapshot') {
        if (url.searchParams.get('token') !== token) return send(res, 401, {ok:false,code:'UNAUTHORIZED'});
        return send(res, 200, {revision:publishes,view:null,log:[],coach:[]});
      }
      if (req.method === 'GET' && url.pathname === '/api/wait-action') {
        if (url.searchParams.get('token') !== token) return send(res, 401, {ok:false,code:'UNAUTHORIZED'});
        return send(res, 200, {timeout:true});
      }
      if (req.method === 'POST' && url.pathname === '/api/publish') {
        let raw = '';
        req.setEncoding('utf8');
        req.on('data', (chunk) => { raw += chunk; });
        req.on('end', () => {
          fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({type:'publish',raw}) + '\\n');
          publishes += 1;
          if (publishes === 1) return send(res, 503, {ok:false,code:'REJECT_ONCE'});
          return send(res, 200, {ok:true,revision:publishes});
        });
        return;
      }
      send(res, 404, {ok:false});
    });
    process.once('SIGTERM', () => server.close(() => process.exit(0)));
    server.listen(0, '127.0.0.1', () => process.stdout.write(String(server.address().port) + '\\n'));
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const port = Number(await readLine(child));
  return { child, port };
}

async function startPublishFailHealthHangServer(port, logPath) {
  const script = `
    const fs = require('node:fs');
    const http = require('node:http');
    const server = http.createServer((req) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      fs.appendFileSync(${JSON.stringify(logPath)}, url.pathname + '\\n');
      if (url.pathname === '/api/health') return;
      req.socket.destroy();
    });
    server.listen(${Number(port)}, '127.0.0.1', () => process.stdout.write('ready\\n'));
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(await readLine(child), 'ready');
  return child;
}

async function withServerLockSwapAtRetirement(lockPath, replacementPath, fn) {
  const originalUnlink = fs.unlinkSync;
  const originalRename = fs.renameSync;
  let swapped = false;
  const swap = (candidate) => {
    if (swapped || path.resolve(String(candidate)) !== path.resolve(lockPath)) return;
    swapped = true;
    originalRename(replacementPath, lockPath);
  };
  fs.unlinkSync = function unlinkWithSwap(candidate, ...args) {
    swap(candidate);
    return originalUnlink.call(fs, candidate, ...args);
  };
  fs.renameSync = function renameWithSwap(from, to, ...args) {
    swap(from);
    return originalRename.call(fs, from, to, ...args);
  };
  try {
    return await fn(() => swapped);
  } finally {
    fs.unlinkSync = originalUnlink;
    fs.renameSync = originalRename;
  }
}

async function withSecondServerLockBeforeRestore({
  lockPath,
  firstReplacementPath,
  secondRaw,
}, fn) {
  const originalUnlink = fs.unlinkSync;
  const originalRename = fs.renameSync;
  const originalLink = fs.linkSync;
  let firstSwapped = false;
  let secondInserted = false;
  let secondStat = null;
  let quarantinePath = null;
  const swapFirst = (candidate) => {
    if (firstSwapped || path.resolve(String(candidate)) !== path.resolve(lockPath)) return;
    firstSwapped = true;
    originalRename(firstReplacementPath, lockPath);
  };
  const insertSecondBeforeRestore = (from, to) => {
    if (
      secondInserted
      || path.resolve(String(to)) !== path.resolve(lockPath)
      || !path.basename(String(from)).startsWith('.lock.json.retired-')
    ) return;
    secondInserted = true;
    quarantinePath = String(from);
    fs.writeFileSync(lockPath, secondRaw, { flag: 'wx' });
    secondStat = fs.lstatSync(lockPath);
  };
  fs.unlinkSync = function unlinkWithFirstSwap(candidate, ...args) {
    swapFirst(candidate);
    return originalUnlink.call(fs, candidate, ...args);
  };
  fs.renameSync = function renameWithDoubleSwap(from, to, ...args) {
    swapFirst(from);
    insertSecondBeforeRestore(from, to);
    return originalRename.call(fs, from, to, ...args);
  };
  fs.linkSync = function linkWithSecondInsert(from, to, ...args) {
    insertSecondBeforeRestore(from, to);
    return originalLink.call(fs, from, to, ...args);
  };
  try {
    return await fn(() => ({
      firstSwapped,
      secondInserted,
      secondStat,
      quarantinePath,
    }));
  } finally {
    fs.unlinkSync = originalUnlink;
    fs.renameSync = originalRename;
    fs.linkSync = originalLink;
  }
}

function makeCurrentActorCanCheck(gameDir) {
  const statePath = path.join(gameDir, 'state.json');
  const state = readJson(statePath);
  const playerId = state.seats[state.hand.toActIdx].playerId;
  state.hand.currentBet = state.hand.bets[playerId] ?? 0;
  fs.writeFileSync(statePath, JSON.stringify(state));
}

function writeEmptyTrainingAuthority(gameDir, sessionToken, { schemaVersion }) {
  const trainingDir = path.join(gameDir, 'training');
  fs.mkdirSync(trainingDir, { recursive: true });
  fs.writeFileSync(path.join(trainingDir, 'evaluations.jsonl'), '');
  fs.writeFileSync(path.join(trainingDir, '.training-authority.json'), JSON.stringify({
    schemaVersion,
    gameEpoch: gameEpochOf(sessionToken),
    ownerSessionId: 'old-owner',
    items: {},
    publishQueue: {},
    ...(schemaVersion === 2 ? { pending: {}, annotationQueue: {}, solveTasks: {} } : {}),
  }));
}

function writeTestLoopLock(gameDir) {
  const dir = path.join(gameDir, 'loop.lock.d');
  const startTime = 'test-owned-lock';
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'pid'), `${process.pid}\n${startTime}`);
  const stat = fs.statSync(dir, { bigint: true });
  return { dir, pid: process.pid, startTime, dev: stat.dev, ino: stat.ino };
}

async function setupAiFirst(t, {
  adapter,
  ai = 1,
  stack = 100,
  loopOpts = {},
} = {}) {
  const gameDir = tmpGame();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: {
      port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES, ...loopOpts,
    },
  });
  t.after(() => loop.requestStop());
  await loop.bootstrap({ ai, stack });
  putAiFirst(gameDir);
  return { gameDir, loop };
}

function narrationItems(gameDir) {
  const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
  return (snapshot.log ?? []).filter((entry) => entry.type === 'narration');
}

async function runUntilUserBoundary(loop, gameDir) {
  const running = startRun(loop);
  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'user boundary was not reached');
  await stopRun(loop, running);
}

test('#195 S4: resolver receives lockRoot for store and legacy game dirs', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const lockDir = tmpGame();
  const seen = [];
  const adapter = makeAdapter();
  const resolver = resolverFor(adapter, (input) => { seen.push(input.lockRoot); });
  const loop = createGameLoop({ gameDir, lockDir, resolver, opts: { port: 0, waitMs: 0 } });
  t.after(() => loop.requestStop());
  await loop.bootstrap({ ai: 1, stack: 100 });
  assert.ok(seen.length >= 1);
  assert.ok(seen.every((root) => root === path.resolve(lockDir)));
  assert.notEqual(path.resolve(lockDir), path.resolve(gameDir));
});

test('#195 S4: player-sessions bind runtimeHomeId on create and reuse', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const adapter = makeAdapter();
  adapter.runtimeHomeId = 'home-A';
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0, waitMs: 0 } });
  t.after(() => loop.requestStop());
  await loop.bootstrap({ ai: 1, stack: 100 });
  const created = readJson(path.join(gameDir, '.player-sessions.json'));
  assert.equal(created.p1.runtimeHomeId, 'home-A');
  await loop.requestStop();

  const same = makeAdapter();
  same.runtimeHomeId = 'home-A';
  const resumeSame = createGameLoop({ gameDir, resolver: resolverFor(same), opts: { port: 0, waitMs: 0 } });
  t.after(() => resumeSame.requestStop());
  await resumeSame.resume();
  assert.equal(same.calls.length, 0, 'matching runtimeHomeId should reuse');
  assert.equal(readJson(path.join(gameDir, '.player-sessions.json')).p1.runtimeHomeId, 'home-A');
  await resumeSame.requestStop();

  const other = makeAdapter();
  other.runtimeHomeId = 'home-B';
  const resumeOther = createGameLoop({ gameDir, resolver: resolverFor(other), opts: { port: 0, waitMs: 0 } });
  t.after(() => resumeOther.requestStop());
  await resumeOther.resume();
  assert.equal(other.calls.length, 1, 'changed runtimeHomeId should recreate');
  assert.equal(readJson(path.join(gameDir, '.player-sessions.json')).p1.runtimeHomeId, 'home-B');
});

test('bootstrap owns lock before init, writes initial state before resolver, then starts a healthy child server and warms players in parallel', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const focusSource = path.join(os.tmpdir(), `holdem-focus-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(focusSource, JSON.stringify({ focus: 'river bluff-catch' }));
  const adapter = makeAdapter({ delayMs: 60 });
  let canaryAbsPath = null;
  const resolver = resolverFor(adapter, ({ need, canaryAbsPath: canary }) => {
    assert.equal(need, 'player+upper');
    assert.equal(path.isAbsolute(canary), true);
    assert.equal(path.dirname(canary), gameDir);
    assert.equal(fs.existsSync(canary), true);
    canaryAbsPath = canary;

    assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d', 'pid')), true);
    assert.equal(fs.existsSync(path.join(gameDir, 'state.json')), true, 'init must precede resolver');
    assert.equal(fs.existsSync(path.join(gameDir, 'loop.log')), true);
    assert.equal(fs.existsSync(path.join(gameDir, 'lock.json')), false, 'server must follow resolver');
    assert.equal(fs.existsSync(path.join(gameDir, '.practice-focus.json')), false);
    const initial = readJson(path.join(gameDir, 'loop-state.json'));
    assert.equal(initial.phase, 'bootstrap');
    assert.match(initial.sessionToken, /^[0-9a-f]{32}$/);
    assert.equal(initial.gameEpoch, gameEpochOf(initial.sessionToken));
    assert.match(initial.ownerSessionId, /^[0-9a-f-]{36}$/);
    assert.deepEqual(initial.notices, []);
    assert.deepEqual(initial.metrics, []);
  });
  const loop = createGameLoop({ gameDir, resolver, opts: { port: 0, waitMs: 0 } });
  t.after(async () => {
    await loop.requestStop();
    try { fs.unlinkSync(focusSource); } catch { /* already gone */ }
  });

  await loop.bootstrap({
    ai: 3,
    stack: 700,
    levelEvery: 2,
    blinds: '10/20',
    force: false,
    practiceFocusFile: focusSource,
  });

  assert.equal(fs.existsSync(canaryAbsPath), false, 'resolver canary must always be removed');
  const engine = readJson(path.join(gameDir, 'state.json'));
  assert.deepEqual(engine.config, {
    opponentRuntime: 'llm',
    aiCount: 3,
    startStack: 700,
    blinds0: [10, 20],
    levelEvery: 2,
    showdownPolicy: 'standard',
    replayReveal: 'showdown',
  });
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  const lock = readJson(path.join(gameDir, 'lock.json'));
  assert.equal(state.phase, 'playing');
  assert.equal(state.port > 0, true);
  assert.equal(state.port, lock.port, 'loop state must use the actual bound port');
  assert.equal(Number.isInteger(lock.serverPid), true);
  assert.notEqual(lock.serverPid, process.pid, 'server must be a child process');
  assert.deepEqual(await (await fetch(`http://127.0.0.1:${state.port}/api/health`)).json(), { ok: true });
  assert.deepEqual(readJson(path.join(gameDir, '.practice-focus.json')), { focus: 'river bluff-catch' });
  assert.equal(adapter.calls.length, 3);
  assert.equal(adapter.maxInFlight, 3, 'warmups must overlap rather than run serially');
  const personas = new Map(readJson(path.join(gameDir, 'players.json'))
    .map((persona) => [persona.playerId, persona]));
  assert.equal(adapter.calls.every((call) => call.prompt.includes(personas.get(call.playerId).name)), true);
  assert.deepEqual(readJson(path.join(gameDir, '.player-sessions.json')), {
    p1: { runtime: 'fake', sessionId: 'session-p1', createdAt: state.startedAt, runtimeHomeId: null },
    p2: { runtime: 'fake', sessionId: 'session-p2', createdAt: state.startedAt, runtimeHomeId: null },
    p3: { runtime: 'fake', sessionId: 'session-p3', createdAt: state.startedAt, runtimeHomeId: null },
  });
  await runUntilUserBoundary(loop, gameDir);

  await loop.requestStop();
  await waitUntilDead(lock.serverPid);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
  assert.equal(adapter.disposed, 1);
});

test('bootstrap auto-select ignores a symlink practice-focus and records a notice', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'symlink fixtures require POSIX privilege semantics')) return;
  const gameDir = tmpGame();
  const storeDir = tmpGame();
  const training = path.join(storeDir, '.training');
  fs.mkdirSync(training, { recursive: true });
  const outside = path.join(storeDir, 'pwned.json');
  fs.writeFileSync(outside, JSON.stringify({
    schemaVersion: 1,
    leaks: [],
    focus: 'PWNED_FOCUS',
  }));
  fs.symlinkSync(outside, path.join(training, 'practice-focus.json'));
  const adapter = makeAdapter();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, storeDir },
  });
  t.after(async () => {
    await loop.requestStop();
  });
  await loop.bootstrap({ ai: 1, stack: 100 });
  assert.equal(fs.existsSync(path.join(gameDir, '.practice-focus.json')), false);
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(
    (state.notices ?? []).some((notice) => String(notice).includes('UNSAFE_PATH')),
    true,
    JSON.stringify(state.notices),
  );
});

test('bootstrap summarizes historical skips once and logs identities on repeated boots', { timeout: 15_000 * WIN32_SCALE }, async (t) => {
  const storeDir = tmpGame();
  const histories = ['playing', 'review_generated', 'aborted'];
  const authorityBytes = JSON.stringify({ schemaVersion: 1, fixture: true });
  const dirs = histories.map((phase, index) => {
    const dir = path.join(storeDir, '.session-store', 'sessions', `history-${index}`);
    fs.mkdirSync(path.join(dir, 'training'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'loop-state.json'), JSON.stringify({ phase }));
    fs.writeFileSync(path.join(dir, 'training', '.training-authority.json'), authorityBytes);
    return dir;
  });
  for (let boot = 0; boot < 2; boot += 1) {
    const gameDir = tmpGame();
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()),
      opts: { port: 0, waitMs: 0, storeDir } });
    t.after(() => loop.requestStop().catch(() => {}));
    const state = await loop.bootstrap({ ai: 1, stack: 100 });
    assert.equal(state.notices.filter((notice) => notice.includes('SESSION_NOT_TERMINAL')).length, 1);
    const details = readLoopLog(gameDir).filter((row) => row.event === 'profile-sweep-skipped');
    assert.deepEqual(details.map(({ gameId, phase }) => ({ gameId, phase })),
      histories.map((phase, index) => ({ gameId: `history-${index}`, phase })));
    for (const dir of dirs) assert.equal(fs.readFileSync(path.join(dir, 'training', '.training-authority.json'), 'utf8'), authorityBytes);
    await loop.requestStop();
  }
});

test('bootstrap reports one aggregate notice and log event when terminal sweep consumers fail', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const storeDir = tmpGame();
  const terminalDir = path.join(
    storeDir,
    '.session-store',
    'sessions',
    '11111111-1111-4111-8111-111111111111',
  );
  fs.mkdirSync(path.join(terminalDir, 'training'), { recursive: true });
  fs.writeFileSync(path.join(terminalDir, 'loop-state.json'), JSON.stringify({ phase: 'done' }));
  const terminalEpoch = 'ab'.repeat(32);
  const evaluation = (decisionId, handClass) => ({
    schemaVersion: 1,
    evaluationId: evaluationIdOf({
      gameEpoch: terminalEpoch,
      decisionId,
      providerId: 'local-preflop-baseline',
      providerVersion: '1.0.0',
    }),
    decisionId,
    status: 'supported',
    street: 'preflop',
    spotKey: '6max-100bb-btn-rfi-unopened',
    handClass,
    recommended: [{ action: 'raise', sizeBb: 2.5, frequency: 1, evBb: null }],
    chosen: { action: 'raise', sizeBb: 2.5, frequency: 1, evBb: null },
    bestEvBb: null,
    evLossBb: null,
    grade: 'preferred',
    forced: false,
    source: { id: 'local-preflop-baseline', version: '1.0.0' },
  });
  const bad = evaluation('d-1-preflop-0', 'AA');
  const good = evaluation('d-2-preflop-0', 'KQo');
  const tc = createTrainingControl({ storeDir });
  await tc.acceptEvaluations(terminalDir, {
    gameEpoch: terminalEpoch,
    owner: 'terminal-owner',
    handNo: 2,
    evaluations: [bad, good],
  });
  const badSummary = tc.loadAuthority(terminalDir).items[bad.evaluationId].summary;
  await createProfileStore(storeDir).apply({ ...badSummary, payloadSha256: 'cd'.repeat(32) });

  const gameDir = tmpGame();
  const adapter = makeAdapter();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, trainingEnabled: true, storeDir },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  const state = await loop.bootstrap({ ai: 1, stack: 100 });
  const failureNotices = state.notices.filter((notice) => notice === 'profile sweep consumer 실패: 1건');
  const failureEvents = readLoopLog(gameDir)
    .filter((entry) => entry.event === 'profile-sweep-consume-failed');
  const authority = tc.loadAuthority(terminalDir);

  assert.equal(state.phase, 'playing');
  assert.equal(failureNotices.length, 1);
  assert.deepEqual(failureEvents.map(({ failed }) => failed), [1]);
  assert.equal(authority.items[bad.evaluationId].consumers.profiled, false);
  assert.equal(authority.items[good.evaluationId].consumers.profiled, true);
});

test('bootstrap auto-select rejects an oversized practice-focus', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const storeDir = tmpGame();
  const training = path.join(storeDir, '.training');
  fs.mkdirSync(training, { recursive: true });
  fs.writeFileSync(path.join(training, 'practice-focus.json'), JSON.stringify({
    schemaVersion: 1,
    leaks: [],
    focus: 'x'.repeat(5000),
  }));
  const adapter = makeAdapter();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, storeDir },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
  });
  await assert.rejects(() => loop.bootstrap({ ai: 1, stack: 100 }), { code: 'TOO_LARGE' });
  assert.equal(fs.existsSync(path.join(gameDir, '.practice-focus.json')), false);
});

test('bootstrap auto-select rejects a practice-focus schema mismatch', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const storeDir = tmpGame();
  const training = path.join(storeDir, '.training');
  fs.mkdirSync(training, { recursive: true });
  fs.writeFileSync(path.join(training, 'practice-focus.json'), JSON.stringify({
    focus: 'x',
    extra: true,
  }));
  const adapter = makeAdapter();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, storeDir },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
  });
  await assert.rejects(() => loop.bootstrap({ ai: 1, stack: 100 }), { code: 'BAD_PRACTICE_FOCUS' });
  assert.equal(fs.existsSync(path.join(gameDir, '.practice-focus.json')), false);
});

test('requestStop holds the loop lock until an in-flight resolver settles and disposes every registered adapter', { timeout: 10_000 * WIN32_SCALE }, async () => {
  const gameDir = tmpGame();
  let resolverEntered;
  const entered = new Promise((resolve) => { resolverEntered = resolve; });
  let settleResolver;
  let disposed = 0;
  const adapter = {
    kind: 'fake',
    watchdog: { t1Ms: 10, t2Ms: 10 },
    async warmup({ playerId }) { return { sessionId: `s-${playerId}`, raw: 'ready' }; },
    async decide() { return { raw: '{}' }; },
    async dispose() { disposed += 1; },
  };
  const loop = createGameLoop({
    gameDir,
    resolver: ({ registerAdapter }) => {
      registerAdapter?.(adapter);
      resolverEntered();
      return new Promise((resolve) => {
        settleResolver = () => resolve({ player: adapter, upper: adapter, notices: [] });
      });
    },
    opts: { port: 0, waitMs: 0 },
  });
  const bootstrapping = loop.bootstrap({ ai: 1, stack: 100 });
  bootstrapping.catch(() => {});
  await entered;

  const stopping = loop.requestStop();
  await new Promise((resolve) => setTimeout(resolve, 50));
  const lockHeldWhileResolverPending = fs.existsSync(path.join(gameDir, 'loop.lock.d'));
  settleResolver();
  await assert.rejects(bootstrapping, (error) => error.code === 'STOPPING');
  await stopping;

  assert.equal(lockHeldWhileResolverPending, true, 'requestStop released ownership before resolver settlement');
  assert.equal(disposed, 1, 'resolver-created adapter was not disposed exactly once');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'lock.json')), false, 'server spawned after stopRequested');
});

test('bootstrap records NO_PLAYER_RUNTIME, removes the canary, and releases ownership without starting a server', async () => {
  const gameDir = tmpGame();
  let canaryAbsPath;
  const loop = createGameLoop({
    gameDir,
    resolver: async ({ need, canaryAbsPath: canary }) => {
      assert.equal(need, 'player+upper');
      assert.equal(fs.existsSync(canary), true);
      canaryAbsPath = canary;
      return { player: null, upper: null, notices: ['none eligible'] };
    },
    opts: { port: 0 },
  });

  await assert.rejects(
    loop.bootstrap({ ai: 2 }),
    (error) => error.code === 'NO_PLAYER_RUNTIME',
  );
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.phase, 'bootstrap');
  assert.deepEqual(state.halt, {
    code: 'NO_PLAYER_RUNTIME',
    message: '적격 플레이어 런타임이 없습니다.',
  });
  // 레거시 --game-dir는 training이 꺼졌다는 notice를 함께 남긴다(P2-2 항목 2).
  assert.equal(state.notices[0], 'none eligible');
  assert.ok(state.notices.some((notice) => /--store-dir/.test(notice)));
  assert.equal(fs.existsSync(canaryAbsPath), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'lock.json')), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
  await loop.requestStop();
});

test('warmup failure waits for every sibling to settle before adapter cleanup and bootstrap rejection', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const completed = [];
  let inFlight = 0;
  let disposedAfter = null;
  const adapter = {
    kind: 'fake',
    watchdog: { t1Ms: 25, t2Ms: 15 },
    async warmup({ playerId }) {
      inFlight += 1;
      try {
        if (playerId === 'p1') throw Object.assign(new Error('warmup failed'), { code: 'WARMUP_FAILED' });
        await new Promise((resolve) => setTimeout(resolve, 120));
        completed.push(playerId);
        return { sessionId: `session-${playerId}`, raw: 'ready' };
      } finally {
        inFlight -= 1;
      }
    },
    async dispose() { disposedAfter = [...completed]; },
  };
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0 } });
  t.after(() => loop.requestStop());

  const started = Date.now();
  await assert.rejects(loop.bootstrap({ ai: 3 }), (error) => error.code === 'WARMUP_FAILED');
  assert.equal(Date.now() - started >= 100, true, 'bootstrap rejected before delayed siblings settled');
  assert.deepEqual(completed.sort(), ['p2', 'p3']);
  assert.equal(inFlight, 0);
  assert.deepEqual(disposedAfter.sort(), ['p2', 'p3']);
  assert.equal(fs.existsSync(path.join(gameDir, '.player-sessions.json')), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('fresh warmup returning an argv-unsafe session ID rejects with INVALID_SESSION_ID before persistence', async (t) => {
  const gameDir = tmpGame();
  const adapter = {
    kind: 'fake',
    watchdog: { t1Ms: 25, t2Ms: 15 },
    async warmup() { return { sessionId: '--evil', raw: 'ready' }; },
    async dispose() {},
  };
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0 } });
  t.after(() => loop.requestStop());

  await assert.rejects(loop.bootstrap({ ai: 2 }), (error) => error.code === 'INVALID_SESSION_ID');
  assert.equal(fs.existsSync(path.join(gameDir, '.player-sessions.json')), false);
});

test('a live owner rejects a second bootstrap and resume without re-running init', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const adapter = makeAdapter();
  const first = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0 } });
  t.after(() => first.requestStop());
  await first.bootstrap({ ai: 1 });
  const before = fs.readFileSync(path.join(gameDir, 'state.json'));

  const second = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0 } });
  await assert.rejects(second.bootstrap({ ai: 1 }), (error) => error.code === 'ACTIVE_GAME');
  await assert.rejects(second.resume(), (error) => error.code === 'LOCKED');
  assert.deepEqual(fs.readFileSync(path.join(gameDir, 'state.json')), before);
  await second.requestStop();
});

test('partial or unknown loop ownership fails closed before destructive init or resolver work', async () => {
  const gameDir = tmpGame();
  fs.mkdirSync(path.join(gameDir, 'loop.lock.d'));
  let resolverCalls = 0;
  const loop = createGameLoop({
    gameDir,
    resolver: async () => { resolverCalls += 1; return { player: null, upper: null, notices: [] }; },
  });

  await assert.rejects(loop.bootstrap({ ai: 2 }), (error) => error.code === 'LOOP_LOCK_UNKNOWN');
  await assert.rejects(loop.resume(), (error) => error.code === 'LOOP_LOCK_UNKNOWN');
  assert.equal(resolverCalls, 0);
  assert.equal(fs.existsSync(path.join(gameDir, 'state.json')), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true, 'unknown lock must not be reclaimed');
});

test('an old-looking pid-less loop lock is still unknown and is never reclaimed by bootstrap', async () => {
  const gameDir = tmpGame();
  const lockDir = path.join(gameDir, 'loop.lock.d');
  fs.mkdirSync(lockDir);
  const old = new Date(Date.now() - 60_000);
  fs.utimesSync(lockDir, old, old);
  const loop = createGameLoop({
    gameDir,
    resolver: async () => assert.fail('resolver must not run'),
  });

  await assert.rejects(loop.bootstrap({ ai: 2 }), (error) => error.code === 'LOOP_LOCK_UNKNOWN');
  assert.equal(fs.existsSync(lockDir), true);
  assert.equal(fs.existsSync(path.join(gameDir, 'state.json')), false);
});

test('two bootstrap processes racing on one game directory produce exactly one owner', { timeout: 25_000 }, async (t) => {
  if (skipOnWin32(t, 'owned-lock mkdir race is POSIX directory-mkdir atomic')) return;
  const gameDir = tmpGame();
  const workers = [spawnBootstrapWorker(gameDir), spawnBootstrapWorker(gameDir)];
  t.after(() => Promise.all(workers.map((child) => terminateIfAlive(child))));

  const results = await Promise.all(workers.map(async (child) => JSON.parse(await readLine(child, 10_000))));
  assert.equal(results.filter((result) => result.ok).length, 1);
  assert.equal(results.filter((result) => !result.ok).length, 1);
  assert.equal(
    ['ACTIVE_GAME', 'LOCKED', 'LOOP_LOCK_UNKNOWN'].includes(results.find((result) => !result.ok).code),
    true,
    JSON.stringify(results),
  );
  const winner = workers[results.findIndex((result) => result.ok)];
  assert.equal(
    Number(fs.readFileSync(path.join(gameDir, 'loop.lock.d', 'pid'), 'utf8').split('\n')[0]),
    winner.pid,
  );
  winner.kill('SIGTERM');
  await waitUntilDead(winner.pid, 8_000);
  await waitFor(
    () => !fs.existsSync(path.join(gameDir, 'loop.lock.d')),
    'winner did not release loop.lock.d after exit',
    8_000,
  );
});

test('a positively dead loop lock is reclaimed before bootstrap without force', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const deadOwner = await startOwnedLoopHolder(gameDir);
  const recorded = fs.readFileSync(path.join(gameDir, 'loop.lock.d', 'pid'), 'utf8');
  deadOwner.kill('SIGKILL');
  await waitUntilDead(deadOwner.pid);
  assert.match(recorded, new RegExp(`^${deadOwner.pid}\\n`));

  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0 },
  });
  t.after(() => loop.requestStop());
  await loop.bootstrap({ ai: 1 });
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).phase, 'playing');
  assert.notEqual(fs.readFileSync(path.join(gameDir, 'loop.lock.d', 'pid'), 'utf8'), recorded);
});

test('IDENTITY_UNAVAILABLE is surfaced distinctly and leaves no partial lock', { concurrency: false }, async () => {
  const gameDir = tmpGame();
  const loop = createGameLoop({
    gameDir,
    resolver: async () => assert.fail('resolver must not run'),
    opts: { processStartTime: () => null },
  });
  await assert.rejects(loop.bootstrap({ ai: 2 }), (error) => error.code === 'IDENTITY_UNAVAILABLE');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'state.json')), false);
});

test('resume rejects missing or mismatched loop-state identity before resolver, server, or log work', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const cases = [
    ['missing-sessionToken', (state) => { delete state.sessionToken; }],
    ['mismatched-sessionToken', (state) => { state.sessionToken = 'different-session-token'; }],
    ['missing-gameEpoch', (state) => { delete state.gameEpoch; }],
    ['noncanonical-gameEpoch', (state, token) => { state.gameEpoch = token; }],
  ];
  for (const [name, mutate] of cases) {
    await t.test(name, async (st) => {
      const gameDir = tmpGame();
      const init = await initGame(gameDir);
      const state = writeLoopStateFixture(gameDir, init.sessionToken);
      mutate(state, init.sessionToken);
      fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify(state));
      const engineBefore = fs.readFileSync(path.join(gameDir, 'state.json'));
      let resolverCalls = 0;
      const loop = createGameLoop({
        gameDir,
        resolver: async () => {
          resolverCalls += 1;
          return resolverFor(makeAdapter())();
        },
        opts: { port: 0 },
      });
      st.after(() => loop.requestStop().catch(() => {}));

      await assert.rejects(
        loop.resume(),
        (error) => error.code === 'LOOP_STATE_IDENTITY_MISMATCH',
      );

      assert.equal(resolverCalls, 0);
      assert.equal(fs.existsSync(path.join(gameDir, 'lock.json')), false);
      assert.equal(fs.existsSync(path.join(gameDir, 'loop.log')), false);
      assert.deepEqual(fs.readFileSync(path.join(gameDir, 'state.json')), engineBefore);
      assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
    });
  }
});

test('Q2a resume migrates authority before the first reader and completes profile readiness in the same run', { timeout: 30_000 }, async (t) => {
  const cases = [
    { name: 'v1', schemaVersion: 1, expectedMarker: 'complete' },
    { name: 'native-v2', schemaVersion: 2, expectedMarker: null },
    { name: 'authority-absent', schemaVersion: null, expectedMarker: null },
  ];
  for (const variant of cases) {
    await t.test(variant.name, async (st) => {
      const storeDir = tmpGame();
      const prepared = prepareSession(storeDir);
      const initialized = await initGame(prepared.stagingDir);
      fs.renameSync(prepared.stagingDir, prepared.sessionDir);
      const gameDir = prepared.sessionDir;
      writeLoopStateFixture(gameDir, initialized.sessionToken, { phase: 'bootstrap' });
      if (variant.schemaVersion !== null) {
        writeEmptyTrainingAuthority(gameDir, initialized.sessionToken, variant);
      }
      const initialLockHandle = writeTestLoopLock(gameDir);
      const loop = createGameLoop({
        gameDir,
        initialLockHandle,
        resolver: async () => {
          const error = new Error('stop after the migration boundary');
          error.code = 'STOP_AFTER_MIGRATION';
          throw error;
        },
        opts: { port: 0, waitMs: 0, storeDir },
      });
      st.after(() => loop.requestStop().catch(() => {}));

      await assert.rejects(
        loop.resume({ skipLock: true }),
        { code: 'STOP_AFTER_MIGRATION' },
      );

      const markerFile = path.join(gameDir, 'training', '.migration-v2.json');
      if (variant.expectedMarker === null) {
        assert.equal(fs.existsSync(markerFile), false);
      } else {
        assert.equal(readJson(markerFile).status, variant.expectedMarker);
        assert.equal(readJson(path.join(gameDir, 'training', '.training-authority.json')).schemaVersion, 2);
      }
    });
  }
});

test('Q2a resume exposes permanent migration corruption as a durable halt without starting readers', async (t) => {
  const storeDir = tmpGame();
  const prepared = prepareSession(storeDir);
  const initialized = await initGame(prepared.stagingDir);
  fs.renameSync(prepared.stagingDir, prepared.sessionDir);
  const gameDir = prepared.sessionDir;
  writeLoopStateFixture(gameDir, initialized.sessionToken, { phase: 'bootstrap' });
  writeEmptyTrainingAuthority(gameDir, initialized.sessionToken, { schemaVersion: 2 });
  fs.writeFileSync(
    path.join(gameDir, 'training', '.migration-v2.json'),
    JSON.stringify({ status: 'in-progress' }),
  );
  const initialLockHandle = writeTestLoopLock(gameDir);
  let resolverCalls = 0;
  const loop = createGameLoop({
    gameDir,
    initialLockHandle,
    resolver: async () => { resolverCalls += 1; return { player: null, upper: null, notices: [] }; },
    opts: { port: 0, waitMs: 0, storeDir },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  const halted = await loop.resume({ skipLock: true });

  assert.equal(halted.halt.code, 'TRAINING_MIGRATION_CORRUPT');
  assert.equal(resolverCalls, 0);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true);
  assert.equal(halted.notices.some((notice) => /TRAINING_MIGRATION_CORRUPT/.test(notice)), true);
});

test('Q2a resume clears any repaired halt by training-migration source, not a code allowlist', async (t) => {
  const storeDir = tmpGame();
  const prepared = prepareSession(storeDir);
  const initialized = await initGame(prepared.stagingDir);
  fs.renameSync(prepared.stagingDir, prepared.sessionDir);
  const gameDir = prepared.sessionDir;
  writeLoopStateFixture(gameDir, initialized.sessionToken, {
    phase: 'bootstrap',
    halt: { code: 'UNSAFE_PATH', message: 'old migration failure', source: 'training-migration' },
  });
  writeEmptyTrainingAuthority(gameDir, initialized.sessionToken, { schemaVersion: 2 });
  const initialLockHandle = writeTestLoopLock(gameDir);
  const loop = createGameLoop({
    gameDir,
    initialLockHandle,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0, storeDir },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  const resumed = await loop.resume({ skipLock: true });

  assert.equal(resumed.phase, 'playing');
  assert.equal(resumed.halt, undefined);
});

test('resume from bootstrap never calls init, preserves engine files, and completes server plus warmup', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  const originalState = fs.readFileSync(path.join(gameDir, 'state.json'));
  const sentinel = path.join(gameDir, 'must-survive-resume.txt');
  fs.writeFileSync(sentinel, 'keep');
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap',
    sessionToken: init.sessionToken,
    gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: '00000000-0000-4000-8000-000000000000',
    startedAt: '2026-08-30T00:00:00.000Z',
    notices: [],
    metrics: [],
  }));
  const adapter = makeAdapter();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0 } });
  t.after(() => loop.requestStop());

  await loop.resume();
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.phase, 'playing');
  assert.equal(state.sessionToken, init.sessionToken);
  assert.notEqual(state.ownerSessionId, '00000000-0000-4000-8000-000000000000');
  assert.deepEqual(fs.readFileSync(path.join(gameDir, 'state.json')), originalState);
  assert.equal(fs.readFileSync(sentinel, 'utf8'), 'keep');
  assert.equal(adapter.calls.length, 2);
  assert.equal(state.port > 0, true);
});

test('playing resume reuses every valid matching player session without warmup', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  putAiFirst(gameDir);
  const state = writeLoopStateFixture(gameDir, init.sessionToken);
  const sessions = {
    p1: { runtime: 'fake', sessionId: 'persisted-p1', createdAt: '2026-08-29T01:00:00.000Z' },
    p2: { runtime: 'fake', sessionId: 'persisted-p2', createdAt: '2026-08-29T01:00:00.000Z' },
  };
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify(sessions));
  const adapter = makeAdapter();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0, waitMs: 0 } });
  t.after(() => loop.requestStop());

  const resumed = await loop.resume();

  assert.equal(resumed.phase, 'playing');
  assert.equal(adapter.calls.length, 0, 'valid sessions were unnecessarily recreated');
  assert.deepEqual(readJson(path.join(gameDir, '.player-sessions.json')), {
    p1: { ...sessions.p1, runtimeHomeId: null },
    p2: { ...sessions.p2, runtimeHomeId: null },
  });
  await runUntilUserBoundary(loop, gameDir);
  assert.equal(adapter.decideCalls[0].sessionId, 'persisted-p1');
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).startedAt, state.startedAt);
});

test('playing resume recreates only missing, corrupt, runtime-mismatched, or argv-unsafe session entries', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  const state = writeLoopStateFixture(gameDir, init.sessionToken);
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'persisted-p1', createdAt: '2026-08-29T01:00:00.000Z' },
    p2: { runtime: 'fake', sessionId: '--evil', createdAt: state.startedAt },
    ghost: { runtime: 'fake', sessionId: 'ghost', createdAt: state.startedAt },
  }));
  const adapter = makeAdapter();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0 } });
  t.after(() => loop.requestStop());

  await loop.resume();

  assert.deepEqual(adapter.calls.map((call) => call.playerId), ['p2']);
  assert.deepEqual(readJson(path.join(gameDir, '.player-sessions.json')), {
    p1: { runtime: 'fake', sessionId: 'persisted-p1', createdAt: '2026-08-29T01:00:00.000Z', runtimeHomeId: null },
    p2: { runtime: 'fake', sessionId: 'session-p2', createdAt: state.startedAt, runtimeHomeId: null },
  });
});

test('a remotely rejected restored session recreates only that player once, persists it, and retries without overlap', { timeout: 15_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  putAiFirst(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken);
  const oldCreatedAt = '2026-08-29T01:00:00.000Z';
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'expired-p1', createdAt: oldCreatedAt },
    p2: { runtime: 'fake', sessionId: 'persisted-p2', createdAt: oldCreatedAt },
  }));
  let active = 0;
  let maxActive = 0;
  let clockMs = 0;
  const adapter = makeAdapter({
    onDecide: async ({ sessionId, message }) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        clockMs += 10;
        if (sessionId === 'expired-p1') {
          const error = new Error('remote session expired');
          error.code = 'CLI_FAILED';
          throw error;
        }
        return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
      } finally {
        active -= 1;
      }
    },
  });
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, monotonicNow: () => clockMs } });
  t.after(() => loop.requestStop());
  await loop.resume();

  await runUntilUserBoundary(loop, gameDir);

  assert.deepEqual(adapter.calls.map((call) => call.playerId), ['p1'], 'valid p2 was unnecessarily recreated');
  assert.equal(adapter.calls[0].timeoutMs > 0 && adapter.calls[0].timeoutMs <= 300000, true);
  assert.deepEqual(
    adapter.decideCalls.filter((call) => call.playerId === 'p1').map((call) => call.sessionId),
    ['expired-p1', 'session-p1'],
  );
  assert.equal(adapter.decideCalls[1].timeoutMs > 0 && adapter.decideCalls[1].timeoutMs < 300000, true);
  assert.ok(adapter.decideCalls[1].timeoutMs < adapter.decideCalls[0].timeoutMs, 'repair must consume the same hard budget');
  assert.equal(maxActive, 1, 'old and repaired session calls overlapped');
  const sessions = readJson(path.join(gameDir, '.player-sessions.json'));
  assert.equal(sessions.p1.runtime, 'fake');
  assert.equal(sessions.p1.sessionId, 'session-p1');
  assert.notEqual(sessions.p1.createdAt, oldCreatedAt);
  assert.deepEqual(sessions.p2, { runtime: 'fake', sessionId: 'persisted-p2', createdAt: oldCreatedAt, runtimeHomeId: null });
  const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics
    .find((entry) => entry.playerId === 'p1');
  assert.equal(metric.outcome, 'retried_accepted');
  assert.equal(metric.sessionRepaired, true);
});

test('a repaired fresh session is never recreated again and failures preserve the decision', { timeout: 15_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'init', '--ai', '1', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  putAiFirst(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken);
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'expired-p1', createdAt: '2026-08-29T01:00:00.000Z' },
  }));
  let active = 0;
  let maxActive = 0;
  const adapter = makeAdapter({
    onDecide: async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const error = new Error('session call rejected');
        error.code = 'CLI_FAILED';
        throw error;
      } finally {
        active -= 1;
      }
    },
  });
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, watchdog: { t1Ms: 50, t2Ms: 50 }, monotonicNow: () => 0 },
  });
  t.after(() => loop.requestStop());
  await loop.resume();

  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });

  assert.deepEqual(adapter.calls.map((call) => call.playerId), ['p1']);
  assert.deepEqual(adapter.decideCalls.map((call) => call.sessionId), [
    'expired-p1', 'session-p1',
  ]);
  assert.equal(adapter.decideCalls.length, 2, 'fresh session failure entered an unbounded recreate loop');
  assert.equal(maxActive, 1);
  const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  assert.equal(pending.status, 'recovery_required');
  assert.equal(pending.sessionRepaired, true);
});

for (const { elapsedMs, exhausted, label } of [
  { elapsedMs: 0, exhausted: false, label: 'RUNTIME_CLOSED preserves an unresolved decision' },
  { elapsedMs: 50, exhausted: true, label: 'is skipped when the decision budget is exhausted' },
  { elapsedMs: 43, exhausted: false, label: 'runs with exactly seven milliseconds remaining' },
  { elapsedMs: 44, exhausted: true, label: 'is skipped with six milliseconds remaining' },
]) test(`restored-session repair ${label}`, { timeout: 15_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  putAiFirst(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken);
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'expired-p1', createdAt: '2026-08-29T01:00:00.000Z' },
    p2: { runtime: 'fake', sessionId: 'persisted-p2', createdAt: '2026-08-29T01:00:00.000Z' },
  }));
  let clockMs = 0;
  let engineAtDecision;
  const adapter = makeAdapter({
    onDecide: async () => {
      engineAtDecision = fs.readFileSync(path.join(gameDir, 'state.json'), 'utf8');
      clockMs = elapsedMs;
      throw Object.assign(new Error('remote session expired'), { code: 'CLI_FAILED' });
    },
  });
  adapter.warmup = async (input) => {
    adapter.calls.push(input);
    throw Object.assign(new Error('runtime closed during repair'), { code: 'RUNTIME_CLOSED' });
  };
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    // This fixture tests repair semantics, not host disk/scheduler latency.
    // Keep the 50ms budget and explicitly select remaining/exhausted time;
    // real-clock soft/hard deadline behavior is covered by real-child tests.
    opts: { port: 0, waitMs: 0, watchdog: { t1Ms: 50, t2Ms: 50 }, monotonicNow: () => clockMs },
  });
  t.after(() => loop.requestStop());
  await loop.resume();

  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });

  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.pendingDecision.status, 'recovery_required');
  assert.equal(state.pendingDecision.code, exhausted ? 'CLI_FAILED' : 'RUNTIME_CLOSED');
  assert.equal(state.pendingDecision.sessionRepaired, false);
  assert.equal(state.pendingDecision.elapsedMs, elapsedMs);
  assert.equal(adapter.decideCalls.length, 1);
  assert.equal(adapter.calls.length, exhausted ? 0 : 1);
  assert.equal(fs.readFileSync(path.join(gameDir, 'state.json'), 'utf8'), engineAtDecision);
  assert.equal(readLoopLog(gameDir).some((row) => (
    row.event === 'player-session-repair-failed' && row.code === 'RUNTIME_CLOSED'
  )), !exhausted);
});

test('playing resume without a server lock restarts on the persisted actual port', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const original = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await original.bootstrap({ ai: 1, stack: 100 });
  const persistedPort = readJson(path.join(gameDir, 'loop-state.json')).port;
  await original.requestStop();
  fs.rmSync(path.join(gameDir, 'lock.json'), { force: true });
  assert.equal(fs.existsSync(path.join(gameDir, 'lock.json')), false);

  const resumed = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  t.after(() => resumed.requestStop());
  await resumed.resume();

  assert.equal(readJson(path.join(gameDir, 'lock.json')).port, persistedPort);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).port, persistedPort);
});

// #320: the engine deals its first button at random, so this test took one of three paths to the user
// boundary — 4 to 15 real children (0 to 3 AI decisions) — under a 10 s guard the platform scale never
// reached; the long path timed out on Windows. The button is fixed (seats user, p1, p2: one AI decision
// before the user acts) and the guard follows the rule of its peers below.
test('successful player probes clear a stale NO_PLAYER_RUNTIME halt at resume boundary', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  const statePath = path.join(gameDir, 'state.json');
  const engine = readJson(statePath);
  assert.deepEqual(engine.seats.map((seat) => seat.playerId), ['user', 'p1', 'p2']);
  fs.writeFileSync(statePath, JSON.stringify({ ...engine, button: 1 }));
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'bootstrap',
    halt: { code: 'NO_PLAYER_RUNTIME', message: 'old runtime failure' },
  });
  const adapter = makeAdapter();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0, waitMs: 0 } });
  t.after(() => loop.requestStop());

  const resumed = await loop.resume();

  assert.equal(resumed.phase, 'playing');
  assert.equal(Object.hasOwn(resumed, 'halt'), false);
  await runUntilUserBoundary(loop, gameDir);
  assert.equal(adapter.decideCalls.length, 1, 'one AI decision before the user acts');
});

// This is a recovery/cleanup contract, not a latency assertion. On Windows the
// snapshot wait alone allows 30s for out-of-process proofs, so the enclosing
// init/resume/run/stop lifecycle must use the same platform scale as its peers.
test('repair_failed halt clears only after resume-check reports a successful repair boundary', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken, {
    halt: { code: 'repair_failed', message: 'old archive failure' },
  });
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
  t.after(() => loop.requestStop());
  await loop.resume();
  const running = startRun(loop);

  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'repair_failed resume did not continue');
  await stopRun(loop, running);

  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(Object.hasOwn(state, 'halt'), false);
  assert.equal(readLoopLog(gameDir).some((entry) => (
    entry.event === 'resume-archive-check' && entry.archiveStatus !== 'repair_failed'
  )), true);
});

test('resume adopts a healthy external server and requestStop identity-confirms its death', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'adopted-server listener proof is POSIX lsof')) return;
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap',
    sessionToken: init.sessionToken,
    gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner',
    startedAt: '2026-08-30T00:00:00.000Z',
    notices: [],
    metrics: [],
  }));
  const external = await startExternalServer(gameDir, init.sessionToken);
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0 } });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(external.child);
  });

  await loop.resume();
  assert.equal(loop.serverPid, external.child.pid);
  await loop.requestStop();
  await waitUntilDead(external.child.pid);
  assert.equal(external.child.exitCode !== null || external.child.signalCode !== null, true);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

// #319 F3·F5: PR #322's receipt named the cause — a resume after an app restart met the previous
// relay as it exited: kill(pid, 0) still answered while its start time could no longer be read
// (`reuse-start-time`, pidAfter `gone`). The relay here is killed at the first read that cannot see
// it, the order the CI run recorded. A pid that stops answering is a relay that is gone: its lock is
// retired and a new relay serves the game.
test('#319 resume replaces a recorded relay that exits while its identity is being read', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
  const external = await startExternalServer(gameDir, init.sessionToken);
  t.after(() => terminateIfAlive(external.child));
  const real = createStartTimeProbe();
  const startTimeOf = createStartTimeProbe(real);
  let killed = false;
  startTimeOf.set((pid) => {
    if (pid !== external.child.pid) return real(pid);
    if (!killed) { killed = true; external.child.kill('SIGKILL'); }
    return null;
  });
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0, processStartTime: startTimeOf } });
  t.after(() => loop.requestStop().catch(() => {}));
  const resumed = await loop.resume();
  assert.equal(resumed.phase, 'playing');
  assert.equal(killed, true, 'the recorded relay was met while it exited');
  assert.notEqual(loop.serverPid, external.child.pid);
  assert.equal(readJson(path.join(gameDir, 'lock.json')).serverPid, loop.serverPid, 'a new relay holds the lock');
  await loop.requestStop();
});

// A recorded relay that still answers but whose start time stays unreadable is not adopted, not
// signalled and not retired: after the short re-check it stays SERVER_IDENTITY_UNAVAILABLE.
test('#319 resume still refuses a recorded relay that answers but whose identity stays unreadable', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
  const external = await startExternalServer(gameDir, init.sessionToken);
  t.after(() => terminateIfAlive(external.child));
  const real = createStartTimeProbe();
  const startTimeOf = createStartTimeProbe(real);
  startTimeOf.set((pid) => (pid === external.child.pid ? null : real(pid)));
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0, processStartTime: startTimeOf, serverExitTransitionMs: 300 } });
  t.after(async () => { startTimeOf.reset(); await loop.requestStop().catch(() => {}); });
  await assert.rejects(loop.resume(), (error) => error.code === 'SERVER_IDENTITY_UNAVAILABLE' && error.site === 'reuse-start-time' && error.pidAfter === 'alive');
  assert.doesNotThrow(() => process.kill(external.child.pid, 0), 'the relay was not signalled');
  assert.equal(readJson(path.join(gameDir, 'lock.json')).serverPid, external.child.pid, 'its lock was not retired');
});

// Review r1/r2: a stop requested while a recorded relay's start time is unreadable ends the re-check
// before its next read (a Windows read is a synchronous child) — nothing is read again, retired or
// spawned. Where the lock records the relay's start time, relayMayBeAlive itself makes the first read,
// so the stop requested there ends the re-check before it reads at all.
for (const recorded of [false, true]) {
  test(`#319 a stop during the relay identity re-check ends it before another read (start time ${recorded ? '' : 'not '}recorded)`, { timeout: 20_000 * WIN32_SCALE }, async (t) => {
    const gameDir = tmpGame();
    const init = await initGame(gameDir);
    writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
    const external = await startExternalServer(gameDir, init.sessionToken);
    t.after(() => terminateIfAlive(external.child));
    if (recorded) fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({ ...external.lock, serverStartTime: 'win32-v1:2026-01-01T00:00:00.0000000Z' }));
    const real = createStartTimeProbe();
    const startTimeOf = createStartTimeProbe(real);
    let reads = 0;
    let stopping = null;
    let loop = null;
    startTimeOf.set((pid) => {
      if (pid !== external.child.pid) return real(pid);
      reads += 1;
      if (stopping === null) stopping = loop.requestStop().catch((error) => error);
      return null;
    });
    loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0, processStartTime: startTimeOf } });
    t.after(async () => { startTimeOf.reset(); await loop.requestStop().catch(() => {}); });
    await assert.rejects(loop.resume(), { code: 'STOPPING' });
    await stopping;
    assert.equal(reads, 1, 'the relay was read again after the stop');
    assert.doesNotThrow(() => process.kill(external.child.pid, 0), 'the relay was not signalled');
    assert.equal(readJson(path.join(gameDir, 'lock.json')).serverPid, external.child.pid, 'its lock was not retired');
  });
}

// A start time that reads again within the re-check is the relay's: it is adopted, not replaced.
test('#319 resume adopts a recorded relay whose start time reads again within the re-check', { timeout: 20_000 }, async (t) => {
  if (skipOnWin32(t, 'adopted-server listener proof is POSIX lsof')) return;
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
  const external = await startExternalServer(gameDir, init.sessionToken);
  t.after(() => terminateIfAlive(external.child));
  const real = createStartTimeProbe();
  const startTimeOf = createStartTimeProbe(real);
  let misses = 0;
  startTimeOf.set((pid) => (pid === external.child.pid && misses++ < 2 ? null : real(pid)));
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0, processStartTime: startTimeOf } });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();
  assert.equal(misses > 2, true, 'the start time was unreadable before it read again');
  assert.equal(loop.serverPid, external.child.pid, 'the relay was adopted');
  await loop.requestStop();
  await waitUntilDead(external.child.pid);
});

test('requestStop fails closed without signalling an adopted server when identity revalidation is unavailable', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap',
    sessionToken: init.sessionToken,
    gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner',
    startedAt: '2026-08-30T00:00:00.000Z',
    notices: [],
    metrics: [],
  }));
  const external = await startExternalServer(gameDir, init.sessionToken);
  const startTimeOf = createStartTimeProbe();
  const loop = createGameLoop({
    gameDir, resolver: resolverFor(makeAdapter()),
    opts: { port: 0, processStartTime: startTimeOf },
  });
  t.after(() => terminateIfAlive(external.child));
  await loop.resume();

  startTimeOf.set(() => null);
  // #319 F5: the failure names the check (a closed site) and that the pid still answered.
  await assert.rejects(
    loop.requestStop(),
    (error) => error.code === 'SERVER_IDENTITY_UNAVAILABLE' && error.site === 'adopted-start-time' && error.pidAfter === 'alive',
  );
  startTimeOf.reset();
  assert.doesNotThrow(() => process.kill(external.child.pid, 0));
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true);
  const { cleanupError } = readJson(path.join(gameDir, 'loop-state.json'));
  assert.deepEqual([cleanupError.code, cleanupError.site, cleanupError.pidAfter], ['SERVER_IDENTITY_UNAVAILABLE', 'adopted-start-time', 'alive']);
  await loop.requestStop();
  await waitUntilDead(external.child.pid);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('forged lock cannot bind an unrelated live pid to another healthy authenticated server', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const external = await startExternalServer(gameDir, init.sessionToken);
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    ...external.lock,
    serverPid: unrelated.pid,
  }));
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0 } });
  t.after(async () => {
    await terminateIfAlive(external.child);
    await terminateIfAlive(unrelated);
  });

  await assert.rejects(loop.resume(), (error) => error.code === 'SERVER_LISTENER_MISMATCH');
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
  assert.doesNotThrow(() => process.kill(external.child.pid, 0));
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

// #265 B: a relay this loop started records its start time in lock.json, and the lock
// outlives the relay. When the dead relay's pid is reused (Windows recycles pids quickly),
// a start time fixed at creation proves the lock stale. Without the proof (a Linux `lstart`,
// or no recorded value — the forged-lock test above) adoption still fails closed.
async function resumeOverReusedRelayPid(t, { recorded, current }) {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  // No listener: the process now holding the dead relay's pid serves nothing.
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    serverPid: unrelated.pid, port: 1, sessionToken: init.sessionToken,
    startedAt: '2026-01-01T00:00:00.000Z', serverStartTime: recorded,
  }));
  const signals = [];
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0,
    processStartTime: (pid) => (pid === unrelated.pid ? current : serverProcessStartTime(pid)),
    signalProcess: (pid, signal) => { signals.push({ pid, signal }); process.kill(pid, signal); },
  } });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(unrelated);
  });
  return { gameDir, loop, unrelated, signals };
}

for (const [label, recorded, current] of [
  ['Windows creation time', 'win32-v1:2026-01-01T00:00:00.0000000Z', 'win32-v1:2026-10-01T00:00:00.0000000Z'],
  ...(process.platform === 'darwin' ? [['macOS lstart', 'utc-v1:Thu Jan  1 00:00:00 2026', 'utc-v1:Thu Oct  1 00:00:00 2026']] : []),
]) test(`#265 a relay lock whose pid now belongs to another process (${label}) is retired without signalling it`, { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop, unrelated, signals } = await resumeOverReusedRelayPid(t, { recorded, current });
  await loop.resume();
  const lock = readJson(path.join(gameDir, 'lock.json'));
  assert.notEqual(lock.serverPid, unrelated.pid);
  assert.notEqual(lock.serverStartTime, recorded);
  const health = await fetch(`http://127.0.0.1:${lock.port}/api/health`);
  assert.equal(health.ok, true);
  assert.deepEqual(signals.filter((row) => row.pid === unrelated.pid), []);
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
});

test('#265 a non-canonical recorded start time is no proof: the live pid keeps the lock (fails closed)', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  // The same instant written with three fraction digits: not the owned wire, so not compared.
  const { gameDir, loop, unrelated, signals } = await resumeOverReusedRelayPid(t, {
    recorded: 'win32-v1:2026-01-01T00:00:00.123Z', current: 'win32-v1:2026-01-01T00:00:00.1230000Z',
  });
  await assert.rejects(loop.resume(), (error) => error.code === 'SERVER_LISTENER_MISMATCH');
  assert.equal(readJson(path.join(gameDir, 'lock.json')).serverPid, unrelated.pid);
  assert.deepEqual(signals, []);
});

test('#265 an aborted game whose relay lock pid was reused finishes without adopting it', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop, unrelated, signals } = await resumeOverReusedRelayPid(t, {
    recorded: 'win32-v1:2026-01-01T00:00:00.0000000Z', current: 'win32-v1:2026-10-01T00:00:00.0000000Z',
  });
  await execFileAsync(process.execPath, [CLI, 'end', '--result', 'abort', '--game-dir', gameDir]);
  const ended = await loop.resume();
  assert.equal(ended.code, 'GAME_ENDED');
  assert.deepEqual(signals.filter((row) => row.pid === unrelated.pid), []);
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
});

// The real readers: a recorded stamp in this host's own canonical format that is not the
// idle child's. Windows and macOS prove the pid reused; Linux cannot (ACTIVE_GAME as before).
const HOST_STALE_STAMP = process.platform === 'win32'
  ? 'win32-v1:2001-01-01T00:00:00.0000000Z' : 'utc-v1:Mon Jan  1 00:00:00 2001';
const HOST_PROVES_REUSE = ['win32', 'darwin'].includes(process.platform);
test('#265 a new store game is not refused by the previous session\'s relay lock whose pid was reused', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const { commitSession } = await import('../engine/session-catalog.js');
  const { initializePreparedSession } = await import('../tools/game-loop.js');
  const store = createOwnedTempDir('holdem-265-reused-relay');
  const prepared = prepareSession(store);
  await initializePreparedSession(prepared.stagingDir, { ai: 1, opponentRuntime: 'policy' });
  const previous = commitSession(store, prepared);
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1e6)'], { stdio: 'ignore' });
  t.after(() => terminateIfAlive(unrelated));
  // Precondition, not a retry of the product call: the real reader can identify the child.
  await waitFor(() => validOwnedIdentity(serverProcessStartTime(unrelated.pid)), 'the idle child start time is unreadable', 10_000);
  fs.writeFileSync(path.join(previous.sessionDir, 'lock.json'), JSON.stringify({
    serverPid: unrelated.pid, port: 1, sessionToken: 't'.repeat(64), startedAt: '2001-01-01T00:00:00.000Z', serverStartTime: HOST_STALE_STAMP,
  }));
  const attempt = prepareGameSession({ storeDir: store, ai: 1, port: 0, opponentRuntime: 'policy' }, {
    resolver: resolverFor(makeAdapter()),
    onReserve: () => { throw Object.assign(new Error('stop here'), { code: 'TEST_STOP' }); },
  });
  await assert.rejects(attempt, { code: HOST_PROVES_REUSE ? 'TEST_STOP' : 'ACTIVE_GAME' });
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
});

test('#265 an unproven start-time mismatch (Linux lstart) still fails closed on a live pid', {
  skip: process.platform === 'darwin' ? 'a macOS lstart is fixed at creation' : false, timeout: 20_000 * WIN32_SCALE,
}, async (t) => {
  const { gameDir, loop, unrelated, signals } = await resumeOverReusedRelayPid(t, {
    recorded: 'utc-v1:Thu Jan  1 00:00:00 2026', current: 'utc-v1:Thu Oct  1 00:00:00 2026',
  });
  await assert.rejects(loop.resume(), (error) => error.code === 'SERVER_LISTENER_MISMATCH');
  assert.equal(readJson(path.join(gameDir, 'lock.json')).serverPid, unrelated.pid);
  assert.deepEqual(signals, []);
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
});

test('listener ownership without token-authenticated snapshot is never adopted', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const fake = await startHealthOnlyServer();
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    serverPid: fake.child.pid,
    port: fake.port,
    sessionToken: init.sessionToken,
    startedAt: new Date().toISOString(),
  }));
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0 } });
  t.after(() => terminateIfAlive(fake.child));

  await assert.rejects(loop.resume(), (error) => error.code === 'SERVER_AUTH_FAILED');
  assert.doesNotThrow(() => process.kill(fake.child.pid, 0));
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('snapshot endpoint that accepts a fresh wrong token is not treated as authenticated', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const fake = await startHealthOnlyServer({ acceptsEveryToken: true });
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    serverPid: fake.child.pid,
    port: fake.port,
    sessionToken: init.sessionToken,
    startedAt: new Date().toISOString(),
  }));
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0 } });
  t.after(() => terminateIfAlive(fake.child));

  await assert.rejects(loop.resume(), (error) => error.code === 'SERVER_AUTH_FAILED');
  assert.doesNotThrow(() => process.kill(fake.child.pid, 0));
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('missing or timed-out listener verifier fails closed without adopting or signalling', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'listener verifier fixture injects POSIX lsof')) return;
  for (const mode of ['missing', 'timeout']) {
    await t.test(mode, async (st) => {
      const gameDir = tmpGame();
      const init = await initGame(gameDir);
      fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
        phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
        ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
      }));
      const external = await startExternalServer(gameDir, init.sessionToken);
      st.after(() => terminateIfAlive(external.child));
      let lsofPath = path.join(gameDir, 'missing-lsof');
      if (mode === 'timeout') {
        lsofPath = path.join(gameDir, 'slow-lsof');
        fs.writeFileSync(lsofPath, '#!/bin/sh\nsleep 5\n');
        fs.chmodSync(lsofPath, 0o755);
      }
      const loop = createGameLoop({
        gameDir,
        resolver: resolverFor(makeAdapter()),
        opts: { port: 0, lsofPath, osVerifyMs: 50 },
      });

      await assert.rejects(loop.resume(), (error) => error.code === 'SERVER_LISTENER_UNAVAILABLE');
      assert.doesNotThrow(() => process.kill(external.child.pid, 0));
      assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
    });
  }
});

test('present invalid or falsy lock.json fails closed without spawn, adoption, or signal', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const cases = [
    ['malformed-json', '{'],
    ['null', 'null'],
    ['false', 'false'],
    ['zero', '0'],
    ['empty-string', '""'],
    ['array', '[]'],
    ['missing-pid', (lock) => JSON.stringify({ port: lock.port, sessionToken: lock.sessionToken })],
    ['missing-port', (lock) => JSON.stringify({ serverPid: lock.serverPid, sessionToken: lock.sessionToken })],
    ['missing-token', (lock) => JSON.stringify({ serverPid: lock.serverPid, port: lock.port })],
  ];

  for (const [label, rawOrBuilder] of cases) {
    await t.test(label, async (st) => {
      const gameDir = tmpGame();
      const init = await initGame(gameDir);
      fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
        phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
        ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
      }));
      const external = await startExternalServer(gameDir, init.sessionToken);
      const raw = typeof rawOrBuilder === 'function' ? rawOrBuilder(external.lock) : rawOrBuilder;
      const lockPath = path.join(gameDir, 'lock.json');
      fs.writeFileSync(lockPath, raw);
      const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0 } });
      st.after(async () => {
        await loop.requestStop().catch(() => {});
        await terminateIfAlive(external.child);
      });

      await assert.rejects(loop.resume(), (error) => error.code === 'BAD_SERVER_LOCK');
      assert.equal(fs.readFileSync(lockPath, 'utf8'), raw, 'invalid lock was replaced by a spawned server');
      assert.doesNotThrow(() => process.kill(external.child.pid, 0));
      const snapshot = await fetch(
        `http://127.0.0.1:${external.lock.port}/api/snapshot?token=${init.sessionToken}`,
      );
      assert.equal(snapshot.ok, true, 'preserved external server stopped responding');
      assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
    });
  }
});

test('bootstrap validates present invalid lock.json before init, archive, spawn, or signal', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const cases = [
    ['malformed-json', '{'],
    ['null', 'null'],
    ['false', 'false'],
    ['zero', '0'],
    ['empty-string', '""'],
    ['array', '[]'],
    ['missing-pid', (lock) => JSON.stringify({ port: lock.port, sessionToken: lock.sessionToken })],
    ['missing-port', (lock) => JSON.stringify({ serverPid: lock.serverPid, sessionToken: lock.sessionToken })],
    ['missing-token', (lock) => JSON.stringify({ serverPid: lock.serverPid, port: lock.port })],
  ];

  for (const [label, rawOrBuilder] of cases) {
    await t.test(label, async (st) => {
      const gameDir = tmpGame();
      const init = await initGame(gameDir);
      fs.writeFileSync(path.join(gameDir, 'must-survive-bootstrap.txt'), 'original-game');
      fs.mkdirSync(path.join(gameDir, 'archive', 'keep-existing'), { recursive: true });
      fs.writeFileSync(path.join(gameDir, 'archive', 'keep-existing', 'receipt.txt'), 'keep');
      const external = await startExternalServer(gameDir, init.sessionToken);
      const raw = typeof rawOrBuilder === 'function' ? rawOrBuilder(external.lock) : rawOrBuilder;
      fs.writeFileSync(path.join(gameDir, 'lock.json'), raw);
      const before = snapshotTree(gameDir);
      let resolverCalls = 0;
      const loop = createGameLoop({
        gameDir,
        resolver: async (...args) => {
          resolverCalls += 1;
          return resolverFor(makeAdapter())(...args);
        },
        opts: { port: 0 },
      });
      st.after(async () => {
        await loop.requestStop().catch(() => {});
        await terminateIfAlive(external.child);
      });

      await assert.rejects(loop.bootstrap({ ai: 2 }), (error) => error.code === 'BAD_SERVER_LOCK');
      assert.equal(resolverCalls, 0, 'resolver ran after a present-invalid pre-init lock');
      assert.deepEqual(snapshotTree(gameDir), before, 'init/archive/spawn changed the game tree');
      assert.doesNotThrow(() => process.kill(external.child.pid, 0));
      const snapshot = await fetch(
        `http://127.0.0.1:${external.lock.port}/api/snapshot?token=${init.sessionToken}`,
      );
      assert.equal(snapshot.ok, true, 'preserved external server stopped responding');
    });
  }
});

test('adopted server startTime mismatch after capture is never signalled', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const external = await startExternalServer(gameDir, init.sessionToken);
  const startTimeOf = createStartTimeProbe();
  const loop = createGameLoop({
    gameDir, resolver: resolverFor(makeAdapter()),
    opts: { port: 0, processStartTime: startTimeOf },
  });
  t.after(() => terminateIfAlive(external.child));
  await loop.resume();

  startTimeOf.mismatchWhen((pid) => pid === external.child.pid);
  await assert.rejects(loop.requestStop(), (error) => error.code === 'SERVER_IDENTITY_MISMATCH');
  startTimeOf.reset();
  assert.doesNotThrow(() => process.kill(external.child.pid, 0));
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true);
  await loop.requestStop();
  await waitUntilDead(external.child.pid);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('direct server child startTime mismatch is rechecked before the first stop signal', { timeout: 10_000, concurrency: false }, async (t) => {
  const gameDir = tmpGame();
  const marker = path.join(os.tmpdir(), `holdem-direct-server-reused-${process.pid}-${Date.now()}`);
  const startTimeOf = createStartTimeProbe();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, processStartTime: startTimeOf },
  });
  await loop.bootstrap({ ai: 1, stack: 100 });
  const serverPid = loop.serverPid;
  fs.writeFileSync(marker, 'reused');
  t.after(async () => {
    try { process.kill(serverPid, 'SIGKILL'); } catch { /* already dead */ }
    await waitUntilDead(serverPid).catch(() => {});
    try { fs.unlinkSync(marker); } catch { /* absent */ }
  });

  startTimeOf.mismatchWhen((pid) => pid === serverPid && fs.existsSync(marker));
  await assert.rejects(
    loop.requestStop(),
    (error) => error.code === 'SERVER_IDENTITY_MISMATCH',
  );
  startTimeOf.reset();
  assert.doesNotThrow(() => process.kill(serverPid, 0), 'identity mismatch server child was signalled');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true);
  await loop.requestStop();
  await waitUntilDead(serverPid);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('TERM-resistant adopted server is KILLed and death-confirmed', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'SIGTERM is TerminateProcess on win32; ignoreTerm cannot survive it')) return;
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const external = await startExternalServer(gameDir, init.sessionToken, { ignoreTerm: true });
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0 } });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(external.child);
  });
  await loop.resume();

  await loop.requestStop();
  await waitUntilDead(external.child.pid);
  assert.equal(external.child.signalCode, 'SIGKILL');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('resume derives a missing loop state from engine state, but an entirely absent game releases the lock and fails', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const emptyDir = tmpGame();
  const absent = createGameLoop({
    gameDir: emptyDir,
    resolver: async () => assert.fail('resolver must not run for an absent game'),
  });
  await assert.rejects(absent.resume(), (error) => error.code === 'NO_GAME');
  assert.equal(fs.existsSync(path.join(emptyDir, 'loop.lock.d')), false);
  assert.equal(fs.existsSync(path.join(emptyDir, 'loop.log')), false);

  const orphanDir = tmpGame();
  fs.writeFileSync(path.join(orphanDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap',
    sessionToken: 'orphan-token',
    notices: [],
    metrics: [],
  }));
  const orphan = createGameLoop({
    gameDir: orphanDir,
    resolver: async () => assert.fail('resolver must not run without engine state'),
  });
  await assert.rejects(orphan.resume(), (error) => error.code === 'NO_GAME');
  assert.equal(fs.existsSync(path.join(orphanDir, 'loop.lock.d')), false);
  assert.equal(fs.existsSync(path.join(orphanDir, 'loop.log')), false);

  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  const adapter = makeAdapter();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter), opts: { port: 0 } });
  t.after(() => loop.requestStop());
  await loop.resume();
  const derived = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(derived.phase, 'playing');
  assert.equal(derived.sessionToken, init.sessionToken);
  assert.equal(derived.gameEpoch, gameEpochOf(init.sessionToken));
  assert.equal(adapter.calls.length, 2);
});

test('idle playing resume starts the next hand without an unnecessary view-only publish', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'init', '--ai', '1', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  const engine = readJson(path.join(gameDir, 'state.json'));
  engine.button = 1; // startHand advances to user(0): isolate view-only vs new-hand publication.
  fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(engine));
  writeLoopStateFixture(gameDir, init.sessionToken);
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  t.after(() => loop.requestStop());
  await loop.resume();
  const running = startRun(loop);

  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'idle resume did not start a hand');
  await stopRun(loop, running);

  const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(snapshot.publishId, 1, 'idle resume emitted a view-only publish before new-hand');
  assert.equal(snapshot.view.handNo, 1);
});

test('playing resume seeds the checked hand so its archive is checked exactly once', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const original = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await original.bootstrap({ ai: 1, stack: 100 });
  putAiFirst(gameDir);
  let envelope = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  envelope = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', envelope.next.toAct, 'fold',
    '--expect-version', String(envelope.stateVersion), '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  assert.equal(envelope.handOver, true);
  await seedEmptyCoachAuthority(
    gameDir,
    readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId,
  );
  const archive = path.join(gameDir, 'hands', 'hand-0001.json');
  fs.unlinkSync(archive);
  await original.requestStop();
  fs.rmSync(path.join(gameDir, 'lock.json'), { force: true });

  const resumed = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  t.after(() => resumed.requestStop());
  await resumed.resume();
  await runUntilUserBoundary(resumed, gameDir);

  assert.equal(fs.existsSync(archive), true);
  const checks = readLoopLog(gameDir).filter((entry) => (
    entry.event === 'resume-archive-check' || entry.event === 'archive-resume-check'
  ));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].event, 'resume-archive-check');
  assert.equal(checks[0].handNo, 1);
});

test('resumed active hand의 새 archivePending은 entry check와 별개로 다시 검사해 repair_failed로 멈춘다', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const original = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await original.bootstrap({ ai: 1, stack: 100 });
  putAiFirst(gameDir);
  const active = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  assert.equal(active.next.toAct, 'p1');
  await original.requestStop();
  fs.rmSync(path.join(gameDir, 'lock.json'), { force: true });

  const adapter = makeAdapter({
    onDecide: async ({ message }) => {
      fs.mkdirSync(path.join(gameDir, 'hands', 'hand-0001.json'), { recursive: true });
      return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
    },
  });
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0 },
  });
  t.after(() => resumed.requestStop());
  await resumed.resume();

  await assert.rejects(
    resumed.run(),
    (error) => error.code === 'repair_failed',
  );

  const checks = readLoopLog(gameDir).filter((entry) => (
    entry.event === 'resume-archive-check' || entry.event === 'archive-resume-check'
  ));
  assert.deepEqual(checks.map((entry) => [entry.event, entry.handNo]), [
    ['resume-archive-check', 0],
    ['archive-resume-check', 1],
  ]);
  assert.equal(fs.statSync(path.join(gameDir, 'hands', 'hand-0001.json')).isDirectory(), true);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).halt.code, 'repair_failed');
});

// #320 D5: this test's work is a real hand of engine, publish and relay children (12 and more round
// trips): no seam can take the clock out without changing what it proves. Windows runs of it took
// 2.4–4.6 s; both failures hit the unscaled 10 s guard while the next test ran about 4x slower too.
// The guard now follows the rule of its peers (a recovery contract, not a latency assertion), so the
// helper's own wait, which names the step it was waiting for, is what reports a real stall.
test('playing starts a hand, accepts a tolerant AI decision, and preserves every chip before the 5C user boundary', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({
    onDecide: async ({ message }) => ({
      raw: `결정입니다.\n\`\`\`json\n${JSON.stringify({
        decisionId: decisionIdOfMessage(message),
        action: 'fold',
      })}\n\`\`\``,
    }),
  });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });

  await runUntilUserBoundary(loop, gameDir);

  const engine = readJson(path.join(gameDir, 'state.json'));
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(chipTotal(engine), 200);
  assert.equal(engine.lastHand.actions[0].playerId, 'p1');
  assert.equal(engine.lastHand.actions[0].action, 'fold');
  assert.equal(adapter.decideCalls.length, 1);
  assert.equal(state.metrics.length, 1);
  assert.equal(state.metrics[0].outcome, 'accepted');
  assert.equal(state.lastPublishId >= 3, true, 'first hand/action/next hand were not all published');
});

test('LLM timeout preserves the decision and never starts a shorter automatic retry', { timeout: 10000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({ onDecide: async ({ timeoutMs }) => {
    await new Promise(resolve => setTimeout(resolve, timeoutMs));
    throw Object.assign(new Error('timeout'), { code: 'TIMEOUT' });
  } });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, loopOpts: { playerBudget: { softMs: 10, hardMs: 30 } } });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.deepEqual(adapter.decideCalls.map(call => call.timeoutMs), [30]);
  const state = readJson(path.join(gameDir, 'state.json'));
  assert.equal(chipTotal(state), 200);
  assert.deepEqual(state.hand.actions, []);
  const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  assert.equal(pending.status, 'recovery_required');
  assert.equal(pending.code, 'TIMEOUT');
  assert.equal(readLoopLog(gameDir).some(row => row.event === 'player-soft-wait'), true);
});

test('soft wait does not cancel a delayed valid decision', { timeout: 10000 }, async (t) => {
  const adapter = makeAdapter({ onDecide: async ({ message }) => {
    await new Promise(resolve => setTimeout(resolve, 60));
    return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
  } });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, loopOpts: { playerBudget: { softMs: 10, hardMs: 500 } } });
  await runUntilUserBoundary(loop, gameDir);
  assert.equal(adapter.decideCalls.length, 1);
  assert.equal(readLoopLog(gameDir).some(row => row.event === 'player-soft-wait'), true);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).pendingDecision, undefined);
  assert.equal(readJson(path.join(gameDir, 'state.json')).lastHand.actions.length, 1);
});

test('runtime close/signal/identity lifecycle failures are fatal and never enter T2 or force-default', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  for (const code of ['CHILD_CLOSE_UNCONFIRMED', 'CHILD_SIGNAL_FAILED', 'IDENTITY_UNAVAILABLE']) {
    await t.test(code, async (st) => {
      const adapter = makeAdapter({
        onDecide: async () => {
          const error = new Error(code);
          error.code = code;
          throw error;
        },
      });
      const { gameDir, loop } = await setupAiFirst(st, { adapter });
      const running = startRun(loop);
      const outcome = await Promise.race([
        running.then(
          () => ({ type: 'resolved' }),
          (error) => ({ type: 'rejected', error }),
        ),
        waitFor(
          () => {
            const state = readJson(path.join(gameDir, 'state.json'));
            return [
              ...(state.hand?.actions ?? []),
              ...(state.lastHand?.actions ?? []),
            ].length > 0;
          },
          `${code} neither rejected nor reached force-default`,
          4_000 * WIN32_SCALE,
        ).then(() => ({ type: 'forced-default' })),
      ]);
      if (outcome.type === 'forced-default') await stopRun(loop, running);

      assert.equal(outcome.type, 'rejected', `${code} was treated as a retryable model failure`);
      assert.equal(outcome.error.code, code);
      assert.equal(adapter.decideCalls.length, 1, `${code} started T2`);
      const state = readJson(path.join(gameDir, 'state.json'));
      assert.deepEqual([...(state.hand?.actions ?? []), ...(state.lastHand?.actions ?? [])], []);
    });
  }
});


test('malformed and stale responses preserve engine action history', { timeout: 20000 }, async (t) => {
  for (const raw of ['not-json', JSON.stringify({decisionId:'stale',action:'fold'})]) {
    await t.test(raw, async st => {
      const adapter = makeAdapter({ onDecide: async () => ({ raw }) });
      const { gameDir, loop } = await setupAiFirst(st, { adapter });
      await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
      assert.equal(adapter.decideCalls.length, 2);
      assert.deepEqual(readJson(path.join(gameDir, 'state.json')).hand.actions, []);
      assert.equal(loop.pendingDecision.status, 'recovery_required');
      assert.ok(adapter.decideCalls[1].message.startsWith(adapter.decideCalls[0].message+'\n\n[교정]'));
      assert.equal(loop.pendingDecision.diagnostics.detail,raw==='not-json'?'no_json':'decision_id_mismatch');
    });
  }
});

test('configured budget survives restart before the first player decision', {timeout:15000 * WIN32_SCALE}, async t => {
  const {gameDir,loop}=await setupAiFirst(t,{adapter:makeAdapter(),loopOpts:{playerBudget:{softMs:5000,hardMs:60000}}});
  assert.deepEqual(readJson(path.join(gameDir,'loop-state.json')).playerBudget,{softMs:5000,hardMs:60000});
  await loop.requestStop();
  let clock=0;
  const adapter=makeAdapter({onDecide:async()=>{clock+=15;return {raw:'invalid'};}});
  const restored=createGameLoop({gameDir,resolver:resolverFor(adapter),opts:{port:0,waitMs:0,monotonicNow:()=>clock}});
  t.after(()=>restored.requestStop());
  await restored.resume();
  await assert.rejects(restored.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.deepEqual(adapter.decideCalls.map(call=>call.timeoutMs),[60000,59985]);
});

test('retry CLI validates partial persisted budget only after merging', () => {
  assert.throws(() => parseGameLoopArgs(['--retry-decision','d-1-preflop-0']), {code:'USAGE'});
  assert.throws(() => parseGameLoopArgs(['--resume','--player-hard-ms','20000']), {code:'USAGE'});
  assert.throws(() => parseGameLoopArgs(['--resume','--retry-decision','d-1-preflop-0','--player-hard-ms','-1']), {code:'USAGE'});
  assert.equal(parseGameLoopArgs(['--resume','--retry-decision','d-1-preflop-0','--player-hard-ms','20000']).playerHardMs, 20000);
});

test('stop during real in-flight child preserves closed recovery and no engine action', {timeout:20000 * WIN32_SCALE}, async t => {
  let spawned = false;
  const runtime = createPlayerRuntime('claude', {exec: spec => {
    spawned = true;
    return spawnCli({...spec, command:process.execPath, args:['-e','process.stdin.resume();setInterval(()=>{},1000)']});
  }});
  const adapter = makeAdapter({onDecide: input => runtime.decide(input)});
  adapter.dispose = () => runtime.dispose();
  const {gameDir, loop} = await setupAiFirst(t, {adapter});
  const running = startRun(loop);
  await waitFor(() => spawned, 'child not spawned', 5000 * WIN32_SCALE);
  await stopRun(loop, running);
  assert.equal(loop.pendingDecision.status, 'recovery_required');
  assert.equal(loop.pendingDecision.closeConfirmed, true);
  assert.deepEqual(readJson(path.join(gameDir, 'state.json')).hand.actions, []);
  const restored = createGameLoop({gameDir,resolver:resolverFor(makeAdapter()),opts:{port:0,waitMs:0}});
  t.after(() => restored.requestStop());
  await restored.resume();
  await restored.retryDecision(loop.pendingDecision.decisionId);
  await runUntilUserBoundary(restored, gameDir);
  assert.equal(readJson(path.join(gameDir,'state.json')).lastHand.actions.length,1);
});

test('explicit retry after invalid response applies exactly one decision', { timeout: 10000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({ onDecide: async ({message}, attempt) => ({
    raw: attempt <= 2 ? 'invalid' : JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})
  }) });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await assert.rejects(loop.run(), {code:'PLAYER_RECOVERY_REQUIRED'});
  const pending = loop.pendingDecision;
  await loop.retryDecision(pending.decisionId);
  await assert.rejects(loop.retryDecision(pending.decisionId), {code:'PLAYER_RECOVERY_REQUIRED'});
  await runUntilUserBoundary(loop, gameDir);
  assert.equal(adapter.decideCalls.length, 3);
  assert.match(adapter.decideCalls[2].message,/\[교정\]/);
  assert.equal(readJson(path.join(gameDir, 'state.json')).lastHand.actions.length, 1);
});

test('legacy restart retains unresolved decision until explicit retry', { timeout: 15000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({onDecide: async () => ({raw:'invalid'})});
  const {gameDir, loop} = await setupAiFirst(t, {adapter});
  await assert.rejects(loop.run(), {code:'PLAYER_RECOVERY_REQUIRED'});
  const pending = loop.pendingDecision;
  const before = readJson(path.join(gameDir, 'state.json'));
  await loop.requestStop();
  const repaired = makeAdapter();
  const restored = createGameLoop({gameDir, resolver:resolverFor(repaired), opts:{port:0,waitMs:0}});
  t.after(() => restored.requestStop());
  await restored.resume();
  await assert.rejects(restored.run(), {code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(repaired.decideCalls.length, 0);
  assert.deepEqual(readJson(path.join(gameDir, 'state.json')), before);
  await restored.retryDecision(pending.decisionId);
  await runUntilUserBoundary(restored, gameDir);
  assert.equal(repaired.decideCalls.length, 1);
  assert.match(repaired.decideCalls[0].message,/\[교정\]/);
  assert.equal(readJson(path.join(gameDir, 'state.json')).lastHand.actions.length, 1);
});

test('restart reconciles applied decisions and refuses unconfirmed crashed attempts', {timeout:30000 * WIN32_SCALE}, async t => {
  for (const applied of [false,true]) await t.test(String(applied), async st => {
    const {gameDir,loop} = await setupAiFirst(st,{ai:2,adapter:makeAdapter({onDecide:async()=>({raw:'invalid'})})});
    await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
    const pending = loop.pendingDecision;
    await loop.requestStop();
    if (applied) await execFileAsync(process.execPath,[CLI,'step',pending.playerId,'fold','--expect-version',String(pending.stateVersion),'--game-dir',gameDir]);
    const statePath=path.join(gameDir,'loop-state.json');
    writeJsonAtomic(statePath,{...readJson(statePath),pendingDecision:{...pending,status:'running',softWait:true,
      closeConfirmed:applied,proposedAction:{action:'fold'}}});
    const before=readJson(path.join(gameDir,'state.json'));
    const adapter=makeAdapter();
    const restored=createGameLoop({gameDir,resolver:resolverFor(adapter),opts:{port:0,waitMs:0}});
    st.after(()=>restored.requestStop());
    await restored.resume();
    assert.equal(adapter.decideCalls.length,0);
    assert.deepEqual(readJson(path.join(gameDir,'state.json')),before);
    if(applied) {
      assert.equal(restored.pendingDecision,null);
      assert.ok(readLoopLog(gameDir).some(row=>row.event==='player-decision-reconciled'));
    } else {
      assert.equal(restored.pendingDecision.status,'unsafe');
      assert.equal(restored.pendingDecision.softWait,false);
      await assert.rejects(restored.retryDecision(pending.decisionId),{code:'PLAYER_RECOVERY_REQUIRED'});
    }
  });
});

test('failed resume cleanup cannot certify a foreign pending attempt', {timeout:15000 * WIN32_SCALE}, async t=>{
  const {gameDir,loop}=await setupAiFirst(t,{adapter:makeAdapter({onDecide:async()=>({raw:'invalid'})})});
  await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});await loop.requestStop();
  const statePath=path.join(gameDir,'loop-state.json');
  const state=readJson(statePath),foreign={...state.pendingDecision,status:'running',gameEpoch:'f'.repeat(64),closeConfirmed:false};
  writeJsonAtomic(statePath,{...state,pendingDecision:foreign});
  const restored=createGameLoop({gameDir,resolver:resolverFor(makeAdapter()),opts:{port:0}});
  t.after(()=>restored.requestStop());
  await assert.rejects(restored.resume(),{code:'BAD_PLAYER_RECOVERY'});
  assert.deepEqual(readJson(statePath).pendingDecision,foreign);
});

test('managed recovery parks without action, rejects ordinary resume and duplicate retry, then ends', { timeout: 20000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({ onDecide: async ({message}, attempt) => ({
    raw: attempt <= 2 ? 'invalid' : JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})
  }) });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, loopOpts: {controlProtocolVersion: 1} });
  const running = startRun(loop);
  await waitFor(() => loop.playState === 'paused', 'recovery did not park', 10000 * WIN32_SCALE);
  assert.equal(adapter.decideCalls.length, 2);
  assert.deepEqual(readJson(path.join(gameDir, 'state.json')).hand.actions, []);
  await assert.rejects(loop.resumePlay(), {code:'PLAYER_RECOVERY_REQUIRED'});
  const decisionId = loop.pendingDecision.decisionId;
  const retries = await Promise.allSettled([loop.retryDecision(decisionId), loop.retryDecision(decisionId)]);
  assert.equal(retries.filter(row => row.status === 'fulfilled').length, 1);
  await waitForUserSnapshot(gameDir);
  await loop.pause();
  assert.equal(adapter.decideCalls.length, 3);
  await loop.endGame('recovery-end');
  await running;
  assert.equal(readJson(path.join(gameDir, 'state.json')).result, 'abort');
  assert.equal(loop.pendingDecision,null);
});

test('real 26-second CLI response survives soft wait and applies exactly once', { timeout: 60000 * WIN32_SCALE }, async (t) => {
  const { createPlayerRuntime, spawnCli } = await import('../tools/player-runtime.js');
  let kills = 0;
  const runtime = createPlayerRuntime('claude', { exec: (spec) => {
    const raw = JSON.stringify({ decisionId: decisionIdOfMessage(spec.input), action: 'fold' });
    const child = spawnCli({ ...spec, command: process.execPath,
      args: ['-e', `process.stdin.resume();setTimeout(()=>{process.stdout.write(${JSON.stringify(raw)});process.exit(0)},26000)`] });
    return { ...child, kill: (signal) => { kills++; return child.kill(signal); } };
  } });
  t.after(() => runtime.dispose());
  const adapter = makeAdapter({ onDecide: (input) => runtime.decide(input) });
  const { gameDir, loop } = await setupAiFirst(t, { adapter,
    loopOpts: { playerBudget: { softMs: 25000, hardMs: 35000 } } });
  const running = startRun(loop);
  await waitFor(() => readLoopLog(gameDir).some(row => row.event === 'player-soft-wait'), 'no soft wait', 40000 * WIN32_SCALE);
  await waitFor(() => readJson(path.join(gameDir, 'state.json')).lastHand?.actions?.length === 1, 'delayed action not applied', 15000 * WIN32_SCALE);
  await stopRun(loop, running);
  assert.equal(kills, 0);
  assert.equal(adapter.decideCalls.length, 1);
  assert.equal(readJson(path.join(gameDir, 'state.json')).lastHand.actions.length, 1);
});

test('new default LLM hard budget reaches the runtime first', { timeout: 10000 }, async (t) => {
  const adapter = makeAdapter({kind:'codex', onDecide: async () => ({raw:'invalid'})});
  const {loop} = await setupAiFirst(t, {adapter});
  await assert.rejects(loop.run(), {code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(adapter.decideCalls.length,2);
  assert.equal(adapter.decideCalls[0].timeoutMs,300000);
  assert.ok(adapter.decideCalls[1].timeoutMs<=300000);
});

test('zero-delay AI metrics include every timing field and keep non-model overhead under one second', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'non-model overhead 1s bound is POSIX; win32 proofs exceed it')) return;
  const adapter = makeAdapter();
  const { gameDir, loop } = await setupAiFirst(t, { adapter });

  await runUntilUserBoundary(loop, gameDir);

  const [metric] = readJson(path.join(gameDir, 'loop-state.json')).metrics;
  assert.deepEqual(Object.keys(metric).sort(), [
    'decisionId', 'elapsedMs', 'modelMs', 'outcome', 'parseMs',
    'playerId', 'publishMs', 'runtime', 'stepMs',
  ]);
  for (const field of ['elapsedMs', 'modelMs', 'parseMs', 'stepMs', 'publishMs']) {
    assert.equal(Number.isFinite(metric[field]) && metric[field] >= 0, true, `${field} is invalid`);
  }
  assert.equal(metric.parseMs + metric.stepMs + metric.publishMs <= 1_000, true);
});

test('an applied AI step records publishMs and publishError even when terminal publication fails', { timeout: 15_000 }, async (t) => {
  let gameDir = null;
  let loop = null;
  let foreign = null;
  const adapter = makeAdapter({
    onDecide: async ({ message }) => {
      const owned = readJson(path.join(gameDir, 'lock.json'));
      process.kill(owned.serverPid, 'SIGKILL');
      await waitUntilDead(owned.serverPid);
      foreign = await startHealthOnlyServer();
      fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
        serverPid: foreign.child.pid,
        port: foreign.port,
        sessionToken: owned.sessionToken,
      }));
      return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
    },
  });
  const setup = await setupAiFirst(t, { adapter });
  ({ gameDir, loop } = setup);
  t.after(async () => {
    if (foreign) await terminateIfAlive(foreign.child);
  });

  await assert.rejects(loop.run(), (error) => error.code === 'SERVER_AUTH_FAILED');

  const engine = readJson(path.join(gameDir, 'state.json'));
  const actions = engine.hand?.actions ?? engine.lastHand?.actions ?? [];
  assert.equal(actions.some((action) => action.playerId === 'p1' && action.action === 'fold'), true);
  const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics.at(-1);
  assert.equal(metric.outcome, 'accepted');
  assert.equal(metric.publishError, 'SERVER_AUTH_FAILED');
  assert.equal(Number.isFinite(metric.publishMs) && metric.publishMs >= 0, true);
});

test('archivePending runs resume-check once and repair_failed halts before a new hand', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter();
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  fs.mkdirSync(path.join(gameDir, 'hands', 'hand-0001.json'), { recursive: true });

  await assert.rejects(loop.run(), (error) => error.code === 'repair_failed');

  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.halt.code, 'repair_failed');
  assert.equal(state.handNo, 1);
  assert.equal(
    readLoopLog(gameDir).filter((entry) => entry.event === 'archive-resume-check').length,
    1,
  );
});

test('VERSION_MISMATCH discards the stale model decision, resynchronizes with an argumentless step, and continues', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  let gameDir = null;
  const adapter = makeAdapter({
    onDecide: async ({ playerId, message }, attempt) => {
      if (attempt === 1) {
        const version = readJson(path.join(gameDir, 'state.json')).stateVersion;
        await execFileAsync(process.execPath, [
          CLI, 'step', playerId, 'fold', '--expect-version', String(version), '--game-dir', gameDir,
        ], { encoding: 'utf8', timeout: 5_000 });
      }
      return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
    },
  });
  const setup = await setupAiFirst(t, { adapter });
  gameDir = setup.gameDir;

  await runUntilUserBoundary(setup.loop, gameDir);

  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).metrics.length, 0);
  assert.equal(
    readLoopLog(gameDir).filter((entry) => entry.event === 'version-resync').length,
    1,
  );
  assert.equal(readJson(path.join(gameDir, 'state.json')).lastHand.actions[0].playerId, 'p1');
});

test('ATTEMPT_PENDING is retried before the current AI transition publish', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter();
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  const engine = readJson(path.join(gameDir, 'state.json'));
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), JSON.stringify({
    body: { publishId: 1, messages: [{ type: 'narration', text: 'pending-before-loop' }] },
    expectedGameEpoch: gameEpochOf(engine.sessionToken),
  }));

  await runUntilUserBoundary(loop, gameDir);

  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).lastPublishId >= 4, true);
});

test('nested ATTEMPT_PENDING retry errors re-enter the bounded publish matrix with exact argv and artifact order', { timeout: 120_000 }, async (t) => {
  const cases = [
    {
      code: 'BAD_ATTEMPT',
      mutate: async ({ attemptPath }) => fs.writeFileSync(attemptPath, '{broken-attempt'),
      expectedSuffixes: [
        ['--wait', '--wait-ms', '0'],
        ['--retry'],
        ['--view-only', '--wait', '--wait-ms', '0'],
      ],
      assertNested(observation) {
        assert.equal(observation.attemptRaw, '{broken-attempt');
      },
    },
    {
      code: 'BAD_SNAPSHOT',
      mutate: async ({ attemptPath, snapshotPath }) => {
        fs.unlinkSync(attemptPath);
        fs.writeFileSync(snapshotPath, '{broken-snapshot');
      },
      expectedSuffixes: [
        ['--wait', '--wait-ms', '0'],
        ['--retry'],
        ['--wait', '--wait-ms', '0'],
      ],
      assertNested(observation) {
        assert.equal(observation.attemptRaw, null);
        assert.equal(observation.snapshotRaw, '{broken-snapshot');
      },
    },
    {
      code: 'LOCK_TIMEOUT',
      mutate: async (fixture) => {
        fixture.held = await holdNamedLock(fixture.gameDir, 'publish.lock.d');
        fixture.releaseTimer = setTimeout(() => fixture.held.release(), 20_500);
      },
      expectedSuffixes: [
        ['--wait', '--wait-ms', '0'],
        ['--retry'],
        ['--retry'],
        ['--wait', '--wait-ms', '0'],
      ],
      assertNested(observation, seedRaw) {
        assert.equal(observation.attemptRaw, seedRaw);
      },
    },
    {
      code: 'NO_LOCK',
      mutate: async ({ attemptPath, lockPath, loop }) => {
        const oldPid = loop.serverPid;
        process.kill(oldPid, 'SIGKILL');
        await waitUntilDead(oldPid);
        fs.unlinkSync(lockPath);
        assert.equal(fs.existsSync(attemptPath), true);
      },
      expectedSuffixes: [
        ['--wait', '--wait-ms', '0'],
        ['--retry'],
        ['--retry'],
        ['--wait', '--wait-ms', '0'],
      ],
      assertNested(observation, seedRaw) {
        assert.equal(observation.attemptRaw, seedRaw);
        assert.equal(observation.lockPresent, false);
      },
    },
  ];

  for (const scenario of cases) {
    await t.test(scenario.code, { timeout: 35_000 }, async (st) => {
      let loopRef = null;
      let checkpointCalls = 0;
      const invocations = [];
      const fixture = {
        gameDir: null,
        loop: null,
        attemptPath: null,
        snapshotPath: null,
        lockPath: null,
        held: null,
        releaseTimer: null,
      };
      const setup = await setupAiFirst(st, {
        adapter: makeAdapter(),
        loopOpts: {
          waitMs: 0,
          onPublishInvoke(args) {
            invocations.push({
              args: [...args],
              attemptRaw: fs.existsSync(fixture.attemptPath)
                ? fs.readFileSync(fixture.attemptPath, 'utf8')
                : null,
              snapshotRaw: fs.existsSync(fixture.snapshotPath)
                ? fs.readFileSync(fixture.snapshotPath, 'utf8')
                : null,
              lockPresent: fs.existsSync(fixture.lockPath),
            });
          },
          async attemptPendingCheckpoint() {
            checkpointCalls += 1;
            await scenario.mutate(fixture);
          },
        },
      });
      loopRef = setup.loop;
      Object.assign(fixture, {
        gameDir: setup.gameDir,
        loop: loopRef,
        attemptPath: path.join(setup.gameDir, '.publish-attempt.json'),
        snapshotPath: path.join(setup.gameDir, 'ui-snapshot.json'),
        lockPath: path.join(setup.gameDir, 'lock.json'),
      });
      st.after(async () => {
        if (fixture.releaseTimer) clearTimeout(fixture.releaseTimer);
        if (fixture.held) {
          fixture.held.release();
          await fixture.held.done.catch(() => {});
        }
      });
      const engine = readJson(path.join(setup.gameDir, 'state.json'));
      const seed = {
        body: { publishId: 1, messages: [{ type: 'narration', text: `pending-${scenario.code}` }] },
        expectedGameEpoch: gameEpochOf(engine.sessionToken),
      };
      const seedRaw = JSON.stringify(seed);
      fs.writeFileSync(fixture.attemptPath, seedRaw);
      const turnPath = path.join(setup.gameDir, '.turn.json');
      const running = startRun(loopRef);
      const outcome = await Promise.race([
        running.then(
          () => ({ type: 'resolved' }),
          (error) => ({ type: 'rejected', error }),
        ),
        waitForUserSnapshot(setup.gameDir, 27_000).then(() => ({ type: 'continued' })),
      ]);
      if (outcome.type === 'continued') await stopRun(loopRef, running);

      assert.equal(checkpointCalls, 1, `${scenario.code} did not cross the nested retry checkpoint exactly once`);
      assert.equal(outcome.type, 'continued', `${scenario.code} escaped instead of re-entering the matrix: ${JSON.stringify({code:outcome.error?.code,message:outcome.error?.message,details:outcome.error?.details})}`);
      const expectedArgs = scenario.expectedSuffixes.map((suffix) => ['--from', turnPath, ...suffix]);
      assert.deepEqual(invocations.slice(0, expectedArgs.length).map((entry) => entry.args), expectedArgs);
      scenario.assertNested(invocations[1], seedRaw);
      assert.equal(fs.existsSync(fixture.attemptPath), false, `${scenario.code} left an unresolved attempt`);
      const history = readJson(fixture.snapshotPath).history ?? [];
      const recordedPendingBodies = history.filter((entry) => (
        entry.payload?.messages?.some((message) => message.text === `pending-${scenario.code}`)
      ));
      const pendingBodyShouldPublish = scenario.code === 'LOCK_TIMEOUT' || scenario.code === 'NO_LOCK';
      assert.equal(
        recordedPendingBodies.length,
        pendingBodyShouldPublish ? 1 : 0,
        `${scenario.code} published the pending body an incorrect number of times`,
      );
      if (pendingBodyShouldPublish) {
        assert.deepEqual(recordedPendingBodies[0].payload, {
          messages: [{ type: 'narration', text: `pending-${scenario.code}` }],
        });
      }
      const metric = readJson(path.join(setup.gameDir, 'loop-state.json')).metrics
        .find((entry) => entry.playerId === 'p1');
      assert.equal(metric.outcome, 'accepted');
      assert.equal(Object.hasOwn(metric, 'publishError'), false, `${scenario.code} polluted the recovered metric`);
    });
  }
});

test('BAD_ATTEMPT deletes only the corrupt record, resyncs state, and republishes view-only', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter() });
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), '{broken-json');
  const running = startRun(loop);

  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'BAD_ATTEMPT recovery did not resume play');
  await stopRun(loop, running);

  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(Number.isInteger(snapshot.view.handNo), true);
});

test('BAD_SNAPSHOT verifies the server, removes the corrupt snapshot, and republishes once', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter() });
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), '{broken-snapshot');
  const running = startRun(loop);

  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'BAD_SNAPSHOT recovery did not resume play');
  await stopRun(loop, running);

  const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(Number.isInteger(snapshot.view.handNo), true);
  assert.equal(Number.isInteger(snapshot.publishId), true);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
});

// 안쪽 waitWhileRunning 예산이 25s인데 바깥이 35s였다. 러너에서 21.3s로 측정돼 여유가
// 1.6배뿐이었다 — 같은 파일의 publish-matrix 테스트가 쓰는 120s로 맞춘다.
test('LOCK_TIMEOUT retries the same publish once after the competing publisher releases', { timeout: 120_000 }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter(), loopOpts: { waitMs: 0 } });
  const held = await holdNamedLock(gameDir, 'publish.lock.d');
  t.after(async () => {
    held.release();
    await held.done.catch(() => {});
  });
  const running = startRun(loop);
  // Release only after the loop has actually timed out on the held lock. A
  // wall-clock 20.5s hold misses LOCK_TIMEOUT when Windows bootstrap is slower
  // than the hold.
  await waitWhileRunning(
    running,
    () => readLoopLog(gameDir).some((entry) => entry.event === 'publish-recovery' && entry.code === 'LOCK_TIMEOUT'),
    'LOCK_TIMEOUT recovery was not logged',
    25_000,
  );
  held.release();
  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'LOCK_TIMEOUT retry did not resume play', 25_000);
  await stopRun(loop, running);

  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  assert.equal(Number.isInteger(readJson(path.join(gameDir, 'ui-snapshot.json')).view.handNo), true);
});

function throwPublishIdReused() {
  const error = new Error('publishId reused');
  error.code = 'PUBLISH_ID_REUSED';
  throw error;
}

test('PUBLISH_ID_REUSED recovers once with a fresh-id republish', { timeout: 30_000 }, async (t) => {
  let arm = false;
  let publishes = 0;
  const { gameDir, loop } = await setupAiFirst(t, {
    adapter: makeAdapter(),
    loopOpts: {
      waitMs: 0,
      onPublishInvoke() {
        if (!arm) return;
        publishes += 1;
        if (publishes === 1) throwPublishIdReused();
      },
    },
  });
  arm = true;
  const running = startRun(loop);
  await waitWhileRunning(
    running,
    () => readLoopLog(gameDir).some((entry) => (
      entry.event === 'publish-recovery' && entry.code === 'PUBLISH_ID_REUSED' && entry.mode === 'fresh-id-republish'
    )),
    'fresh-id-republish did not recover',
    10_000,
  );
  await stopRun(loop, running);
  assert.ok(publishes >= 2);
  assert.equal(readLoopLog(gameDir).filter((entry) => (
    entry.event === 'publish-recovery' && entry.mode === 'fresh-id-republish'
  )).length, 1);
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  assert.equal(notices.includes('publishId 재사용 감지: 새 id로 재게시'), true);
});

test('PUBLISH_ID_REUSED twice throws without a second recovery', { timeout: 30_000 }, async (t) => {
  let arm = false;
  const { gameDir, loop } = await setupAiFirst(t, {
    adapter: makeAdapter(),
    loopOpts: {
      waitMs: 0,
      onPublishInvoke() {
        if (arm) throwPublishIdReused();
      },
    },
  });
  arm = true;
  const running = startRun(loop);
  const outcome = await running.then(
    () => ({ type: 'resolved' }),
    (error) => ({ type: 'rejected', error }),
  );
  assert.equal(outcome.type, 'rejected');
  assert.equal(outcome.error.code, 'PUBLISH_ID_REUSED');
  assert.equal(readLoopLog(gameDir).filter((entry) => (
    entry.event === 'publish-recovery' && entry.mode === 'fresh-id-republish'
  )).length, 1);
});

test('NO_LOCK restarts on the persisted actual port and retries without rerunning the step', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter(), loopOpts: { waitMs: 0 } });
  const lockPath = path.join(gameDir, 'lock.json');
  const oldLock = readJson(lockPath);
  process.kill(oldLock.serverPid, 'SIGKILL');
  await waitUntilDead(oldLock.serverPid);
  fs.unlinkSync(lockPath);
  const running = startRun(loop);

  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'NO_LOCK recovery did not resume play', 6_000);
  await stopRun(loop, running);

  const recovered = readJson(lockPath);
  assert.equal(recovered.port, oldLock.port);
  assert.notEqual(recovered.serverPid, oldLock.serverPid);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
});

test('PUBLISH_FAILED after the owned server dies restarts it and retries the recorded attempt', { timeout: 20_000 }, async (t) => {
  const adapter = makeAdapter();
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  const oldPid = loop.serverPid;
  const oldPort = readJson(path.join(gameDir, 'lock.json')).port;
  process.kill(oldPid, 'SIGKILL');
  await waitUntilDead(oldPid);

  await runUntilUserBoundary(loop, gameDir);

  assert.notEqual(loop.serverPid, oldPid);
  assert.equal(readJson(path.join(gameDir, 'lock.json')).port, oldPort, 'D9 restarted on a new random port');
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'server-recovered'), true);
});

test('D9 rejects a healthy listener unless pid, port, token auth, startTime, and lock identity all bind', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter() });
  const oldLock = readJson(path.join(gameDir, 'lock.json'));
  process.kill(oldLock.serverPid, 'SIGKILL');
  await waitUntilDead(oldLock.serverPid);
  const foreign = await startHealthOnlyServer();
  t.after(() => terminateIfAlive(foreign.child));
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    serverPid: foreign.child.pid,
    port: foreign.port,
    sessionToken: oldLock.sessionToken,
  }));

  await assert.rejects(
    loop.run(),
    (error) => error.code === 'SERVER_AUTH_FAILED',
  );

  assert.doesNotThrow(() => process.kill(foreign.child.pid, 0));
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), true);
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'server-recovered'), false);
});

test('PUBLISH_REJECTED verifies the live relay then retries the exact recorded body once', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter() });
  const oldLock = readJson(path.join(gameDir, 'lock.json'));
  process.kill(oldLock.serverPid, 'SIGKILL');
  await waitUntilDead(oldLock.serverPid);
  const relayLog = path.join(os.tmpdir(), `holdem-reject-once-${process.pid}-${Date.now()}.jsonl`);
  const relay = await startRejectOnceRelay(oldLock.sessionToken, relayLog);
  t.after(async () => {
    await terminateIfAlive(relay.child);
    try { fs.unlinkSync(relayLog); } catch { /* absent */ }
  });
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    serverPid: relay.child.pid,
    port: relay.port,
    sessionToken: oldLock.sessionToken,
  }));
  const running = startRun(loop);

  const requests = await waitWhileRunning(running, () => {
    if (!fs.existsSync(relayLog)) return null;
    const rows = fs.readFileSync(relayLog, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
    const publishes = rows.filter((row) => row.type === 'publish');
    return publishes.length >= 2 ? publishes : null;
  }, 'PUBLISH_REJECTED was not retried against the verified relay', 5_000);

  assert.equal(requests[1].raw, requests[0].raw, 'retry changed publishId or recorded body');
  await waitWhileRunning(
    running,
    () => !fs.existsSync(path.join(gameDir, '.publish-attempt.json')),
    'verified retry did not clear the recorded attempt after ack',
  );
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  await stopRun(loop, running);
});

test('user timeouts repeat wait-only indefinitely and never force-default before the submitted raise', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 30 } });
  const running = startRun(loop);

  await waitWhileRunning(running, () => (
    readLoopLog(gameDir).filter((entry) => entry.event === 'user-wait-timeout').length >= 3
  ), 'three user wait-only timeouts were not observed', 3_000 * WIN32_SCALE);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const action = preferredUserAction(snapshot.view.legal);
  assert.equal(action.action, 'raise', 'fixture must distinguish a real user action from force-default');
  assert.deepEqual(await postUserAction(lock, action), { status: 200, body: { ok: true } });
  const applied = await waitWhileRunning(
    running,
    () => waitForUserAction(gameDir, (entry) => entry.action === 'raise'),
    'submitted user raise was not applied',
    3_000 * WIN32_SCALE,
  );
  assert.equal(applied.decisionId, action.decisionId);

  await stopRun(loop, running);
  const userActions = [
    ...(readJson(path.join(gameDir, 'state.json')).hand?.actions ?? []),
    ...(readJson(path.join(gameDir, 'state.json')).lastHand?.actions ?? []),
  ].filter((entry) => entry.playerId === 'user');
  assert.equal(userActions[0].action, 'raise');
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'user-force-default'), false);
});

test('wait-only child supervision exceeds waitMs plus network margin (the default 60s wait is not capped at 30s)', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'wait-only timeout vs child rejection races under Windows ACL/child cost')) return;
  const { gameDir, loop } = await setupUserFirst(t, {
    loopOpts: { waitMs: 2_000, childTimeoutMs: 1_000, waitNetworkMarginMs: 500 },
  });
  const started = Date.now();
  const running = startRun(loop);
  const outcome = await Promise.race([
    running.then(
      () => ({ type: 'resolved' }),
      (error) => ({ type: 'rejected', error }),
    ),
    waitFor(
      () => readLoopLog(gameDir).some((entry) => entry.event === 'user-wait-timeout'),
      'declared user wait did not reach its own timeout',
      5_000,
    ).then(() => ({ type: 'wait-timeout' })),
  ]);
  if (outcome.type === 'wait-timeout') await stopRun(loop, running);

  assert.equal(outcome.type, 'wait-timeout');
  assert.equal(Date.now() - started >= 1_800, true, 'child supervisor killed wait before waitMs');
});

// Windows performs process/privacy proofs around real relay startup and cleanup.
// This is a rejection-integrity test, not a 15-second latency contract.
test('user action·amount의 잘못된 shape는 HTTP에서 거부되고 engine argv로 넘어가지 않는다', { timeout: process.platform === 'win32' ? 60_000 : 15_000 }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 35 } });
  const running = startRun(loop);
  let current = await waitForUserSnapshot(gameDir);
  const decisionId = current.snapshot.view.legal.decisionId;
  const invalids = [
    { decisionId, action: '--force-default' },
    { decisionId, action: 'raise', amount: '--force-default' },
    { decisionId, action: 'raise', amount: 1.5 },
    { decisionId, action: 'raise', amount: 0 },
    { decisionId, action: 'fold', amount: 1 },
  ];

  for (const payload of invalids) {
    assert.deepEqual(await postUserAction(current.lock, payload), { status: 400, body: { ok: false, code: 'BAD_ACTION' } });
    assert.equal((readJson(path.join(gameDir, 'state.json')).hand?.actions ?? []).length, 0,
      `invalid payload reached engine mutation: ${JSON.stringify(payload)}`);
    current = await waitForUserSnapshot(gameDir);
    assert.equal(current.snapshot.view.legal.decisionId, decisionId);
  }

  const valid = preferredUserAction(current.snapshot.view.legal);
  await postUserAction(current.lock, valid);
  const applied = await waitWhileRunning(
    running,
    () => waitForUserAction(gameDir, (entry) => entry.decisionId === decisionId),
    'valid user action was not accepted after invalid payloads',
  );
  assert.equal(applied.action, valid.action);
  await stopRun(loop, running);
});

test('stale user decision is discarded and the same current decision is re-waited', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 35 } });
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const current = snapshot.view.legal.decisionId;

  assert.deepEqual(await postUserAction(lock, {
    decisionId: `${current}-stale`, action: 'fold',
  }), { status: 409, body: { ok: false, code: 'STALE_DECISION' } });
  await waitWhileRunning(running, () => (
    readLoopLog(gameDir).filter((entry) => entry.event === 'user-wait-timeout').length >= 2
  ), 'sidecar did not continue waiting after a stale action');
  assert.equal((readJson(path.join(gameDir, 'state.json')).hand?.actions ?? []).length, 0);

  const refreshed = await waitForUserSnapshot(gameDir);
  assert.equal(refreshed.snapshot.view.legal.decisionId, current);
  const action = preferredUserAction(refreshed.snapshot.view.legal);
  await postUserAction(refreshed.lock, action);
  await waitWhileRunning(
    running,
    () => waitForUserAction(gameDir, (entry) => entry.decisionId === current),
    'current user action was not accepted after stale discard',
  );
  await stopRun(loop, running);
});

test('illegal user action resynchronizes, narrates, and waits again without folding the user', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 40 } });
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const legal = snapshot.view.legal;
  const illegal = {
    decisionId: legal.decisionId,
    action: 'raise',
    amount: legal.maxRaiseTo + 1,
  };
  assert.deepEqual(await postUserAction(lock, illegal), { status: 200, body: { ok: true } });

  await waitWhileRunning(running, () => (
    narrationItems(gameDir).some((item) => item.code === 'ILLEGAL_RETRY')
  ), 'illegal-action narration was not published');
  assert.equal((readJson(path.join(gameDir, 'state.json')).hand?.actions ?? []).length, 0);
  const refreshed = await waitForUserSnapshot(gameDir);
  assert.equal(refreshed.snapshot.view.legal.decisionId, legal.decisionId);
  const action = preferredUserAction(refreshed.snapshot.view.legal);
  await postUserAction(refreshed.lock, action);
  await waitWhileRunning(
    running,
    () => waitForUserAction(gameDir, (entry) => entry.decisionId === legal.decisionId),
    'user action was not accepted after illegal-action resync',
  );
  await stopRun(loop, running);
});

test('user VERSION_MISMATCH republishes the authoritative decision with narration and re-waits', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 40 } });
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const staleVersion = readJson(path.join(gameDir, 'state.json')).stateVersion;
  const externallyChanged = readJson(path.join(gameDir, 'state.json'));
  externallyChanged.stateVersion += 1;
  fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(externallyChanged));
  await postUserAction(lock, preferredUserAction(snapshot.view.legal));

  await waitWhileRunning(running, () => (
    narrationItems(gameDir).some((item) => item.code === 'RESYNC')
  ), 'VERSION_MISMATCH narration was not published');
  assert.equal(readJson(path.join(gameDir, 'state.json')).stateVersion, staleVersion + 1);
  assert.equal((readJson(path.join(gameDir, 'state.json')).hand?.actions ?? []).length, 0);
  const refreshed = await waitForUserSnapshot(gameDir);
  await postUserAction(refreshed.lock, { ...preferredUserAction(refreshed.snapshot.view.legal), requestId: 'version-correction' });
  await waitWhileRunning(
    running,
    () => waitForUserAction(gameDir),
    'user action was not accepted after VERSION_MISMATCH resync',
  );
  await stopRun(loop, running);
});

test('REQ-007: a moved engine decision consumes a VERSION_MISMATCH receipt without another effect', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t);
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const action = preferredUserAction(snapshot.view.legal);
  const before = readJson(path.join(gameDir, 'state.json'));
  const args = ['step', 'user', action.action];
  if (action.amount !== undefined) args.push(String(action.amount));
  args.push('--expect-version', String(before.stateVersion));
  await cliJson(gameDir, args);
  assert.equal((await postUserAction(lock, { ...action, requestId: 'moved-decision' })).status, 200);
  const receiptFile = path.join(gameDir, 'ui-action-receipt.json');
  await waitWhileRunning(running, () => fs.existsSync(receiptFile) && readJson(receiptFile).phase === 'consumed',
    'moved decision did not consume the stale receipt', 3_000 * WIN32_SCALE);
  assert.equal(readJson(receiptFile).reason, 'VERSION_MISMATCH');
  await stopRun(loop, running);
  const after = readJson(path.join(gameDir, 'state.json'));
  const original = after.handNo === before.handNo && after.hand ? after.hand : after.lastHand;
  assert.equal(original.actions.filter((row) => row.decisionId === action.decisionId).length, 1);
});

test('REQ-007: sidecar synchronizes an engine-applied action after lost publish and applies it once', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let interrupted = false;
  let fixtureDir;
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: {
    onPublishInvoke() {
      const envelope = readJson(path.join(fixtureDir, '.turn.json'));
      if (!interrupted && envelope.actionAck?.reason === 'ACTION_APPLIED') {
        interrupted = true;
        throw Object.assign(new Error('engine applied before publisher ran'), { code: 'INJECTED_PUBLISH_LOSS' });
      }
    },
  } });
  fixtureDir = gameDir;
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const receiptFile = path.join(gameDir, 'ui-action-receipt.json');
  const illegal = { decisionId: snapshot.view.legal.decisionId, requestId: 'rejected-before-loss',
    action: 'raise', amount: snapshot.view.legal.maxRaiseTo + 1 };
  assert.equal((await postUserAction(lock, illegal)).status, 200);
  await waitWhileRunning(running, () => fs.existsSync(receiptFile) && readJson(receiptFile).phase === 'rejected',
    'first rejection was not published before the corrected action');
  const historicalAck = readJson(path.join(gameDir, 'ui-snapshot.json')).lastActionAck;
  assert.equal(historicalAck.requestId, illegal.requestId);
  const submitted = { ...preferredUserAction(snapshot.view.legal), requestId: 'lost-publish-request' };
  assert.equal((await postUserAction(lock, submitted)).status, 200);
  await assert.rejects(running, (error) => error.code === 'INJECTED_PUBLISH_LOSS');
  assert.equal(readJson(receiptFile).phase, 'delivered');
  assert.equal(readJson(receiptFile).rejections[0].publishId, historicalAck.publishId);
  assert.deepEqual(readJson(path.join(gameDir, 'ui-snapshot.json')).lastActionAck, historicalAck);
  const before = readJson(path.join(gameDir, 'state.json'));
  assert.equal(before.hand.actions.filter((row) => row.decisionId === submitted.decisionId).length, 1);
  const oldServerPid = loop.serverPid;
  await loop.requestStop();
  await waitUntilDead(oldServerPid);

  const resumedAdapter = makeAdapter();
  const resumed = createGameLoop({ gameDir, resolver: resolverFor(resumedAdapter), opts: { port: 0, waitMs: 30 } });
  t.after(() => resumed.requestStop());
  await resumed.resume();
  const rerun = startRun(resumed);
  await waitWhileRunning(rerun, () => readJson(receiptFile).phase === 'consumed', 'old receipt did not retire after engine synchronization', 5_000 * WIN32_SCALE);
  const recoveredReceipt = readJson(receiptFile);
  assert.equal(recoveredReceipt.requestId, submitted.requestId);
  assert.equal(recoveredReceipt.reason, 'DECISION_ADVANCED');
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).lastActionAck, undefined);
  // The durable server commit precedes the publisher's response. Let resume finish
  // that response and enter the loop before requesting a graceful fixture stop.
  await waitWhileRunning(rerun, () => resumedAdapter.decideCalls.length > 0, 'synchronized view did not reach the AI turn');
  await stopRun(resumed, rerun);
  const engine = readJson(path.join(gameDir, 'state.json'));
  const original = engine.handNo === before.handNo && engine.hand ? engine.hand : engine.lastHand;
  assert.equal(original.actions.filter((row) => row.decisionId === submitted.decisionId).length, 1,
    'restart applied the same request a second time');
  const restored = await startExternalServer(gameDir, before.sessionToken);
  t.after(() => terminateIfAlive(restored.child));
  const status = await fetch(`http://127.0.0.1:${restored.lock.port}/api/action-status?token=${before.sessionToken}`);
  assert.equal(status.status, 200, 'the retired receipt must restore after its historical anchor was cleared');
  await status.text();
  await terminateIfAlive(restored.child);
});

test('REQ-007: sidecar rejection survives restart and a corrected new request resumes controls', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t);
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const decisionId = snapshot.view.legal.decisionId;
  const submitted = { decisionId, requestId: 'illegal-request', action: 'raise', amount: snapshot.view.legal.maxRaiseTo + 1 };
  await postUserAction(lock, submitted);
  const receiptFile = path.join(gameDir, 'ui-action-receipt.json');
  await waitWhileRunning(running, () => fs.existsSync(receiptFile) && readJson(receiptFile).phase === 'rejected', 'sidecar did not persist a rejection');
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).lastActionAck.reason, 'ILLEGAL_ACTION');
  await stopRun(loop, running);

  const resumed = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 30 } });
  t.after(() => resumed.requestStop());
  await resumed.resume();
  const rerun = startRun(resumed);
  const refreshed = await waitForUserSnapshot(gameDir);
  assert.equal((await postUserAction(refreshed.lock, submitted)).body.code, 'ACTION_REJECTED');
  assert.equal((await postUserAction(refreshed.lock, {
    ...preferredUserAction(refreshed.snapshot.view.legal), requestId: 'corrected-request',
  })).status, 200);
  await waitWhileRunning(rerun, () => waitForUserAction(gameDir, (row) => row.decisionId === decisionId), 'corrected request was not applied');
  await stopRun(resumed, rerun);
});

test('user waitError restarts a dead server, republishes view-only, and re-waits for the action', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 1_000 } });
  const oldPid = loop.serverPid;
  const running = startRun(loop);
  await waitForUserSnapshot(gameDir);
  process.kill(oldPid, 'SIGKILL');
  await waitUntilDead(oldPid);

  await waitWhileRunning(running, () => (
    loop.serverPid !== null && loop.serverPid !== oldPid
      && readLoopLog(gameDir).some((entry) => entry.event === 'user-view-republished')
  ), 'waitError recovery did not restart and republish', 6_000);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir, 6_000);
  await postUserAction(lock, preferredUserAction(snapshot.view.legal));
  await waitWhileRunning(
    running,
    () => waitForUserAction(gameDir),
    'user action was not accepted after waitError recovery',
    6_000,
  );
  await stopRun(loop, running);
  const events = readLoopLog(gameDir).map((entry) => entry.event);
  assert.equal(events.includes('user-wait-error'), true);
  assert.equal(events.includes('server-recovered'), true);
  assert.equal(events.includes('user-view-republished'), true);
});

// #320 D9: the user wait is reached through out-of-process children (resume-check, engine steps,
// publishes). The engine's random first button chose how many: the user first (one publish), after one
// AI fold, or after both AIs fold and a whole hand ends (six publishes, three decisions, a coach pass),
// and the unscaled 3 s wait cut the long path on slow Windows runners. The test proves the foreign
// listener is refused after the wait, so the button is pinned to the shortest path (the new hand moves
// it to the user, who acts first three-handed) and the wait for it uses the file's platform scale. The
// refusal itself is one identity read and two requests (0.2-0.5 s on Windows), so its 5 s bound stays.
test('user waitError rejects a foreign healthy listener before any step republish reaches it', { timeout: 15_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const initialized = await initGame(gameDir);
  const statePath = path.join(gameDir, 'state.json');
  const engine = readJson(statePath);
  assert.deepEqual(engine.seats.map((seat) => seat.playerId), ['user', 'p1', 'p2']);
  fs.writeFileSync(statePath, JSON.stringify({ ...engine, button: 2 }));
  writeLoopStateFixture(gameDir, initialized.sessionToken);
  const controlPath = path.join(os.tmpdir(), `holdem-wait-control-${process.pid}-${Date.now()}`);
  const requestLog = path.join(os.tmpdir(), `holdem-wait-foreign-${process.pid}-${Date.now()}.log`);
  const foreign = await startToggleAuthRelay(initialized.sessionToken, controlPath, requestLog);
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    serverPid: foreign.child.pid,
    port: foreign.port,
    sessionToken: initialized.sessionToken,
  }));
  const adapter = makeAdapter();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 1_000 },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(foreign.child);
    try { fs.unlinkSync(requestLog); } catch { /* absent */ }
    try { fs.unlinkSync(controlPath); } catch { /* absent */ }
  });
  await loop.resume();
  const running = startRun(loop);
  await waitWhileRunning(
    running,
    () => fs.existsSync(requestLog) && fs.readFileSync(requestLog, 'utf8').includes('GET /api/wait-action'),
    'toggle relay did not enter the user wait',
    3_000 * WIN32_SCALE,
  );
  assert.equal(adapter.decideCalls.length, 0, 'the pinned button lets the user act first');
  const publishesBeforeForeignMode = fs.readFileSync(requestLog, 'utf8')
    .split('\n').filter((line) => line === 'POST /api/publish').length;

  fs.writeFileSync(controlPath, 'foreign');

  const outcome = await Promise.race([
    running.then(
      () => ({ type: 'resolved' }),
      (error) => ({ type: 'rejected', error }),
    ),
    waitFor(
      () => fs.existsSync(requestLog)
        && fs.readFileSync(requestLog, 'utf8').split('\n')
          .filter((line) => line === 'POST /api/publish').length > publishesBeforeForeignMode,
      'foreign listener neither received a republish nor was rejected',
      5_000,
    ).then(() => ({ type: 'foreign-publish' })),
  ]);
  if (outcome.type === 'foreign-publish') {
    await loop.requestStop();
    await running.catch(() => {});
  }

  assert.equal(outcome.type, 'rejected');
  assert.equal(outcome.error.code, 'SERVER_AUTH_FAILED');
  const requests = fs.existsSync(requestLog) ? fs.readFileSync(requestLog, 'utf8') : '';
  assert.equal(
    requests.split('\n').filter((line) => line === 'POST /api/publish').length,
    publishesBeforeForeignMode,
    'foreign listener received a view-only republish after losing full identity proof',
  );
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'user-view-republished'), false);
});

// The hand coach is prospective (tools/coach-prompt.js): the prompt names the one decision to
// judge, and the sidecar, not the model, writes every row's `outcome`.
const COACH_FIXED_OUTCOME = '결과는 리플레이에서 별도로 확인하세요.';
const coachTargetOf = (prompt) => /\((d-\d+-[a-z]+-\d+)\)만 한국어/.exec(prompt ?? '')?.[1] ?? null;

test('코치는 redacted hand·stats를 reserve 전에 캡처하고 process-only hand·owner·snapshot을 120초 파이프라인에 쓴다', { timeout: 15_000 }, async (t) => {
  const events = [];
  const coachCalls = [];
  const engineCalls = [];
  const upper = makeCoachAdapter({
    rounds: [{
      raw: JSON.stringify({ handNo: 1, text: '프리플랍 폴드는 무난합니다.' }),
      onStart: () => events.push('oneshotStart'),
    }],
  });
  const setup = await setupCoachHand(t, {
    upper,
    loopOpts: {
      onEngineInvoke(args) {
        engineCalls.push(args);
        if (args[0] === 'hand' || args[0] === 'stats') events.push(`engine:${args[0]}`);
      },
      onCoachInvoke(args) {
        coachCalls.push(args);
        if (['reserve', 'bind-handle', 'accept'].includes(args[0])) events.push(`coach:${args[0]}`);
        if (args[0] === 'accept') {
          const authority = readJson(path.join(setup.gameDir, '.coach-authority.json'));
          assert.equal(fs.existsSync(authority.hands['1'].exactResultPath), true, 'accept ran before exactResultPath was written');
        }
      },
      onPublishInvoke(args) {
        if (String(args[1] ?? '').includes('.coach-')) events.push('publish:coach');
      },
    },
  });
  const { gameDir, loop } = setup;
  events.length = 0;
  coachCalls.length = 0;
  engineCalls.length = 0;
  const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  const running = startRun(loop);

  await waitForCoachNote(gameDir, 1);
  await waitForUserSnapshot(gameDir);
  await stopRun(loop, running);

  assert.deepEqual(events.slice(0, 8), [
    'engine:hand',
    'engine:hand',
    'engine:stats',
    'coach:reserve',
    'oneshotStart',
    'coach:bind-handle',
    'coach:accept',
    'publish:coach',
  ]);
  assert.equal(engineCalls.filter((args) => args[0] === 'hand' && args.includes('--redacted')).length >= 1, true);
  assert.equal(engineCalls.filter((args) => args[0] === 'hand' && args.includes('--replay')).length >= 1, true);
  const reserve = coachCalls.find((args) => args[0] === 'reserve');
  assert.ok(reserve, 'reserve was not invoked');
  const statsPath = reserve[reserve.indexOf('--stats-file') + 1];
  const snapshotPath = reserve[reserve.indexOf('--snapshot-file') + 1];
  assert.equal(path.resolve(snapshotPath), path.join(gameDir, 'ui-snapshot.json'));
  const capturedStats = fs.readFileSync(statsPath, 'utf8');
  assert.equal(upper.prompts[0].includes(capturedStats), false, 'outcome-bearing stats leaked into coach prompt');
  assert.match(upper.prompts[0], /hand 1 \(redacted\):/);
  assert.doesNotMatch(upper.prompts[0], /hand 1 \(replay\):/);
  assert.ok(coachTargetOf(upper.prompts[0]), 'the prompt names the one decision to judge');
  assert.equal(upper.starts[0].timeoutMs, 120_000);
  for (const args of coachCalls.filter((args) => ['heartbeat', 'reserve', 'bind-handle', 'accept'].includes(args[0]))) {
    assert.equal(args[args.indexOf('--owner') + 1], owner, `${args[0]} minted a per-hand owner`);
    assert.equal(args[args.indexOf('--game-dir') + 1], gameDir, `${args[0]} omitted --game-dir`);
  }
  for (const args of engineCalls.filter((args) => args[0] === 'hand' || args[0] === 'stats')) {
    assert.equal(args[args.indexOf('--game-dir') + 1], gameDir, `${args[0]} omitted --game-dir`);
  }
  const authority = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.equal(authority.activeOwnerSessionId, owner);
  assert.ok(authority.publishedSeals['1']);
  assert.equal(authority.retiredAttempts.every((row) => row.ownerSessionId === owner), true);
});

// #192 O4-rest 6 (design memo §5 "새 loop + 구 CLI"): a new loop instance always passes
// `--spawn-evidence`/`--accept-evidence` to the coach CLI, but a CLI build that predates E3
// never learned about either flag — `test/helpers/old-coach-cli-shim.mjs` strips both before
// delegating to the real CLI (for `reserve`/`begin-owner`/`bind-handle`, whose *current* CLI
// argv layer now requires `--spawn-evidence 1` and would otherwise reject the stripped call
// outright, it calls the real module implementation directly instead, exactly as an old
// `cliMain` would have). The resulting row carries neither stamp — d (`NOT_SPAWNED`, gated on
// `spawnEvidence === 1`) and f (`ACCEPT_EVIDENCE`, gated on a recorded `acceptEvidence`) can
// never apply to it — while the ordinary live-handle close (b/c/e's shared identity path, `a`)
// is completely unaffected by either flag and still closes the hand normally end to end.
test('#192 O4: 새 loop가 구 CLI shim을 쓰면 예약에 stamp가 남지 않아도 코치 처리는 정상 종료된다', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const upper = makeCoachAdapter();
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    loopOpts: { coachCliPath: OLD_COACH_CLI_SHIM },
  });
  const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  const running = startRun(loop);

  await waitForCoachNote(gameDir, 1);
  await waitForUserSnapshot(gameDir);
  await stopRun(loop, running);

  const authority = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.ok(authority.publishedSeals['1'], '구 CLI shim을 통과한 코치 처리가 hand 1을 게시하지 못했다');
  const row = authority.retiredAttempts.find((entry) => entry.handNo === 1 && entry.ownerSessionId === owner);
  assert.ok(row, '구 CLI shim을 통과한 예약이 retiredAttempts에 없다');
  assert.notEqual(row.spawnEvidence, 1, '구 CLI shim을 쓴 예약인데 authority에 spawnEvidence stamp가 남았다');
  assert.equal(
    row.acceptEvidence == null,
    true,
    '구 CLI shim을 쓴 accept인데 authority에 acceptEvidence stamp가 남았다',
  );
});

test('코치 프롬프트는 상대 카드·정책·아키타입을 담지 않고 deny는 진행 중 카드·정책·아키타입을 유지한다', { timeout: 40_000 }, async (t) => {
  async function runOnce(replayReveal) {
    let forbiddenFile = null;
    let inProgressHoles = null;
    const upper = makeCoachAdapter({
      rounds: [{ raw: JSON.stringify({ handNo: 1, text: '공개 액션만 보면 무난한 폴드입니다.' }) }],
    });
    const { gameDir, loop } = await setupCoachHand(t, {
      upper,
      bootstrap: { replayReveal },
      loopOpts: {
        onCoachInvoke(args) {
          if (args[0] === 'accept' || args[0] === 'defer') {
            const idx = args.indexOf('--forbidden-file');
            if (idx !== -1) forbiddenFile = args[idx + 1];
          }
        },
        async coachCaptureCheckpoint() {
          const state = readJson(path.join(gameDir, 'state.json'));
          inProgressHoles = state.hand?.holes ?? null;
          const denyPath = path.join(gameDir, '.coach-deny-1.json');
          if (fs.existsSync(denyPath) && !forbiddenFile) forbiddenFile = denyPath;
        },
      },
    });
    const players = readJson(path.join(gameDir, 'players.json'));
    const villain = players.find((player) => player.playerId === 'p1');
    Object.assign(villain, {
      archetype: 'PRIVATE_ARCHETYPE_SENTINEL',
      personality: 'PRIVATE_PERSONALITY_SENTINEL',
      bluffFreq: 0.731927,
      threeBetFreq: 0.418263,
      tiltProne: true,
      policy: { policyId: 'PRIVATE_POLICY_ID', configDigest: 'ab'.repeat(32) },
    });
    fs.writeFileSync(path.join(gameDir, 'players.json'), JSON.stringify(players));
    const running = startRun(loop);
    await waitForCoachNote(gameDir, 1);
    if (!forbiddenFile) {
      const denyPath = path.join(gameDir, '.coach-deny-1.json');
      if (fs.existsSync(denyPath)) forbiddenFile = denyPath;
    }
    await stopRun(loop, running);
    return { gameDir, upper, forbiddenFile, villain, inProgressHoles };
  }

  const all = await runOnce('all');
  const showdown = await runOnce('showdown');

  const allReplayRaw = fs.readFileSync(path.join(all.gameDir, '.coach-hand-1-replay.json'), 'utf8');
  const allRedactedRaw = fs.readFileSync(path.join(all.gameDir, '.coach-hand-1-redacted.json'), 'utf8');
  assert.equal(all.upper.prompts[0].includes(allReplayRaw), false, 'the completed replay capture is not coach input');
  assert.equal(all.upper.prompts[0].includes(allRedactedRaw), false, 'the completed redacted capture is not coach input');

  const allReplay = JSON.parse(allReplayRaw);
  const allRecord = readJson(path.join(all.gameDir, 'hands', 'hand-0001.json'));
  for (const [pid, cards] of Object.entries(allRecord.holes ?? {})) {
    if (pid === 'user') continue;
    const inReplay = allReplay.holes?.[pid] != null;
    for (const card of cards) {
      // Public in the replay or not, an opponent's cards are never decision-time input.
      assert.equal(
        all.upper.prompts[0].includes(JSON.stringify(card)),
        false,
        `all prompt carries ${pid} ${card} (replay=${inReplay})`,
      );
    }
  }

  const showdownReplayRaw = fs.readFileSync(path.join(showdown.gameDir, '.coach-hand-1-replay.json'), 'utf8');
  const showdownReplay = JSON.parse(showdownReplayRaw);
  const showdownRecord = readJson(path.join(showdown.gameDir, 'hands', 'hand-0001.json'));
  assert.equal(showdown.upper.prompts[0].includes(showdownReplayRaw), false);
  for (const [pid, cards] of Object.entries(showdownRecord.holes ?? {})) {
    if (pid === 'user') continue;
    const inReplay = showdownReplay.holes?.[pid] != null;
    for (const card of cards) {
      assert.equal(
        showdown.upper.prompts[0].includes(JSON.stringify(card)),
        false,
        `showdown prompt carries ${pid} ${card} (replay=${inReplay})`,
      );
    }
  }
  for (const run of [all, showdown]) {
    for (const literal of [run.villain.archetype, run.villain.personality, 'PRIVATE_POLICY_ID']) {
      assert.equal(run.upper.prompts[0].includes(literal), false, `the coach prompt carries ${literal}`);
    }
  }

  const allDeny = readJson(all.forbiddenFile);
  for (const literal of [all.villain.archetype, all.villain.personality, 'PRIVATE_POLICY_ID']) {
    assert.equal(allDeny.includes(literal), true, `all deny omitted ${literal}`);
  }
  const liveCards = Object.entries(all.inProgressHoles ?? {})
    .filter(([pid]) => pid !== 'user')
    .flatMap(([, cards]) => cards);
  for (const card of liveCards) {
    assert.equal(allDeny.includes(card), true, `all deny omitted in-progress card ${card}`);
  }

  const folded = (allRecord.folded ?? []).filter((pid) => pid !== 'user');
  for (const pid of folded) {
    for (const card of allRecord.holes[pid] ?? []) {
      const colliding = liveCards.includes(card);
      assert.equal(allDeny.includes(card), colliding, `all deny fold card ${card} colliding=${colliding}`);
    }
  }

  const showdownDeny = readJson(showdown.forbiddenFile);
  for (const literal of [showdown.villain.archetype, showdown.villain.personality]) {
    assert.equal(showdownDeny.includes(literal), true, `showdown deny omitted ${literal}`);
  }
  for (const pid of (showdownRecord.folded ?? []).filter((id) => id !== 'user')) {
    for (const card of showdownRecord.holes[pid] ?? []) {
      assert.equal(showdownDeny.includes(card), true, `showdown deny omitted fold card ${card}`);
    }
  }
});

test('코치 프롬프트는 완료된 redacted·replay 캡처를 인라인하지 않고 캡처 파일은 보존한다', { timeout: 15_000 }, async (t) => {
  const upper = makeCoachAdapter({
    rounds: [{ raw: JSON.stringify({ handNo: 1, text: '결정 시점 스냅샷만 사용했습니다.' }) }],
  });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    bootstrap: { replayReveal: 'all' },
  });
  const running = startRun(loop);
  await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  // The captures are still taken and kept for validation and publication; they are not model input.
  const redacted = fs.readFileSync(path.join(gameDir, '.coach-hand-1-redacted.json'), 'utf8');
  const replay = fs.readFileSync(path.join(gameDir, '.coach-hand-1-replay.json'), 'utf8');
  assert.equal(upper.prompts[0].includes(redacted), false);
  assert.equal(upper.prompts[0].includes(replay), false);
  assert.match(upper.prompts[0], /hand 1 \(redacted\):/);
  assert.doesNotMatch(upper.prompts[0], /hand 1 \(replay\):/);
  assert.match(upper.prompts[0], /결정 시점 스냅샷\(d-1-[a-z]+-\d+/);
});

test('replay에 없는 decisionId는 INVALID_COACH_OUTPUT으로 재시도한다', { timeout: 20_000 }, async (t) => {
  const rounds = [
    {
      raw: JSON.stringify({
        handNo: 1,
        text: '잘못된 결정 식별자입니다.',
        decisions: [{
          decisionId: 'd-1-flop-99',
          why: '왜 그 액션을 했는지 설명합니다.',
          outcome: '결과적으로 이 핸드가 이렇게 끝났습니다.',
          alternative: '다른 라인을 검토할 수 있었습니다.',
        }],
      }),
    },
    {
      get raw() {
        return JSON.stringify({
          handNo: 1,
          text: '올바른 결정 식별자입니다.',
          decisions: [{
            decisionId: coachTargetOf(upper.prompts[1]),
            why: '왜 그 액션을 했는지 설명합니다.',
            outcome: '결과적으로 이 핸드가 이렇게 끝났습니다.',
            alternative: '다른 라인을 검토할 수 있었습니다.',
          }],
        });
      },
    },
  ];
  const upper = makeCoachAdapter({ rounds });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    bootstrap: { replayReveal: 'all' },
  });
  const running = startRun(loop);
  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.equal(note.unavailable, undefined);
  assert.equal(upper.starts.length, 2);
  assert.ok(coachTargetOf(upper.prompts[1]), 'the retry names the one decision to judge');
  assert.equal(note.decisions[0].decisionId, coachTargetOf(upper.prompts[1]));
  assert.equal(note.decisions[0].outcome, COACH_FIXED_OUTCOME, 'the model-written outcome is replaced by the sidecar message');
});

test('폴드 상대 카드 outcome 인용은 all에서 통과하고 showdown에서 거부한다', { timeout: 40_000 }, async (t) => {
  async function runOnce(replayReveal) {
    let foldCard = null;
    const rounds = [{
      get raw() {
        return JSON.stringify({
          handNo: 1,
          text: '폴드 상대 카드를 인용합니다.',
          decisions: [{
            decisionId: coachTargetOf(upper.prompts[0]),
            why: '왜 그 액션을 했는지 설명합니다.',
            outcome: foldCard ? `상대가 ${foldCard}를 버리고 폴드했다.` : '보드만 근거로 평가한다.',
            alternative: '다른 라인을 검토할 수 있었습니다.',
          }],
        });
      },
    }, {
      raw: JSON.stringify({ handNo: 1, text: '재시도 후 카드 없이 평가합니다.' }),
    }];
    const upper = makeCoachAdapter({ rounds });
    const { gameDir, loop } = await setupCoachHand(t, {
      upper,
      // This test checks replay permission; a random next-hand card collision
      // belongs to the separate deferred-publication test below.
      bootstrap: { replayReveal, mode: 'cash-training', stack: undefined, stackBb: 100, hands: 1 },
      loopOpts: {
        async coachCaptureCheckpoint() {
          const record = readJson(path.join(gameDir, 'hands', 'hand-0001.json'));
          const folded = (record.folded ?? []).find((pid) => pid !== 'user');
          foldCard = folded ? record.holes[folded][0] : record.holes.p1[0];
        },
      },
    });
    const running = startRun(loop);
    const note = await waitForCoachNote(gameDir, 1);
    await running;
    return { note, starts: upper.starts.length, foldCard };
  }

  const all = await runOnce('all');
  assert.equal(all.note.unavailable, undefined);
  // The card is public in this replay, so the validators let the first note through; the
  // published outcome is the sidecar's fixed message, never the model's sentence.
  assert.equal(all.note.decisions[0].outcome, COACH_FIXED_OUTCOME);
  // Only the prose fields: the proof's hex digest can spell a club or diamond card by chance.
  assert.equal(JSON.stringify([all.note.text, all.note.decisions]).includes(all.foldCard), false);
  assert.equal(all.starts, 1);

  const showdown = await runOnce('showdown');
  assert.equal(showdown.note.unavailable === true || showdown.starts === 2, true);
  assert.equal(showdown.note.decisions, undefined);
});

test('진행 중 핸드와 겹치는 replay 공개 카드 인용은 deferred에 보관하고 핸드가 끝나면 게시한다', { timeout: 40_000 }, async (t) => {
  let overlapCard = null;
  const rounds = [{
    get raw() {
      return JSON.stringify({
        handNo: 1,
        text: overlapCard ? `핸드 1에서 상대 ${overlapCard} 인용` : '카드 없이 평가',
        decisions: [{
          decisionId: coachTargetOf(upper.prompts[0]),
          why: '왜 그 액션을 했는지 설명합니다.',
          outcome: overlapCard ? `폴드 상대의 ${overlapCard}가 드러났다.` : '보드만 근거로 평가한다.',
          alternative: '다른 라인을 검토할 수 있었습니다.',
        }],
      });
    },
  }];
  const upper = makeCoachAdapter({ rounds });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    bootstrap: { replayReveal: 'all' },
    loopOpts: {
      async coachCaptureCheckpoint({ handNo }) {
        if (handNo !== 1) return;
        await waitFor(() => {
          const state = readJson(path.join(gameDir, 'state.json'));
          return state.hand && state.lastHand?.handNo === 1 ? state : null;
        }, 'hand 2 was not dealt before coach deny', 8_000);
        const statePath = path.join(gameDir, 'state.json');
        const state = readJson(statePath);
        const last = state.lastHand;
        const foldPid = (last.folded ?? []).find((pid) => pid !== 'user') ?? 'p1';
        overlapCard = injectCurrentHandCard(state, last.holes[foldPid][0]);
        fs.writeFileSync(statePath, JSON.stringify(state));
      },
    },
  });
  const running = startRun(loop);

  const deferred = await waitFor(() => {
    try {
      const auth = readJson(path.join(gameDir, '.coach-authority.json'));
      return auth.deferred?.['1'] ?? null;
    } catch {
      return null;
    }
  }, 'hand 1 coach was not deferred', 10_000);
  assert.ok(deferred.note || deferred.text || deferred);
  // The deferred note already carries the sidecar's outcome; the model's sentence naming the
  // overlapping card was only ever seen by the validators.
  const deferredRow = (deferred.note ?? deferred).decisions?.[0];
  assert.equal(deferredRow?.outcome, COACH_FIXED_OUTCOME);
  assert.equal(deferredRow?.decisionId, coachTargetOf(upper.prompts[0]));
  const during = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal((during.coach ?? []).some((note) => note.handNo === 1), false);

  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  assert.equal(snapshot.view.handNo, 2);
  await postUserAction(lock, {
    decisionId: snapshot.view.legal.decisionId,
    action: 'fold',
  });
  const published = await waitForCoachNote(gameDir, 1, 10_000);
  await stopRun(loop, running);
  assert.equal(published.unavailable, undefined);
  assert.equal(published.text.includes(overlapCard), true);
  assert.equal(published.decisions[0].outcome, COACH_FIXED_OUTCOME);
  const after = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.equal(after.deferred?.['1'], undefined);
});

test('replay 범위 밖 카드 인용은 지연이 아니라 INVALID_COACH_OUTPUT 재시도다', { timeout: 20_000 }, async (t) => {
  let ghost = null;
  const rounds = [
    {
      get raw() {
        return JSON.stringify({
          handNo: 1,
          text: '알 수 없는 카드를 인용합니다.',
          decisions: [{
            decisionId: coachTargetOf(upper.prompts[0]),
            why: '왜 그 액션을 했는지 설명합니다.',
            outcome: ghost ? `상대는 ${ghost}를 가지고 있었다.` : '보드만 근거로 평가한다.',
            alternative: '다른 라인을 검토할 수 있었습니다.',
          }],
        });
      },
    },
    { raw: JSON.stringify({ handNo: 1, text: '카드 없이 재작성했습니다.' }) },
  ];
  const upper = makeCoachAdapter({ rounds });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    bootstrap: { replayReveal: 'showdown' },
    loopOpts: {
      async coachCaptureCheckpoint() {
        const record = readJson(path.join(gameDir, 'hands', 'hand-0001.json'));
        const folded = (record.folded ?? []).find((pid) => pid !== 'user') ?? 'p1';
        ghost = record.holes[folded][0];
      },
    },
  });
  const running = startRun(loop);
  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.equal(upper.starts.length, 2);
  assert.equal(note.unavailable, undefined);
  const auth = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.equal(auth.deferred?.['1'], undefined);
});

// #289: a hidden AI card quoted in another spelling — an upper-case suit or a suit
// symbol — is the same card, refused and retried like the lower-case one.
for (const [spelling, rewrite] of [
  ['upper-case suit', (card) => `${card[0]}${card[1].toUpperCase()}`],
  ['suit symbol', (card) => `${card[0]}${{ s: '♠', h: '♥', d: '♦', c: '♣' }[card[1]]}`],
]) {
  test(`replay 범위 밖 카드를 ${spelling}로 인용해도 INVALID_COACH_OUTPUT 재시도다`, { timeout: 20_000 }, async (t) => {
    let ghost = null;
    const rounds = [
      {
        get raw() {
          return JSON.stringify({
            handNo: 1,
            text: '알 수 없는 카드를 인용합니다.',
            decisions: [{
              decisionId: coachTargetOf(upper.prompts[0]),
              why: '왜 그 액션을 했는지 설명합니다.',
              outcome: ghost ? `상대는 ${rewrite(ghost)}를 가지고 있었다.` : '보드만 근거로 평가한다.',
              alternative: '다른 라인을 검토할 수 있었습니다.',
            }],
          });
        },
      },
      { raw: JSON.stringify({ handNo: 1, text: '카드 없이 재작성했습니다.' }) },
    ];
    const upper = makeCoachAdapter({ rounds });
    const { gameDir, loop } = await setupCoachHand(t, {
      upper,
      bootstrap: { replayReveal: 'showdown' },
      loopOpts: {
        async coachCaptureCheckpoint() {
          const record = readJson(path.join(gameDir, 'hands', 'hand-0001.json'));
          const folded = (record.folded ?? []).find((pid) => pid !== 'user') ?? 'p1';
          ghost = record.holes[folded][0];
        },
      },
    });
    const running = startRun(loop);
    const note = await waitForCoachNote(gameDir, 1);
    await stopRun(loop, running);
    assert.equal(upper.starts.length, 2, `${spelling} of ${ghost} was accepted`);
    assert.equal(note.text, '카드 없이 재작성했습니다.');
  });
}

test('showdown에서 진행 중 상대 Kh 인용은 deferred가 아니라 INVALID_COACH_OUTPUT 재시도다', { timeout: 20_000 }, async (t) => {
  let liveKh = null;
  const rounds = [
    {
      get raw() {
        return JSON.stringify({
          handNo: 1,
          text: liveKh ? `상대는 ${liveKh}를 가지고 있었다.` : '보드만 근거로 평가한다.',
          decisions: [{
            decisionId: coachTargetOf(upper.prompts[0]),
            why: '왜 그 액션을 했는지 설명합니다.',
            outcome: liveKh ? `라이브 상대 ${liveKh}` : '보드만 근거로 평가한다.',
            alternative: '다른 라인을 검토할 수 있었습니다.',
          }],
        });
      },
    },
    { raw: JSON.stringify({ handNo: 1, text: '카드 없이 재작성했습니다.' }) },
  ];
  const upper = makeCoachAdapter({ rounds });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    bootstrap: { replayReveal: 'showdown' },
    // p1 7c2d, user AhKd, flop 2h3h4h — completed record and its replay omit Kh.
    deck: ['7c', 'Ah', '2d', 'Kd', '2h', '3h', '4h'],
    loopOpts: {
      async coachCaptureCheckpoint({ handNo }) {
        if (handNo !== 1) return;
        await waitFor(() => {
          const state = readJson(path.join(gameDir, 'state.json'));
          return state.hand && state.lastHand?.handNo === 1 ? state : null;
        }, 'hand 2 was not dealt before live Kh deny', 8_000);
        const statePath = path.join(gameDir, 'state.json');
        const state = readJson(statePath);
        const completedCards = [
          ...Object.values(state.lastHand.holes ?? {}).flat(),
          ...(state.lastHand.board ?? []),
        ];
        assert.equal(completedCards.includes('Kh'), false);
        liveKh = injectCurrentHandCard(state, 'Kh');
        fs.writeFileSync(statePath, JSON.stringify(state));
      },
    },
  });
  const running = startRun(loop);
  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.equal(liveKh, 'Kh');
  assert.equal(upper.starts.length, 2);
  assert.equal(note.unavailable, undefined);
  assert.equal(note.text.includes('Kh'), false);
  const auth = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.equal(auth.deferred?.['1'], undefined);
});

// #290: in a multiplayer session the relay's participant-card rule is judged before the
// coach's deferral. During hand 2, a hand 1 note quoting h1's unseen card beside a card that
// hand 2 now hides is refused by that rule and retried; the retry quoting only the second
// card, public in hand 1, is the note deferred. The refusal log pins which check ran first.
test('#290 멀티 진행 중 코치는 참가자 숨은 카드 인용을 지연보다 먼저 거절한다', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  const symbols = { s: '♠', h: '♥', d: '♦', c: '♣' };
  let hidden = null;
  let overlap = null;
  const both = () => `핸드 1에서 h1이 버린 ${hidden[0]}${symbols[hidden[1]]}와 p1의 ${overlap}를 함께 봅니다.`;
  const only = () => `핸드 1에서 p1의 ${overlap}만 인용합니다.`;
  const upper = makeCoachAdapter({
    rounds: [
      { get raw() { return JSON.stringify({ handNo: 1, text: hidden ? both() : '카드 없이 평가' }); } },
      { get raw() { return JSON.stringify({ handNo: 1, text: overlap ? only() : '카드 없이 평가' }); } },
    ],
  });
  const gameDir = tmpGame();
  const coachCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), upper, ['fake coach runtime selected']),
    opts: {
      port: 0,
      waitMs: 0,
      scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      onCoachInvoke: (args) => coachCalls.push(args),
      async coachCaptureCheckpoint({ handNo }) {
        if (handNo !== 1) return;
        // The hand changes only while the loop waits on the host in hand 2: its views are
        // published and no engine step is in flight.
        await waitFor(async () => {
          const lock = readJson(path.join(gameDir, 'lock.json'));
          const response = await fetch(`http://127.0.0.1:${lock.port}/api/snapshot?token=${lock.sessionToken}`);
          const view = response.ok ? (await response.json()).view : null;
          return view?.handNo === 2 && view.legal?.toAct === 'user' ? view : null;
        }, 'hand 2 did not wait on the host before coach deny', 8_000 * WIN32_SCALE);
        const statePath = path.join(gameDir, 'state.json');
        const state = readJson(statePath);
        const record = readJson(path.join(gameDir, 'hands', 'hand-0001.json'));
        const replay = readJson(path.join(gameDir, '.coach-hand-1-replay.json'));
        assert.ok(record.folded.includes('h1') && !record.showdown, JSON.stringify(record.folded));
        hidden = record.holes.h1[0];
        // A card public in hand 1 that no person holds or sees in hand 2 goes into p1's
        // hidden hand, swapped with the deck: no view the relay checks changes.
        const seen = new Set([...state.hand.holes.user, ...state.hand.holes.h1, ...state.hand.board]);
        overlap = [...Object.values(replay.holes ?? {}).flat(), ...(replay.board ?? [])]
          .find((card) => !seen.has(card) && card !== hidden);
        assert.ok(overlap, 'hand 1 shows a card no person holds in hand 2');
        if (!state.hand.holes.p1.includes(overlap)) {
          const at = state.hand.deck.indexOf(overlap);
          assert.ok(at >= 0, `${overlap} is in the deck`);
          state.hand.deck[at] = state.hand.holes.p1[0];
          state.hand.holes.p1[0] = overlap;
          writeJsonAtomic(statePath, state);
        }
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  const setup = { ai: 1, stack: 100, replayReveal: 'all' };
  const preinitialized = await initializePreparedSession(gameDir, {
    ...setup, participants: [{ playerId: 'h1', name: '민준', participantId: 'part-1' }],
  });
  await loop.bootstrap({ ...setup, preinitialized });
  // From the user's button the deal moves it to h1: p1 posts the small blind, the user the big.
  putAiFirst(gameDir);
  await cliJson(gameDir, ['step', '--new-hand']);
  await cliJson(gameDir, ['apply', 'h1', 'fold']);
  await cliJson(gameDir, ['apply', 'p1', 'call']);
  await cliJson(gameDir, ['apply', 'user', 'check']);
  await cliJson(gameDir, ['apply', 'p1', 'check']);
  await cliJson(gameDir, ['apply', 'user', 'raise', '50']);
  const running = startRun(loop);

  const deferred = await waitFor(() => {
    try {
      return readJson(path.join(gameDir, '.coach-authority.json')).deferred?.['1'] ?? null;
    } catch {
      return null;
    }
  }, 'hand 1 coach was not deferred', 10_000 * WIN32_SCALE);
  await stopRun(loop, running);
  assert.equal(upper.starts.length, 2, 'the first note was refused and retried');
  assert.equal((deferred.note ?? deferred).text, only());
  const refused = readLoopLog(gameDir).filter((row) => row.event === 'coach-host-text-refused');
  assert.deepEqual(refused.map((row) => [row.handNo, row.code]), [[1, 'FORBIDDEN_LITERAL']]);
  assert.equal(coachCalls.filter((args) => args[0] === 'defer').length, 1);
  const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal((snapshot.coach ?? []).some((note) => note.handNo === 1), false);
});

test('SIGKILL 뒤 resume은 deferred 코치 노트를 이어 게시한다', { timeout: 40_000 }, async (t) => {
  let overlapCard = null;
  const rounds = [{
    get raw() {
      return JSON.stringify({
        handNo: 1,
        text: overlapCard ? `이어서 게시할 ${overlapCard} 인용` : '카드 없이 평가',
        decisions: [{
          decisionId: coachTargetOf(upper.prompts[0]),
          why: '왜 그 액션을 했는지 설명합니다.',
          outcome: overlapCard ? `폴드 상대 ${overlapCard}` : '보드만 근거',
          alternative: '다른 라인을 검토할 수 있었습니다.',
        }],
      });
    },
  }];
  const upper = makeCoachAdapter({ rounds });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    bootstrap: { replayReveal: 'all' },
    loopOpts: {
      async coachCaptureCheckpoint({ handNo }) {
        if (handNo !== 1) return;
        await waitFor(() => {
          const state = readJson(path.join(gameDir, 'state.json'));
          return state.hand && state.lastHand?.handNo === 1 ? state : null;
        }, 'hand 2 was not dealt before defer', 8_000);
        const statePath = path.join(gameDir, 'state.json');
        const state = readJson(statePath);
        const foldPid = (state.lastHand.folded ?? []).find((pid) => pid !== 'user') ?? 'p1';
        overlapCard = injectCurrentHandCard(state, state.lastHand.holes[foldPid][0]);
        fs.writeFileSync(statePath, JSON.stringify(state));
      },
    },
  });
  const running = startRun(loop);
  await waitFor(() => {
    try {
      return readJson(path.join(gameDir, '.coach-authority.json')).deferred?.['1'] ?? null;
    } catch {
      return null;
    }
  }, 'deferred note was not stored before stop', 10_000);
  await stopRun(loop, running);
  assert.equal((readJson(path.join(gameDir, 'ui-snapshot.json')).coach ?? []).some((note) => note.handNo === 1), false);

  const resumedUpper = makeCoachAdapter();
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), resumedUpper),
    opts: { port: 0, waitMs: 0 },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  assert.ok(readJson(path.join(gameDir, '.coach-authority.json')).deferred?.['1']);
  const resumedRun = startRun(resumed);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  await postUserAction(lock, {
    decisionId: snapshot.view.legal.decisionId,
    action: 'fold',
  });
  const published = await waitForCoachNote(gameDir, 1, 10_000);
  await stopRun(resumed, resumedRun);
  assert.equal(published.unavailable, undefined);
  assert.equal(published.text.includes(overlapCard), true);
  assert.equal(published.decisions[0].outcome, COACH_FIXED_OUTCOME);
  assert.equal(resumedUpper.starts.length, 0);
});

test('finalizing은 남은 deferred 코치 노트를 먼저 flush한다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const state = readJson(path.join(gameDir, 'state.json'));
  state.config = { ...(state.config ?? {}), replayReveal: 'all' };
  fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(state));
  const epoch = gameEpochOf(init.sessionToken);
  const owner = '11111111-1111-4111-8111-111111111111';
  const deferredNote = {
    handNo: 1,
    text: '지연됐던 노트를 종료 국면에서 게시합니다.',
    decisions: [{
      decisionId: (state.lastHand.decisions ?? []).find((row) => row.actorId === 'user')?.decisionId ?? 'd-1-preflop-0',
      why: '왜 그 액션을 했는지 설명합니다.',
      outcome: '결과적으로 이 핸드가 이렇게 끝났습니다.',
      alternative: '다른 라인을 검토할 수 있었습니다.',
    }],
  };
  writeJsonAtomic(path.join(gameDir, '.coach-authority.json'), {
    schemaVersion: 2,
    gameEpoch: epoch,
    activeOwnerSessionId: owner,
    adapterState: 'enabled',
    legacyMigrationCompleted: true,
    overfoldLease: null,
    hands: {},
    retiredAttempts: [],
    publishQueue: {},
    publishedSeals: {},
    deferred: { 1: { note: deferredNote } },
    noNewPlayTimePublishers: false,
    finalization: null,
  });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper: makeCoachAdapter(),
    stateOverrides: { ownerSessionId: owner, handNo: 1 },
  });
  await loop.resume();
  await loop.run();
  const snap = readJson(path.join(gameDir, 'ui-snapshot.json'));
  const note = (snap.coach ?? []).find((row) => row.handNo === 1);
  assert.ok(note);
  assert.equal(note.text, deferredNote.text);
  assert.deepEqual(note.decisions, deferredNote.decisions);
  assert.equal(note.unavailable, undefined);
});

test('finalizing flush에서 replay 캡처가 없으면 deferred 핸드를 unavailable로 봉인한다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const state = readJson(path.join(gameDir, 'state.json'));
  state.config = { ...(state.config ?? {}), replayReveal: 'all' };
  fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(state));
  const epoch = gameEpochOf(init.sessionToken);
  const owner = '11111111-1111-4111-8111-111111111111';
  const deferredNote = {
    handNo: 1,
    text: '지연됐지만 replay가 없어 봉인하지 못한 노트입니다.',
    decisions: [{
      decisionId: (state.lastHand.decisions ?? []).find((row) => row.actorId === 'user')?.decisionId ?? 'd-1-preflop-0',
      why: '왜 그 액션을 했는지 설명합니다.',
      outcome: '결과적으로 이 핸드가 이렇게 끝났습니다.',
      alternative: '다른 라인을 검토할 수 있었습니다.',
    }],
  };
  writeJsonAtomic(path.join(gameDir, '.coach-authority.json'), {
    schemaVersion: 2,
    gameEpoch: epoch,
    activeOwnerSessionId: owner,
    adapterState: 'enabled',
    legacyMigrationCompleted: true,
    overfoldLease: null,
    hands: {},
    retiredAttempts: [],
    publishQueue: {},
    publishedSeals: {},
    deferred: { 1: { note: deferredNote } },
    noNewPlayTimePublishers: false,
    finalization: null,
  });
  let replayCaptures = 0;
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper: makeCoachAdapter(),
    stateOverrides: { ownerSessionId: owner, handNo: 1 },
    loopOpts: {
      onEngineInvoke(args) {
        if (args[0] !== 'hand' || !args.includes('--replay')) return;
        replayCaptures += 1;
        if (replayCaptures === 1) {
          const err = new Error('flush recapture failed');
          err.code = 'HAND_RECORD';
          throw err;
        }
      },
    },
  });
  await loop.resume();
  await loop.run();
  const snap = readJson(path.join(gameDir, 'ui-snapshot.json'));
  const note = (snap.coach ?? []).find((row) => row.handNo === 1);
  assert.ok(note);
  assert.equal(note.unavailable, true);
  const { UNAVAILABLE_TEXT } = await import('../tools/coach-control.js');
  assert.equal(note.text, UNAVAILABLE_TEXT);
  const auth = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.equal(auth.deferred?.['1'], undefined);
});

test('정상 노트 proof-bearing 게시는 스냅샷 coach[].decisions를 보존한다', { timeout: 15_000 }, async (t) => {
  const rounds = [{
    get raw() {
      return JSON.stringify({
        handNo: 1,
        text: '결정 단위 피드백입니다.',
        decisions: [{
          decisionId: coachTargetOf(upper.prompts[0]),
          why: '왜 그 액션을 했는지 설명합니다.',
          outcome: '결과적으로 이 핸드가 이렇게 끝났습니다.',
          alternative: '다른 라인을 검토할 수 있었습니다.',
        }],
      });
    },
  }];
  const upper = makeCoachAdapter({ rounds });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    bootstrap: { replayReveal: 'all' },
  });
  const running = startRun(loop);
  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.ok(note.coachProof);
  assert.ok(coachTargetOf(upper.prompts[0]), 'the prompt names the one decision to judge');
  assert.equal(note.decisions[0].decisionId, coachTargetOf(upper.prompts[0]));
  assert.equal(note.decisions[0].why.includes('왜'), true);
  assert.equal(note.decisions[0].outcome, COACH_FIXED_OUTCOME);
});

test('코치 oneshot은 spawn 직후 done을 기다리기 전에 pid:startTime을 bind-handle한다', { timeout: 15_000 }, async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  let released = false;
  const order = [];
  const upper = makeCoachAdapter({
    rounds: [{
      gate,
      raw: JSON.stringify({ handNo: 1, text: '바인드 후 생성을 완료했습니다.' }),
      onStart: () => order.push('spawn'),
    }],
  });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    loopOpts: {
      onCoachInvoke(args) {
        if (args[0] !== 'bind-handle') return;
        assert.equal(released, false, 'done settled before bind-handle');
        order.push('bind');
        assert.equal(args[args.indexOf('--handle') + 1], '910000:coach-start-0');
      },
    },
  });
  const running = startRun(loop);

  await waitFor(() => order.includes('bind'), 'bind-handle was not invoked');
  released = true;
  release();
  await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);

  assert.deepEqual(order, ['spawn', 'bind']);
});

test('코치 1차 빈 text는 종료 확인 후 동일 입력 attempt 2로 교체하고 2차 실패는 generation 포함 unavailable로 봉인한다', { timeout: 15_000 }, async (t) => {
  const coachCalls = [];
  const upper = makeCoachAdapter({
    rounds: [
      { raw: JSON.stringify({ handNo: 1, text: '   ' }), terminate: { confirmed: true, reason: 'closed-one' } },
      { raw: JSON.stringify({ handNo: 1, text: '' }), terminate: { confirmed: true, reason: 'closed-two' } },
    ],
  });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    loopOpts: { onCoachInvoke: (args) => coachCalls.push(args) },
  });
  const running = startRun(loop);

  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);

  assert.equal(note.unavailable, true);
  assert.equal(upper.starts.length, 2);
  assert.equal(upper.terminations.length, 2);
  const statsRaw = fs.readFileSync(path.join(gameDir, '.coach-stats-1.json'), 'utf8');
  assert.equal(upper.prompts[0].includes(statsRaw), false);
  assert.equal(upper.prompts[1].includes(statsRaw), false);
  assert.equal(upper.prompts[0].includes('confidence'), false);
  assert.equal(upper.prompts[1].includes('confidence'), false);
  const reserves = coachCalls.filter((args) => args[0] === 'reserve');
  assert.deepEqual(reserves.map((args) => args[args.indexOf('--attempt') + 1]), ['1', '2']);
  const unavailable = coachCalls.find((args) => args[0] === 'complete-unavailable');
  assert.ok(unavailable, 'complete-unavailable was not invoked');
  assert.match(unavailable[unavailable.indexOf('--generation') + 1], /^\d+$/);
  assert.equal(unavailable[unavailable.indexOf('--snapshot-file') + 1], path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(coachCalls.filter((args) => args[0] === 'bind-handle').length, 2);
});

test('코치 terminate confirmed:false는 reason과 무관하게 교체를 금지하고 fence·adapter-disable 후 다음 핸드를 unavailable로 처리한다', { timeout: 20_000 }, async (t) => {
  const coachCalls = [];
  const upper = makeCoachAdapter({
    rounds: [{
      raw: JSON.stringify({ handNo: 1, text: '' }),
      terminate: { confirmed: false, reason: 'reason-must-not-control-the-branch' },
    }],
  });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    loopOpts: { onCoachInvoke: (args) => coachCalls.push(args) },
  });
  const running = startRun(loop);
  const first = await waitForCoachNote(gameDir, 1);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  assert.equal(snapshot.view.handNo, 2);
  await postUserAction(lock, {
    decisionId: snapshot.view.legal.decisionId,
    action: 'fold',
  });
  const second = await waitForCoachNote(gameDir, 2);
  await stopRun(loop, running);

  assert.equal(first.unavailable, true);
  assert.equal(second.unavailable, true);
  assert.equal(upper.starts.length, 1, 'confirmed:false incorrectly allowed a replacement or later spawn');
  const verbs = coachCalls.map((args) => args[0]);
  assert.equal(verbs.includes('fence'), true);
  assert.equal(verbs.includes('adapter-disable'), true);
  const completes = coachCalls.filter((args) => args[0] === 'complete-unavailable');
  assert.equal(completes.length >= 2, true);
  assert.notEqual(completes[0].indexOf('--generation'), -1, 'fenced current generation was omitted');
  assert.equal(completes.some((args) => args.indexOf('--generation') === -1), true, 'future unavailable path reserved a generation');
  assert.equal(readJson(path.join(gameDir, '.coach-authority.json')).adapterState, 'disabled');
});

test('코치 1회성 생성이 느려도 다음 핸드 publish를 막지 않는다', { timeout: 15_000 }, async (t) => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const upper = makeCoachAdapter({
    rounds: [{ gate, raw: JSON.stringify({ handNo: 1, text: '늦은 코치' }) }],
  });
  const { gameDir, loop } = await setupCoachHand(t, { upper, loopOpts: { waitMs: 200 } });
  const running = startRun(loop);

  const nextHand = await waitForUserSnapshot(gameDir);
  assert.equal(nextHand.snapshot.view.handNo, 2);
  await waitFor(() => upper.starts.length === 1, 'slow coach oneshot did not start');
  assert.equal(upper.starts.length, 1);
  assert.equal((readJson(path.join(gameDir, 'ui-snapshot.json')).coach ?? []).length, 0);

  release();
  await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.equal(upper.disposed, 1);
});

test('practiceFocus 파일이 있으면 코치 프롬프트에 인라인된다', { timeout: 15_000 }, async (t) => {
  const focusSource = path.join(os.tmpdir(), `holdem-coach-focus-${process.pid}-${Date.now()}.json`);
  fs.writeFileSync(focusSource, JSON.stringify({ focus: 'TURN_BARREL_SENTINEL' }));
  t.after(() => { try { fs.unlinkSync(focusSource); } catch { /* already gone */ } });
  const upper = makeCoachAdapter({
    rounds: [{ raw: JSON.stringify({ handNo: 1, text: '연습 포커스를 반영했습니다.' }) }],
  });
  const { gameDir, loop } = await setupCoachHand(t, { upper, practiceFocusFile: focusSource });
  const running = startRun(loop);

  await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);

  assert.equal(upper.prompts[0].includes('TURN_BARREL_SENTINEL'), true);
  assert.equal(upper.prompts[0].includes('practiceFocus'), true);
});

test('upperAdapter가 null이면 oneshot·reserve 없이 snapshot을 전달한 complete-unavailable만 거쳐 다음 핸드로 간다', { timeout: 15_000 }, async (t) => {
  const coachCalls = [];
  const { gameDir, loop, player } = await setupCoachHand(t, {
    upper: null,
    notices: ['upper unavailable from resolver'],
    loopOpts: { onCoachInvoke: (args) => coachCalls.push(args) },
  });
  const running = startRun(loop);

  const note = await waitForCoachNote(gameDir, 1);
  const nextHand = await waitForUserSnapshot(gameDir);
  await stopRun(loop, running);

  assert.equal(note.unavailable, true);
  assert.equal(nextHand.snapshot.view.handNo, 2);
  assert.equal(typeof player.oneshotStart, 'undefined');
  assert.equal(coachCalls.some((args) => args[0] === 'reserve'), false);
  const unavailable = coachCalls.find((args) => args[0] === 'complete-unavailable');
  assert.ok(unavailable);
  assert.equal(unavailable.indexOf('--generation'), -1);
  assert.equal(unavailable[unavailable.indexOf('--snapshot-file') + 1], path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(unavailable[unavailable.indexOf('--game-dir') + 1], gameDir);
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices;
  assert.equal(notices.some((notice) => notice.includes('핸드 1') && notice.includes('고정 코치 문구')), true);
});

test('playing resume은 기존 coach Q를 descriptor·turn 전에 exact path로 먼저 게시하고 sealedSkipped를 respawn하지 않는다', { timeout: 30_000 }, async (t) => {
  for (const pendingAttempt of [false, true]) {
    await t.test(pendingAttempt ? 'recorded attempt first' : 'no recorded attempt', async (st) => {
      const gameDir = tmpGame();
      const first = createGameLoop({
        gameDir,
        resolver: resolverFor(makeAdapter()),
        opts: { port: 0, waitMs: 0 },
      });
      await first.bootstrap({ ai: 1, stack: 100 });
      putAiFirst(gameDir);
      const started = JSON.parse((await execFileAsync(process.execPath, [
        CLI, 'step', '--new-hand', '--game-dir', gameDir,
      ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
      assert.equal(started.next.toAct, 'p1');
      await execFileAsync(process.execPath, [
        CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
        '--game-dir', gameDir,
      ], { encoding: 'utf8', timeout: 5_000 });
      const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
      const queued = await seedQueuedCoach(gameDir, owner, 1);
      await first.requestStop();

      if (pendingAttempt) {
        const engine = readJson(path.join(gameDir, 'state.json'));
        fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), JSON.stringify({
          body: {
            publishId: 1,
            messages: [{ type: 'narration', text: 'recorded-before-coach-Q' }],
          },
          expectedGameEpoch: gameEpochOf(engine.sessionToken),
        }));
      }

      const publishes = [];
      const upper = makeCoachAdapter();
      const resumed = createGameLoop({
        gameDir,
        resolver: resolverForCoach(makeAdapter(), upper),
        opts: {
          port: 0,
          waitMs: 0,
          onPublishInvoke: (args) => publishes.push(args),
        },
      });
      st.after(() => resumed.requestStop().catch(() => {}));

      await resumed.resume();

      const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
      assert.equal(snapshot.coach.some((note) => note.handNo === 1), true, 'resume returned before queued Q publication');
      assert.equal(readJson(path.join(gameDir, '.coach-authority.json')).publishQueue['1'], undefined);
      assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
      assert.equal(upper.starts.length, 0, 'sealedSkipped queue was respawned');
      assert.equal(publishes.length >= 1, true);
      assert.equal(publishes[0][publishes[0].indexOf('--from') + 1], queued.exactEnvelopePath);
      assert.equal(publishes[0].includes('--retry'), pendingAttempt);
      if (pendingAttempt) {
        assert.equal(publishes.some((args) => !args.includes('--retry')), true, 'queued envelope was not published after recorded body');
      }
    });
  }
});

// #192 S4 E1 계약 변경: 첫 loop의 requestStop이 성공하면 그 owner에 대한
// owner-runtime-closure 영수증(coachRuntimeClosures)이 loop-state에 남는다. 표식 없는
// legacy 예약이라도 그 owner 아래라면 c(OWNER_RUNTIME_CLOSED)만으로 released되어 halt
// 없이 진행한다. halt 의도 자체는 영수증이 전혀 없는 owner를 쓰는
// `#192 S4: 영수증 없는 handle 없는 예약은 playing resume에서 halt한다`로 옮겼다.
test('playing resume은 handle 없는 persisted coach reservation을 replacement 전에 halt한다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  const oldOwner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  await seedReservedCoach(gameDir, oldOwner, 1);
  await first.requestStop();

  assert.equal(
    readJson(path.join(gameDir, 'loop-state.json')).coachRuntimeClosures
      .some((entry) => entry.ownerSessionId === oldOwner),
    true,
    'first loop의 성공적인 requestStop이 owner closure entry를 남기지 않았다',
  );

  const player = makeAdapter();
  const upper = makeCoachAdapter();
  const calls = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(player, upper),
    opts: {
      port: 0,
      waitMs: 0,
      onCoachInvoke: (args) => calls.push(args),
      // #192 J3: this row resolves via c (the owner-runtime-closure receipt seeded above),
      // never reaching judgment g — the default is added anyway for defense-in-depth so a
      // future change to evidence ordering can't quietly make this test depend on the
      // machine's real process table.
      scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      resumeReclaimResidualMs: 50,
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  const state = await resumed.resume();

  assert.equal(state.phase, 'playing');
  assert.equal(Object.hasOwn(state, 'halt'), false);
  assert.equal(calls.filter((args) => args[0] === 'begin-owner').length, 1);
  assert.equal(
    readJson(path.join(gameDir, '.coach-authority.json')).retiredAttempts
      .find((row) => row.handNo === 1)?.cleanupState,
    'released',
  );
});

test('#192 S4: 영수증 없는 handle 없는 예약은 playing resume에서 halt한다', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  // 이 loop 인스턴스가 실제로 발급하거나 stop한 owner가 아니라, 아무도 issuedOwners에
  // 넣은 적 없는 owner 아래 예약을 심어 coachRuntimeClosures에 영수증이 전혀 남지 않게
  // 한다 (원래 halt 계약의 fixture 의도를 보존).
  const neverIssuedOwner = 'owner-never-issued-or-stopped';
  await seedReservedCoach(gameDir, neverIssuedOwner, 1);
  await first.requestStop();

  assert.equal(
    (readJson(path.join(gameDir, 'loop-state.json')).coachRuntimeClosures ?? [])
      .some((entry) => entry.ownerSessionId === neverIssuedOwner),
    false,
    'never-issued owner에 대해 closure entry가 생겼다',
  );

  const player = makeAdapter();
  const upper = makeCoachAdapter();
  const calls = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(player, upper),
    opts: {
      port: 0,
      waitMs: 0,
      onCoachInvoke: (args) => calls.push(args),
      resumeReclaimResidualMs: 50,
      // #192 O1/L1: this fixture's whole point is a genuinely unresolved handle-less row —
      // force the legacy-row scanner unavailable so the row stays unresolved regardless of
      // whether any stray `ai-holdem-*`-cwd process happens to be running on this machine.
      scanCoachRuntimeProcesses: () => Promise.resolve({ status: 'unavailable', reason: 'test-fixture' }),
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  await assert.rejects(resumed.resume(), (error) => error.code === 'COACH_HANDLE_UNRESOLVED');

  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.halt.code, 'COACH_HANDLE_UNRESOLVED');
  assert.equal(Object.hasOwn(state, 'finalization'), false);
  assert.equal(coachInvocations(calls, 'begin-owner').length, 0);
  assert.equal(player.calls.length, 0, 'player restore ran before persisted coach reclamation');
  assert.equal(upper.starts.length, 0, 'replacement coach started before persisted reservation was settled');

  const recovery = state.halt.recovery.commands[0];
  await assert205UnconfirmedCommand(gameDir, recovery);
  const released = JSON.parse((await execFileAsync(recovery.program, [...recovery.args, '--operator-confirmed', '1'], {
    encoding: 'utf8', timeout: 5_000,
  })).stdout.trim());
  assert.equal(released.cleanupState, 'released');

  const secondCalls = [];
  const second = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), makeCoachAdapter()),
    opts: {
      port: 0,
      waitMs: 0,
      onCoachInvoke: (args) => secondCalls.push(args),
      // #192 J3: the row was already released by the operator recovery command run above
      // (`persistedCoachAttempts()` skips a `cleanupState: 'released'` row entirely), so the
      // scanner is never actually reached here — the default is added anyway for
      // defense-in-depth, matching every other loop constructor in this file.
      scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    },
  });
  t.after(() => second.requestStop().catch(() => {}));
  const recovered = await second.resume();
  assert.equal(recovered.phase, 'playing');
  assert.equal(Object.hasOwn(recovered, 'halt'), false);
  assert.equal(secondCalls.filter((args) => args[0] === 'begin-owner').length, 1);
});

test('playing resume은 살아 있는 persisted coach를 회수한 뒤에만 begin-owner를 호출한다', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  const oldOwner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  const orphan = await startCoachOrphan({ ignoreTerm: false });
  t.after(() => terminateIfAlive(orphan));
  await seedRunningCoach(gameDir, oldOwner, 1, orphan);
  await first.requestStop();

  const calls = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), makeCoachAdapter()),
    opts: {
      port: 0,
      waitMs: 0,
      pollMs: 10,
      orphanTerminateGraceMs: 500 * WIN32_SCALE,
      orphanTerminateKillWaitMs: 200 * WIN32_SCALE,
      resumeReclaimResidualMs: 5_000 * WIN32_SCALE,
      onCoachInvoke: (args) => calls.push(args),
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  const state = await resumed.resume();

  assert.equal(state.phase, 'playing');
  await waitUntilDead(orphan.pid);
  const cleanupIndex = calls.findIndex((args) => args[0] === 'cleanup-result');
  const beginIndex = calls.findIndex((args) => args[0] === 'begin-owner');
  assert.equal(cleanupIndex >= 0, true);
  assert205Evidence(calls, 'IDENTITY_DEAD');
  assert.equal(beginIndex > cleanupIndex, true, 'begin-owner ran before persisted cleanup completed');
  assert.equal(
    readJson(path.join(gameDir, '.coach-authority.json')).retiredAttempts[0].cleanupState,
    'released',
  );
});

test('a paused recovery keeps the hand of a begin-owner coach and runs it on resume', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0, controlProtocolVersion: 1 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  // Hand 1 ends on a real user decision, so its coach note needs the LLM.
  putUserOnTheButton(gameDir);
  const started = await cliJson(gameDir, ['step', '--new-hand']);
  assert.equal(started.next.toAct, 'user');
  await cliJson(gameDir, ['step', 'user', 'fold', '--expect-version', String(started.stateVersion)]);
  const oldOwner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  const orphan = await startCoachOrphan({ ignoreTerm: false });
  t.after(() => terminateIfAlive(orphan));
  await seedRunningCoach(gameDir, oldOwner, 1, orphan);
  await first.requestStop();

  // The app reopens a paused game: begin-owner hands hand 1 back as a fresh
  // descriptor while the loop starts paused. The coach must wait, not vanish.
  const upper = makeCoachAdapter();
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), upper),
    opts: {
      port: 0,
      waitMs: 0,
      pollMs: 10,
      controlProtocolVersion: 1,
      startPaused: true,
      orphanTerminateGraceMs: 500 * WIN32_SCALE,
      orphanTerminateKillWaitMs: 200 * WIN32_SCALE,
      resumeReclaimResidualMs: 5_000 * WIN32_SCALE,
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  assert.equal((await resumed.resume()).phase, 'playing');
  await waitUntilDead(orphan.pid);
  const running = startRun(resumed);
  await waitFor(() => resumed.playState === 'paused', 'recovered loop parks paused');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(upper.starts.length, 0, 'no coach spawns while the recovered game is paused');
  await resumed.resumePlay();
  const note = await waitForCoachNote(gameDir, 1, 15_000 * WIN32_SCALE);
  assert.equal(note.unavailable, undefined);
  assert.match(note.text, /기본 코치 응답/);
  // The resumed loop deals on after the note; stop at the next user turn, not
  // inside that new-hand step (a stop there ends run() with STOPPING by design).
  await waitForUserSnapshot(gameDir, 15_000 * WIN32_SCALE);
  await stopRun(resumed, running);
});

test('a paused recovery that lands in finalization releases the pause and still runs its coach note', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'finalizing',
    sessionToken: init.sessionToken,
    gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner',
    startedAt: '2026-08-30T00:00:00.000Z',
    notices: [],
    metrics: [],
  }));
  // The app reopens every saved game with startPaused; a finalizing game never
  // parks, so the pause must not keep deferring the begin-owner coach work.
  const upper = makeCoachAdapter();
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper, notices: [] }),
    opts: { port: 0, controlProtocolVersion: 1, startPaused: true },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  assert.equal((await loop.resume()).phase, 'finalizing');
  assert.equal((await loop.run()).phase, 'done');
  const note = (readJson(path.join(gameDir, 'ui-snapshot.json')).coach ?? []).find((row) => row.handNo === 1);
  assert.ok(note, 'hand 1 has a coach note');
  assert.equal(note.unavailable, undefined);
  assert.match(note.text, /기본 코치 응답/);
});

test('playing resume은 완료 핸드가 있는데 coach authority가 없으면 fail closed한다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  putAiFirst(gameDir);
  const started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });
  await first.requestStop();

  const calls = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), makeCoachAdapter()),
    opts: { port: 0, waitMs: 0, onCoachInvoke: (args) => calls.push(args) },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  await assert.rejects(resumed.resume(), (error) => error.code === 'COACH_HANDLE_UNRESOLVED');
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.halt.recovery.attempts.some((row) => row.reason === 'AUTHORITY_MISSING'), true);
  assert.equal(Object.hasOwn(state, 'finalization'), false);
  assert.equal(coachInvocations(calls, 'begin-owner').length, 0);
});

test('#192 R1: policy playing resume은 완료 핸드가 있고 coach authority가 없어도 AUTHORITY_MISSING 없이 진행한다', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 0, opponentRuntime: 'policy' },
  });
  await first.bootstrap({ ai: 1, stack: 100, opponentRuntime: 'policy' });
  putAiFirst(gameDir);
  const started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });
  await first.requestStop();
  assert.equal(fs.existsSync(path.join(gameDir, '.coach-authority.json')), false);

  const calls = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 0, opponentRuntime: 'policy',
      onCoachInvoke: (args) => calls.push(args),
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  const state = await resumed.resume();
  assert.equal(state.phase, 'playing');
  assert.equal(Object.hasOwn(state, 'halt'), false);
  assert.equal(coachInvocations(calls, 'begin-owner').length, 0);
});

test('#192 R1: llm playing resume은 완료 핸드가 있는데 coach authority가 없으면 여전히 fail closed한다', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  putAiFirst(gameDir);
  const started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });
  await first.requestStop();

  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), makeCoachAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  await assert.rejects(resumed.resume(), (error) => error.code === 'COACH_HANDLE_UNRESOLVED');
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.halt.recovery.attempts.some((row) => row.reason === 'AUTHORITY_MISSING'), true);
});

test('pending coach retry 후 reconcile가 일시 불가능하면 새 publishId 없이 COACH_RECONCILE_PENDING으로 중단하고 다음 resume이 reconcile-only로 해소한다', { timeout: 30_000 }, async (t) => {
  const gameDir = tmpGame();
  const initialized = await initGame(gameDir, ['--stack', '100']);
  putAiFirst(gameDir);
  const started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });

  const external = await startExternalServer(gameDir, initialized.sessionToken);
  t.after(() => terminateIfAlive(external.child));
  const oldOwner = 'coach-owner-before-reconcile-resume';
  writeLoopStateFixture(gameDir, initialized.sessionToken, {
    handNo: 1,
    port: external.lock.port,
    ownerSessionId: oldOwner,
  });
  const queued = await seedQueuedCoach(gameDir, oldOwner, 1);
  const envelope = readJson(queued.exactEnvelopePath);
  const attempt = {
    body: { publishId: 1, coach: envelope.coach },
    expectedGameEpoch: gameEpochOf(initialized.sessionToken),
    coachAuthority: envelope.coachAuthority,
  };
  const posted = await fetch(
    `http://127.0.0.1:${external.lock.port}/api/publish?token=${external.lock.sessionToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(attempt.body),
    },
  );
  assert.equal(posted.ok, true);
  const acceptedSnapshotRaw = fs.readFileSync(path.join(gameDir, 'ui-snapshot.json'), 'utf8');
  const incompleteSnapshot = JSON.parse(acceptedSnapshotRaw);
  incompleteSnapshot.coach = [];
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify(incompleteSnapshot));
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), JSON.stringify(attempt));

  const firstPublishes = [];
  const firstUpper = makeCoachAdapter();
  const firstResume = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), firstUpper),
    opts: {
      port: 0,
      waitMs: 0,
      onPublishInvoke: (args) => firstPublishes.push(args),
    },
  });
  t.after(() => firstResume.requestStop().catch(() => {}));

  await assert.rejects(
    firstResume.resume(),
    (error) => error.code === 'COACH_RECONCILE_PENDING',
  );

  assert.equal(firstPublishes.length, 1, 'resume resent the same coach envelope with a new publishId');
  assert.equal(firstPublishes[0].includes('--retry'), true);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).publishId, 1);
  assert.equal(readJson(path.join(gameDir, '.coach-authority.json')).publishQueue['1'].queueId, envelope.coachAuthority.queueId);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).halt.code, 'COACH_RECONCILE_PENDING');
  assert.equal(firstUpper.starts.length, 0);

  const secondPublishes = [];
  const secondUpper = makeCoachAdapter();
  const secondResume = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), secondUpper),
    opts: {
      port: 0,
      waitMs: 0,
      onPublishInvoke: (args) => secondPublishes.push(args),
    },
  });
  t.after(() => secondResume.requestStop().catch(() => {}));

  await assert.rejects(
    secondResume.resume(),
    (error) => error.code === 'COACH_RECONCILE_PENDING',
  );

  assert.deepEqual(secondPublishes, [], 'reconcile-pending resume performed a network resend');
  assert.equal(secondUpper.starts.length, 0);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).halt.code, 'COACH_RECONCILE_PENDING');
  assert.ok(readJson(path.join(gameDir, '.coach-authority.json')).publishQueue['1']);

  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), acceptedSnapshotRaw);
  const recoveredPublishes = [];
  const recoveredUpper = makeCoachAdapter();
  const recoveredResume = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), recoveredUpper),
    opts: {
      port: 0,
      waitMs: 0,
      onPublishInvoke: (args) => recoveredPublishes.push(args),
    },
  });
  t.after(() => recoveredResume.requestStop().catch(() => {}));

  const resumed = await recoveredResume.resume();

  assert.equal(resumed.phase, 'playing');
  assert.equal(Object.hasOwn(resumed, 'halt'), false);
  assert.deepEqual(recoveredPublishes, []);
  assert.equal(recoveredUpper.starts.length, 0);
  const finalAuthority = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.equal(finalAuthority.publishQueue['1'], undefined);
  assert.ok(finalAuthority.publishedSeals['1']);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).publishId, 1);
});

test('live coach publish는 pending이 retry 직전 사라지고 reconcile이 pending이어도 exact envelope를 두 번 게시하지 않는다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const attemptPath = path.join(gameDir, '.publish-attempt.json');
  const controlPath = path.join(os.tmpdir(), `holdem-live-coach-control-${process.pid}-${Date.now()}`);
  const requestLog = path.join(os.tmpdir(), `holdem-live-coach-requests-${process.pid}-${Date.now()}.log`);
  const publishCalls = [];
  const upper = makeCoachAdapter({
    rounds: [{ raw: JSON.stringify({ handNo: 1, text: 'live reconcile guard' }) }],
  });
  const loop = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), upper),
    opts: {
      port: 0,
      waitMs: 0,
      onPublishInvoke(args) {
        publishCalls.push(args);
        if (args.includes('--retry')) {
          try { fs.unlinkSync(attemptPath); } catch (error) {
            if (error.code !== 'ENOENT') throw error;
          }
        }
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, stack: 100 });
  putAiFirst(gameDir);
  const started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });

  const directPid = loop.serverPid;
  process.kill(directPid, 'SIGKILL');
  await waitUntilDead(directPid);
  try { fs.unlinkSync(path.join(gameDir, 'lock.json')); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const relay = await startToggleAuthRelay(
    readJson(path.join(gameDir, 'state.json')).sessionToken,
    controlPath,
    requestLog,
  );
  t.after(async () => {
    await terminateIfAlive(relay.child);
    for (const file of [controlPath, requestLog]) {
      try { fs.unlinkSync(file); } catch { /* absent */ }
    }
  });
  const token = readJson(path.join(gameDir, 'state.json')).sessionToken;
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({
    serverPid: relay.child.pid,
    port: relay.port,
    sessionToken: token,
  }));
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify({
    revision: 0,
    // Proves the old recorded body by publishId so the live branch cannot pass via
    // recordedBodyProven; it must consume retry stdout hadCoach/reconcilePending.
    publishId: 1,
    view: null,
    log: [],
    coach: [],
    review: null,
    history: [],
  }));
  fs.writeFileSync(attemptPath, JSON.stringify({
    body: { publishId: 1, messages: [{ type: 'narration', text: 'pending disappears' }] },
    expectedGameEpoch: gameEpochOf(token),
  }));

  await assert.rejects(
    loop.coachPipeline(1),
    (error) => error.code === 'COACH_RECONCILE_PENDING',
  );

  const coachPublishes = (fs.existsSync(requestLog) ? fs.readFileSync(requestLog, 'utf8') : '')
    .split('\n')
    .filter((line) => line === 'POST /api/publish');
  assert.equal(coachPublishes.length <= 1, true, 'live guard sent the coach body more than once');
  assert.equal(publishCalls.filter((args) => args.includes('--retry')).length, 1);
  assert.equal(publishCalls.length, 2, 'live guard started a normal republish after retry');
  assert.ok(readJson(path.join(gameDir, '.coach-authority.json')).publishQueue['1']);
});

test('playing resume은 begin-owner 반환 descriptor의 redacted hand만 캡처하고 손상된 sealedSkipped archive를 읽지 않는다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  putAiFirst(gameDir);
  let started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });
  const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  await seedQueuedCoach(gameDir, owner, 1);
  putAiFirst(gameDir);
  started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });
  await first.requestStop();
  const missingArchive = path.join(gameDir, 'hands', 'hand-0001.json');
  fs.unlinkSync(missingArchive);
  assert.equal(readJson(path.join(gameDir, 'state.json')).lastHand.handNo, 2);

  const handCalls = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), null),
    opts: {
      port: 0,
      waitMs: 0,
      onEngineInvoke(args) {
        if (args[0] === 'hand') handCalls.push(Number(args[1]));
      },
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  await resumed.resume();
  const second = await waitForCoachNote(gameDir, 2);

  assert.equal(second.unavailable, true);
  assert.equal(handCalls.includes(1), false);
  assert.equal(handCalls.every((handNo) => handNo === 2), true);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).coach.some((note) => note.handNo === 1), true);
});

test('handOver heartbeat 중 stop이 요청되면 coach task를 launch하지 않고 coachPipeline 진입도 새 child를 만들지 않는다', { timeout: 15_000 }, async (t) => {
  let loopRef = null;
  let stopPromise = null;
  let heartbeatRequestedStop = false;
  const engineHandsAfterStop = [];
  const upper = makeCoachAdapter();
  const setup = await setupCoachHand(t, {
    upper,
    loopOpts: {
      onCoachInvoke(args) {
        if (args[0] === 'heartbeat' && !stopPromise) {
          heartbeatRequestedStop = true;
          stopPromise = loopRef.requestStop();
        }
      },
      onEngineInvoke(args) {
        if (loopRef?.stopping && args[0] === 'hand') engineHandsAfterStop.push(Number(args[1]));
      },
    },
  });
  loopRef = setup.loop;
  const owner = readJson(path.join(setup.gameDir, 'loop-state.json')).ownerSessionId;
  const stats = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'stats', '--game-dir', setup.gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  const statsPath = path.join(setup.gameDir, '.stop-guard-stats.json');
  fs.writeFileSync(statsPath, JSON.stringify(stats));
  await runCoachCli(setup.gameDir, [
    'begin-owner', '--owner', owner, '--completed', '0', '--stats-file', statsPath,
    '--snapshot-file', path.join(setup.gameDir, 'ui-snapshot.json'),
    '--spawn-evidence', '1',
  ]);
  const running = startRun(setup.loop);

  await running.catch(() => {});
  assert.equal(heartbeatRequestedStop, true, 'handOver did not reach heartbeat');
  await stopPromise;
  await setup.loop.coachPipeline(1).catch(() => {});

  assert.deepEqual(engineHandsAfterStop, []);
  assert.equal(upper.starts.length, 0);
});

test('heartbeat result-ready remediation은 다음 핸드를 막지 않지만 shutdown은 tracked remediation settle을 기다린다', { timeout: 20_000 }, async (t) => {
  let releaseGeneration;
  const generationGate = new Promise((resolve) => { releaseGeneration = resolve; });
  let enteredTerminate;
  const terminateEntered = new Promise((resolve) => { enteredTerminate = resolve; });
  let releaseTerminate;
  const terminateGate = new Promise((resolve) => { releaseTerminate = resolve; });
  t.after(() => {
    releaseGeneration();
    releaseTerminate();
  });
  const upper = makeCoachAdapter({
    rounds: [{
      gate: generationGate,
      raw: JSON.stringify({ handNo: 1, text: '늦은 원본' }),
      terminate: async () => {
        enteredTerminate();
        await terminateGate;
        return { confirmed: true };
      },
    }],
  });
  const { gameDir, loop } = await setupCoachHand(t, {
    upper,
    loopOpts: { waitMs: 40 },
  });
  const running = startRun(loop);
  const handTwo = await waitForUserSnapshot(gameDir);
  assert.equal(handTwo.snapshot.view.handNo, 2);
  const authorityPath = path.join(gameDir, '.coach-authority.json');
  const authority = await waitFor(() => {
    const value = readJson(authorityPath);
    return value.hands?.['1']?.agentHandle ? value : null;
  }, 'hand 1 coach generation was not running');
  fs.writeFileSync(authority.hands['1'].exactResultPath, JSON.stringify({
    handNo: 1,
    text: 'heartbeat result ready',
  }));
  authority.hands['1'].deadlineMono = '0';
  fs.writeFileSync(authorityPath, JSON.stringify(authority));
  await postUserAction(handTwo.lock, {
    decisionId: handTwo.snapshot.view.legal.decisionId,
    action: 'fold',
  });
  await terminateEntered;

  await waitFor(
    () => readJson(path.join(gameDir, 'state.json')).handNo >= 3,
    'next hand waited for heartbeat remediation termination',
    1_000,
  );
  let stopSettled = false;
  const stopping = loop.requestStop().finally(() => { stopSettled = true; });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(stopSettled, false, 'shutdown ignored tracked heartbeat remediation');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true);

  releaseTerminate();
  await stopping;
  await running.catch(() => {});
});

test('heartbeat result-ready accept 실패는 handle 종료 확인·fence 후 generation-bearing unavailable로 봉인한다', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'heartbeat accept-failure seal races Windows publish.lock.d EPERM')) return;
  const never = new Promise(() => {});
  const upper = makeCoachAdapter({
    rounds: [{
      gate: never,
      raw: JSON.stringify({ handNo: 1, text: '사용되지 않음' }),
      terminate: { confirmed: true },
    }],
  });
  const { gameDir, loop } = await setupCoachHand(t, { upper });
  const running = startRun(loop);
  const handTwo = await waitForUserSnapshot(gameDir);
  const authorityPath = path.join(gameDir, '.coach-authority.json');
  const authority = await waitFor(() => {
    const value = readJson(authorityPath);
    return value.hands?.['1']?.agentHandle ? value : null;
  }, 'hand 1 coach generation was not running');
  const villain = readJson(path.join(gameDir, 'players.json')).find((player) => player.playerId !== 'user');
  const forbidden = villain.archetype ?? villain.personality ?? villain.policy?.policyId;
  assert.ok(forbidden);
  fs.writeFileSync(authority.hands['1'].exactResultPath, JSON.stringify({
    handNo: 1,
    text: `forbidden ${forbidden}`,
  }));
  authority.hands['1'].deadlineMono = '0';
  fs.writeFileSync(authorityPath, JSON.stringify(authority));
  await postUserAction(handTwo.lock, {
    decisionId: handTwo.snapshot.view.legal.decisionId,
    action: 'fold',
  });

  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);

  assert.equal(note.unavailable, true);
  assert.equal(upper.terminations.length >= 1, true);
  assert.equal(readJson(authorityPath).publishedSeals['1'].noteKind, 'unavailable');
});

test('attempt 2 reserve가 ADAPTER_DISABLED면 종료 확인된 attempt 1을 fence하고 generation-bearing unavailable로 봉인한다', { timeout: 15_000 }, async (t) => {
  let gameDir = null;
  let disabledAtAttemptTwo = false;
  const coachCalls = [];
  const upper = makeCoachAdapter({
    rounds: [{
      raw: JSON.stringify({ handNo: 1, text: '' }),
      terminate: { confirmed: true },
    }],
  });
  const setup = await setupCoachHand(t, {
    upper,
    loopOpts: {
      onCoachInvoke(args) {
        coachCalls.push(args);
        if (
          gameDir
          && !disabledAtAttemptTwo
          && args[0] === 'reserve'
          && args[args.indexOf('--attempt') + 1] === '2'
        ) {
          disabledAtAttemptTwo = true;
          const authorityPath = path.join(gameDir, '.coach-authority.json');
          const authority = readJson(authorityPath);
          authority.adapterState = 'disabled';
          fs.writeFileSync(authorityPath, JSON.stringify(authority));
        }
      },
    },
  });
  gameDir = setup.gameDir;
  const running = startRun(setup.loop);

  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(setup.loop, running);

  assert.equal(disabledAtAttemptTwo, true);
  assert.equal(note.unavailable, true);
  assert.equal(upper.starts.length, 1);
  assert.equal(coachCalls.some((args) => args[0] === 'fence'), true);
  const unavailable = coachCalls.find((args) => args[0] === 'complete-unavailable');
  assert.ok(unavailable);
  assert.notEqual(unavailable.indexOf('--generation'), -1);
});

test('playing resume descriptor에 upper adapter interface가 없으면 해당 generation을 unavailable로 봉인한다', { timeout: 15_000 }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  await first.bootstrap({ ai: 1, stack: 100 });
  putAiFirst(gameDir);
  const started = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'step', '--new-hand', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  await execFileAsync(process.execPath, [
    CLI, 'step', 'p1', 'fold', '--expect-version', String(started.stateVersion),
    '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 });
  await seedEmptyCoachAuthority(
    gameDir,
    readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId,
  );
  await first.requestStop();

  const coachCalls = [];
  const unusableUpper = makeAdapter();
  const resumed = createGameLoop({
    gameDir,
    resolver: resolverForCoach(makeAdapter(), unusableUpper),
    opts: {
      port: 0,
      waitMs: 0,
      onCoachInvoke: (args) => coachCalls.push(args),
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));

  await resumed.resume();
  const note = await waitForCoachNote(gameDir, 1);

  assert.equal(note.unavailable, true);
  const unavailable = coachCalls.find((args) => args[0] === 'complete-unavailable');
  assert.ok(unavailable);
  assert.notEqual(unavailable.indexOf('--generation'), -1);
  const seal = await waitFor(() => (
    readJson(path.join(gameDir, '.coach-authority.json')).publishedSeals['1'] ?? null
  ), 'upper-unusable unavailable did not reconcile to a seal');
  assert.equal(seal.noteKind, 'unavailable');
});

test('heartbeat가 generation을 먼저 retire해도 unconfirmed 종료는 STALE_GENERATION을 fenced로 보고 adapter-disable·current/future unavailable을 완수한다', { timeout: 20_000 }, async (t) => {
  let enteredTerminate;
  const terminateEntered = new Promise((resolve) => { enteredTerminate = resolve; });
  let releaseTerminate;
  const terminateGate = new Promise((resolve) => { releaseTerminate = resolve; });
  t.after(() => releaseTerminate());
  const upper = makeCoachAdapter({
    rounds: [{
      raw: JSON.stringify({ handNo: 1, text: '' }),
      terminate: async () => {
        enteredTerminate();
        await terminateGate;
        return { confirmed: false, reason: 'still-alive-after-heartbeat' };
      },
    }],
  });
  const { gameDir, loop } = await setupCoachHand(t, { upper });
  const running = startRun(loop);
  await terminateEntered;

  const authorityPath = path.join(gameDir, '.coach-authority.json');
  const authority = readJson(authorityPath);
  authority.hands['1'].deadlineMono = '0';
  fs.writeFileSync(authorityPath, JSON.stringify(authority));
  const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  const heartbeat = await runCoachCli(gameDir, ['heartbeat', '--owner', owner]);
  assert.deepEqual(heartbeat.actions.map((action) => action.action), ['timeout-fence']);

  releaseTerminate();
  const first = await waitForCoachNote(gameDir, 1);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  await postUserAction(lock, {
    decisionId: snapshot.view.legal.decisionId,
    action: 'fold',
  });
  const second = await waitForCoachNote(gameDir, 2);
  await stopRun(loop, running);

  assert.equal(first.unavailable, true);
  assert.equal(second.unavailable, true);
  assert.equal(upper.starts.length, 1);
  assert.equal(readJson(authorityPath).adapterState, 'disabled');
});

test('capture 중 adapter가 disabled되어 reserve가 ADAPTER_DISABLED면 generation 없는 unavailable fallback을 게시한다', { timeout: 15_000 }, async (t) => {
  let gameDir = null;
  let injectedDisable = false;
  const coachCalls = [];
  const upper = makeCoachAdapter({
    rounds: [{ raw: JSON.stringify({ handNo: 1, text: '스폰되면 안 됨' }) }],
  });
  const setup = await setupCoachHand(t, {
    upper,
    loopOpts: {
      onEngineInvoke(args) {
        if (!gameDir || injectedDisable || args[0] !== 'hand') return;
        injectedDisable = true;
        const authorityPath = path.join(gameDir, '.coach-authority.json');
        const authority = readJson(authorityPath);
        authority.adapterState = 'disabled';
        fs.writeFileSync(authorityPath, JSON.stringify(authority));
      },
      onCoachInvoke(args) { coachCalls.push(args); },
    },
  });
  gameDir = setup.gameDir;
  const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  const stats = JSON.parse((await execFileAsync(process.execPath, [
    CLI, 'stats', '--game-dir', gameDir,
  ], { encoding: 'utf8', timeout: 5_000 })).stdout.trim());
  const statsPath = path.join(gameDir, '.adapter-race-stats.json');
  fs.writeFileSync(statsPath, JSON.stringify(stats));
  await runCoachCli(gameDir, [
    'begin-owner', '--owner', owner, '--completed', '0', '--stats-file', statsPath,
    '--snapshot-file', path.join(gameDir, 'ui-snapshot.json'),
    '--spawn-evidence', '1',
  ]);
  coachCalls.length = 0;
  const running = startRun(setup.loop);

  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(setup.loop, running);

  assert.equal(injectedDisable, true);
  assert.equal(note.unavailable, true);
  assert.equal(upper.starts.length, 0);
  assert.equal(coachCalls.filter((args) => args[0] === 'reserve').length, 1);
  const unavailable = coachCalls.find((args) => args[0] === 'complete-unavailable');
  assert.ok(unavailable);
  assert.equal(unavailable.includes('--generation'), false);
  assert.equal(readJson(path.join(gameDir, '.coach-authority.json')).publishedSeals['1'].noteKind, 'unavailable');
});

test('requestStop lets the in-flight step+publish unit commit before child and server cleanup', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 0 } });
  const serverPid = loop.serverPid;
  const held = await holdNamedLock(gameDir, 'publish.lock.d');
  const running = startRun(loop);
  await waitFor(() => readJson(path.join(gameDir, 'state.json')).hand !== null, 'step did not start a hand');

  const stopping = loop.requestStop();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true, 'lock released before atomic publish');
  held.release();
  await held.done;
  await stopping;
  await running;

  const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(snapshot.view.handNo, 1);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).stoppedAt != null, true);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
  await waitUntilDead(serverPid);
});

test('D9 never restarts the server while stopping and preserves the failed publish attempt for resume', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupUserFirst(t, { loopOpts: { waitMs: 0 } });
  const oldPid = loop.serverPid;
  const held = await holdNamedLock(gameDir, 'publish.lock.d');
  const running = startRun(loop);
  await waitFor(() => readJson(path.join(gameDir, 'state.json')).hand !== null, 'step did not start a hand');
  process.kill(oldPid, 'SIGKILL');
  await waitUntilDead(oldPid);

  const stopping = loop.requestStop();
  held.release();
  await held.done;
  await assert.rejects(running, (error) => error.code === 'STOPPING');
  await stopping;

  assert.equal(loop.serverPid, null);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), true);
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'server-recovered'), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);

  const resumed = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  t.after(() => resumed.requestStop());
  await resumed.resume();
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).stopping, false);
  const resumedRun = startRun(resumed);
  await waitWhileRunning(
    resumedRun,
    () => waitForUserSnapshot(gameDir),
    'resume did not recover the pending publish and user decision',
  );
  await waitWhileRunning(
    resumedRun,
    () => readLoopLog(gameDir).some((entry) => entry.event === 'user-wait-timeout'),
    'resume entry publish had not settled into the user wait loop',
  );
  await stopRun(resumed, resumedRun);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
});

test('SIGTERM during D9 health await cannot unlink, spawn, retry, or resolve the attempt', { timeout: 15_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter(), loopOpts: { waitMs: 0 } });
  const lockPath = path.join(gameDir, 'lock.json');
  const originalRaw = fs.readFileSync(lockPath, 'utf8');
  const original = readJson(lockPath);
  process.kill(original.serverPid, 'SIGKILL');
  await waitUntilDead(original.serverPid);
  const originalStat = fs.lstatSync(lockPath);
  const blackholeLog = path.join(os.tmpdir(), `holdem-d9-stop-${process.pid}-${Date.now()}.log`);
  const blackhole = await startPublishFailHealthHangServer(original.port, blackholeLog);
  t.after(async () => {
    await terminateIfAlive(blackhole);
    try { fs.unlinkSync(blackholeLog); } catch { /* absent */ }
  });
  const running = startRun(loop);
  await waitWhileRunning(running, () => (
    fs.existsSync(blackholeLog) && fs.readFileSync(blackholeLog, 'utf8').includes('/api/health')
  ), 'D9 did not enter the health await');

  const stopping = loop.requestStop();
  await assert.rejects(running, (error) => error.code === 'STOPPING');
  await stopping;

  const finalStat = fs.lstatSync(lockPath);
  assert.equal(finalStat.dev, originalStat.dev);
  assert.equal(finalStat.ino, originalStat.ino, 'recovery replaced or unlinked the pinned lock while stopping');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), originalRaw);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), true);
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'server-recovered'), false);
});

test('D9 preserves an identical-byte replacement lock by pinned path identity and aborts recovery', { timeout: 15_000 }, async (t) => {
  if (skipOnWin32(t, 'cannot rename-replace a pinned lock.json handle on win32')) return;
  // blackhole 서버는 /api/health에 영영 응답하지 않는다. 이 테스트가 다투는 것은
  // 교체 lock의 pin 판정이지 health 상한이 아니므로, 프로덕션 기본값(느린 기기용
  // 5s)이 아니라 짧은 프로브로 고정해 아래 4s 경주 창을 의미 있게 유지한다.
  const { gameDir, loop } = await setupAiFirst(t, {
    adapter: makeAdapter(),
    loopOpts: { waitMs: 0, localHttpProbeMs: 500 },
  });
  const lockPath = path.join(gameDir, 'lock.json');
  const originalRaw = fs.readFileSync(lockPath, 'utf8');
  const original = readJson(lockPath);
  process.kill(original.serverPid, 'SIGKILL');
  await waitUntilDead(original.serverPid);
  const blackholeLog = path.join(os.tmpdir(), `holdem-d9-pin-${process.pid}-${Date.now()}.log`);
  const blackhole = await startPublishFailHealthHangServer(original.port, blackholeLog);
  t.after(async () => {
    await terminateIfAlive(blackhole);
    try { fs.unlinkSync(blackholeLog); } catch { /* absent */ }
  });
  const running = startRun(loop);
  await waitWhileRunning(running, () => (
    fs.existsSync(blackholeLog) && fs.readFileSync(blackholeLog, 'utf8').includes('/api/health')
  ), 'D9 did not pin the lock before its health await');

  const replacementTmp = `${lockPath}.replacement`;
  fs.writeFileSync(replacementTmp, originalRaw);
  fs.renameSync(replacementTmp, lockPath);
  const replacementStat = fs.lstatSync(lockPath);
  const outcome = await Promise.race([
    running.then(
      () => ({ type: 'resolved' }),
      (error) => ({ type: 'rejected', error }),
    ),
    waitFor(
      () => readLoopLog(gameDir).some((entry) => entry.event === 'server-recovered'),
      'recovery neither rejected nor spawned',
      4_000,
    ).then(() => ({ type: 'recovered' })),
  ]);

  assert.equal(outcome.type, 'rejected');
  assert.equal(outcome.error.code, 'SERVER_LOCK_REPLACED');
  const finalStat = fs.lstatSync(lockPath);
  assert.equal(finalStat.dev, replacementStat.dev);
  assert.equal(finalStat.ino, replacementStat.ino, 'replacement lock inode was unlinked');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), originalRaw);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), true);
});

test('D9 atomic retirement restores an identical-byte inode swapped at the retirement syscall', { timeout: 15_000, concurrency: false }, async (t) => {
  if (skipOnWin32(t, 'inode pin identity is POSIX; win32 rename of pinned files is EPERM')) return;
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter(), loopOpts: { waitMs: 0 } });
  const lockPath = path.join(gameDir, 'lock.json');
  const originalRaw = fs.readFileSync(lockPath, 'utf8');
  const original = readJson(lockPath);
  process.kill(original.serverPid, 'SIGKILL');
  await waitUntilDead(original.serverPid);
  const replacementPath = `${lockPath}.retirement-swap`;
  fs.writeFileSync(replacementPath, originalRaw);
  const replacementStat = fs.lstatSync(replacementPath);

  let running;
  const outcome = await withServerLockSwapAtRetirement(lockPath, replacementPath, async (wasSwapped) => {
    running = startRun(loop);
    const observed = await Promise.race([
      running.then(
        () => ({ type: 'resolved' }),
        (error) => ({ type: 'rejected', error }),
      ),
      waitFor(
        () => readLoopLog(gameDir).some((entry) => entry.event === 'server-recovered'),
        'retirement swap neither rejected nor recovered',
        5_000,
      ).then(() => ({ type: 'recovered' })),
    ]);
    return { ...observed, swapped: wasSwapped() };
  });
  if (outcome.type === 'recovered') await stopRun(loop, running);

  assert.equal(outcome.swapped, true, 'test did not swap at the destructive retirement operation');
  assert.equal(outcome.type, 'rejected');
  assert.equal(outcome.error.code, 'SERVER_LOCK_REPLACED');
  const finalStat = fs.lstatSync(lockPath);
  assert.equal(finalStat.dev, replacementStat.dev);
  assert.equal(finalStat.ino, replacementStat.ino, 'replacement inode was not restored or preserved');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), originalRaw);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), true);
});

test('D9 quarantine restore never clobbers a second lock created immediately before restore', { timeout: 15_000, concurrency: false }, async (t) => {
  if (skipOnWin32(t, 'inode pin identity is POSIX; win32 rename of pinned files is EPERM')) return;
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter(), loopOpts: { waitMs: 0 } });
  const lockPath = path.join(gameDir, 'lock.json');
  const firstRaw = fs.readFileSync(lockPath, 'utf8');
  const original = JSON.parse(firstRaw);
  process.kill(original.serverPid, 'SIGKILL');
  await waitUntilDead(original.serverPid);
  const firstReplacementPath = `${lockPath}.first-restore-swap`;
  fs.writeFileSync(firstReplacementPath, firstRaw);
  const firstStat = fs.lstatSync(firstReplacementPath);
  const secondRaw = JSON.stringify({ ...original, startedAt: 'second-lock-must-survive' });

  let running;
  const outcome = await withSecondServerLockBeforeRestore({
    lockPath,
    firstReplacementPath,
    secondRaw,
  }, async (inspect) => {
    running = startRun(loop);
    const observed = await Promise.race([
      running.then(
        () => ({ type: 'resolved' }),
        (error) => ({ type: 'rejected', error }),
      ),
      waitFor(
        () => readLoopLog(gameDir).some((entry) => entry.event === 'server-recovered'),
        'double replacement neither rejected nor recovered',
        5_000,
      ).then(() => ({ type: 'recovered' })),
    ]);
    return { ...observed, race: inspect() };
  });
  if (outcome.type === 'recovered') await stopRun(loop, running);

  assert.equal(outcome.type, 'rejected');
  assert.equal(outcome.error.code, 'SERVER_LOCK_REPLACED');
  assert.equal(outcome.race.firstSwapped, true);
  assert.equal(outcome.race.secondInserted, true, 'test never reached the restore primitive');
  const finalStat = fs.lstatSync(lockPath);
  assert.equal(finalStat.dev, outcome.race.secondStat.dev);
  assert.equal(finalStat.ino, outcome.race.secondStat.ino, 'restore clobbered the second lock');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), secondRaw);
  assert.equal(fs.existsSync(outcome.race.quarantinePath), true, 'first replacement quarantine was deleted');
  const quarantinedStat = fs.lstatSync(outcome.race.quarantinePath);
  assert.equal(quarantinedStat.dev, firstStat.dev);
  assert.equal(quarantinedStat.ino, firstStat.ino);
  assert.equal(fs.readFileSync(outcome.race.quarantinePath, 'utf8'), firstRaw);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), true);
});

// #265 B: publish recovery over an adopted relay whose pid now reads another start time. The
// recovery retires the stale lock; a stop at that point must find no stale ownership to stop.
test('#265 publish recovery forgets an adopted relay proven gone, so a stop before the respawn succeeds', { timeout: 40_000 }, async (t) => {
  if (skipOnWin32(t, 'SIGSTOP keeps the relay alive but unresponsive; win32 has no equivalent')) return;
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'loop-state.json'), JSON.stringify({
    phase: 'bootstrap', sessionToken: init.sessionToken, gameEpoch: gameEpochOf(init.sessionToken),
    ownerSessionId: 'old-owner', startedAt: '2026-08-30T00:00:00.000Z', notices: [], metrics: [],
  }));
  const external = await startExternalServer(gameDir, init.sessionToken);
  const relayPid = external.child.pid;
  // A relay a previous loop started records its start time; this one is made to match.
  let relayStamp = 'win32-v1:2026-01-01T00:00:00.0000000Z';
  fs.writeFileSync(path.join(gameDir, 'lock.json'), JSON.stringify({ ...external.lock, serverStartTime: relayStamp }));
  const signals = [];
  let loopRef = null;
  let stopping = null;
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 40, localHttpProbeMs: 300,
    processStartTime: (pid) => (pid === relayPid ? relayStamp : serverProcessStartTime(pid)),
    signalProcess: (pid, signal) => { signals.push({ pid, signal }); process.kill(pid, signal); },
    d9Checkpoint(name) { if (name === 'before-retire' && stopping === null) stopping = loopRef.requestStop(); },
  } });
  loopRef = loop;
  t.after(async () => {
    try { process.kill(relayPid, 'SIGCONT'); } catch { /* gone */ }
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(external.child);
  });
  await loop.resume();
  assert.equal(loop.serverPid, relayPid, 'the relay was adopted');
  const running = startRun(loop);
  await waitForUserSnapshot(gameDir, 10_000);
  // The relay stops answering and its pid now reads another creation time: reused.
  process.kill(relayPid, 'SIGSTOP');
  relayStamp = 'win32-v1:2026-10-01T00:00:00.0000000Z';
  await waitFor(() => stopping !== null, 'publish recovery never reached before-retire', 30_000);
  await stopping;
  await assert.rejects(running, { code: 'STOPPING' });
  assert.ok(readLoopLog(gameDir).some((entry) => entry.event === 'user-wait-error'), 'the recovery came through the user waitError path');
  assert.deepEqual(signals.filter((row) => row.pid === relayPid), [], 'the reused pid was never signalled');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('D9 stop checkpoints fence retirement, spawn, and recorded-body retry interleavings', { timeout: 30_000 }, async (t) => {
  for (const boundary of ['before-retire', 'before-spawn', 'before-retry']) {
    await t.test(boundary, async (st) => {
      let loopRef = null;
      let stopping = null;
      const seen = [];
      const setup = await setupAiFirst(st, {
        adapter: makeAdapter(),
        loopOpts: {
          waitMs: 0,
          d9Checkpoint(name) {
            seen.push(name);
            if (name === boundary && stopping === null) stopping = loopRef.requestStop();
          },
        },
      });
      loopRef = setup.loop;
      const stale = readJson(path.join(setup.gameDir, 'lock.json'));
      process.kill(stale.serverPid, 'SIGKILL');
      await waitUntilDead(stale.serverPid);
      const running = startRun(loopRef);
      const outcome = await Promise.race([
        running.then(
          () => ({ type: 'resolved' }),
          (error) => ({ type: 'rejected', error }),
        ),
        waitForUserSnapshot(setup.gameDir, 5_000).then(() => ({ type: 'continued' })),
      ]);
      if (outcome.type === 'continued') await stopRun(loopRef, running);
      if (stopping) await stopping;

      assert.equal(seen.includes(boundary), true, `${boundary} checkpoint was not reached`);
      assert.equal(outcome.type, 'rejected', `D9 continued across ${boundary}`);
      assert.equal(outcome.error.code, 'STOPPING');
      assert.equal(fs.existsSync(path.join(setup.gameDir, '.publish-attempt.json')), true);
    });
  }
});

test('production SIGTERM during runtime resolution reaps the registered probe child before releasing loop ownership', { timeout: 15_000, concurrency: false }, async (t) => {
  if (skipOnWin32(t, 'production spawn uses POSIX PATH/shebang fixtures')) return;
  const gameDir = tmpGame();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-resolver-stop-bin-'));
  const runtimeLog = path.join(binDir, 'runtime.pid');
  const claudePath = path.join(binDir, 'claude');
  fs.writeFileSync(claudePath, `#!/usr/bin/env node
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(runtimeLog)}, String(process.pid) + '\\n');
    process.on('SIGTERM', () => {});
    setInterval(() => {}, 1000);
  `);
  fs.chmodSync(claudePath, 0o755);
  const child = spawn(process.execPath, [
    GAME_LOOP, '--ai', '1', '--stack', '100', '--game-dir', gameDir, '--player-runtime', 'claude',
  ], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    stdio: 'ignore',
  });
  let runtimePid = null;
  t.after(async () => {
    await terminateIfAlive(child);
    if (runtimePid) {
      try { process.kill(runtimePid, 'SIGKILL'); } catch { /* already dead */ }
      await waitUntilDead(runtimePid).catch(() => {});
    }
  });
  await waitFor(() => {
    if (!fs.existsSync(runtimeLog) || !fs.existsSync(path.join(gameDir, 'loop.lock.d'))) return null;
    runtimePid = Number(fs.readFileSync(runtimeLog, 'utf8').trim().split('\n')[0]);
    return Number.isInteger(runtimePid) && runtimePid > 0;
  }, 'production resolver probe child did not start', 5_000);

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ type: 'exit', code, signal })));
  child.kill('SIGTERM');
  const outcome = await Promise.race([
    exited,
    new Promise((resolve) => setTimeout(() => resolve({ type: 'timeout' }), 5_000)),
  ]);

  assert.deepEqual(outcome, { type: 'exit', code: 0, signal: null });
  await waitUntilDead(runtimePid);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('SIGTERM during direct server startup owns and reaps the child before health identity capture', { timeout: 15_000 }, async (t) => {
  if (skipOnWin32(t, 'SIGTERM is TerminateProcess on win32')) return;
  const gameDir = tmpGame();
  const marker = path.join(gameDir, 'startup-health-pending');
  const loopUrl = pathToFileURL(path.join(ROOT, 'tools/game-loop.js')).href;
  const script = `
    import fs from 'node:fs';
    import { createGameLoop } from ${JSON.stringify(loopUrl)};
    const originalFetch = globalThis.fetch;
    let releaseHealth = null;
    globalThis.fetch = (url, options) => {
      if (String(url).includes('/api/health') && releaseHealth === null) {
        fs.writeFileSync(${JSON.stringify(marker)}, 'pending');
        return new Promise((resolve, reject) => {
          releaseHealth = () => originalFetch(url, options).then(resolve, reject);
        });
      }
      return originalFetch(url, options);
    };
    const adapter = {
      kind: 'fake', watchdog: {t1Ms: 10, t2Ms: 10},
      async warmup({playerId}) { return {sessionId: 's-' + playerId, raw: 'ready'}; },
      async decide() { return {raw: '{}'}; },
      async dispose() {}
    };
    const loop = createGameLoop({
      gameDir: ${JSON.stringify(gameDir)},
      resolver: async () => ({player: adapter, upper: adapter, notices: []}),
      opts: {port: 0, waitMs: 0}
    });
    let handlingSignal = false;
    let stopPromise = null;
    let caught = null;
    process.once('SIGTERM', () => {
      handlingSignal = true;
      stopPromise = loop.requestStop().finally(() => releaseHealth?.());
      stopPromise.catch(() => {});
    });
    try {
      await loop.bootstrap({ai: 1, stack: 100});
    } catch (error) {
      if (!(handlingSignal && error.code === 'STOPPING')) caught = error;
    } finally {
      try {
        if (stopPromise) await stopPromise;
        else await loop.requestStop();
      } catch (error) {
        caught ??= error;
      }
    }
    process.exit(caught ? 5 : 0);
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: 'ignore',
  });
  let serverPid = null;
  t.after(async () => {
    await terminateIfAlive(child);
    if (serverPid) {
      try { process.kill(serverPid, 'SIGKILL'); } catch { /* already dead */ }
      await waitUntilDead(serverPid).catch(() => {});
    }
  });
  await waitFor(() => {
    if (!fs.existsSync(marker)) return null;
    try {
      serverPid = readJson(path.join(gameDir, 'lock.json')).serverPid;
      return Number.isInteger(serverPid) ? serverPid : null;
    } catch {
      return null;
    }
  }, 'server startup did not reach the blocked health probe', 5_000);

  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
  child.kill('SIGTERM');
  const outcome = await exited;

  assert.deepEqual(outcome, { code: 0, signal: null });
  await waitUntilDead(serverPid);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('initial server startTime failure retains ownership after a failed kill and requestStop confirms retry cleanup', { timeout: 15_000, concurrency: false }, async () => {
  const gameDir = tmpGame();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: {
      port: 0,
      waitMs: 0,
      processStartTime: (pid) => (pid === process.pid ? processStartTime(pid) : null),
    },
  });
  const originalKill = ChildProcess.prototype.kill;
  let serverHandle = null;
  const killAttempts = [];
  ChildProcess.prototype.kill = function failFirstStartupKill(signal) {
    if (signal === 'SIGKILL' && this.spawnargs?.includes(SERVER)) {
      serverHandle = this;
      killAttempts.push(signal);
      if (killAttempts.length === 1) return false;
    }
    return originalKill.call(this, signal);
  };
  try {
    await assert.rejects(
      loop.bootstrap({ ai: 1, stack: 100 }),
      (error) => error.code === 'SERVER_IDENTITY_UNAVAILABLE' && error.site === 'spawn-start-time' && error.pidAfter === 'alive',
    );

    assert.equal(killAttempts.length, 2, 'requestStop did not retry the failed startup SIGKILL');
    assert.equal(serverHandle !== null, true);
    await waitUntilDead(serverHandle.pid);
    assert.equal(loop.serverPid, null);
    assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
  } finally {
    ChildProcess.prototype.kill = originalKill;
    if (serverHandle && serverHandle.exitCode === null && serverHandle.signalCode === null) {
      originalKill.call(serverHandle, 'SIGKILL');
      await waitUntilDead(serverHandle.pid).catch(() => {});
    }
  }
});

test('unsettled cleanup retains loop lock, blocks a contender, and releases only after a confirmed requestStop retry', { timeout: 20_000, concurrency: false }, async () => {
  const gameDir = tmpGame();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: {
      port: 0,
      waitMs: 0,
      processStartTime: (pid) => (pid === process.pid ? processStartTime(pid) : null),
    },
  });
  const originalKill = ChildProcess.prototype.kill;
  let serverHandle = null;
  let killAttempts = 0;
  let prototypeRestored = false;
  ChildProcess.prototype.kill = function rejectStartupKills(signal) {
    if (signal === 'SIGKILL' && this.spawnargs?.includes(SERVER)) {
      serverHandle = this;
      killAttempts += 1;
      return false;
    }
    return originalKill.call(this, signal);
  };
  try {
    await assert.rejects(
      loop.bootstrap({ ai: 1, stack: 100 }),
      (error) => error.code === 'SERVER_STOP_UNCONFIRMED',
    );

    assert.equal(killAttempts >= 2, true, 'requestStop did not retry unsettled startup cleanup');
    assert.equal(loop.serverPid, serverHandle.pid, 'unsettled child ownership was discarded');
    assert.doesNotThrow(() => process.kill(serverHandle.pid, 0));
    assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true, 'cleanup failure released loop ownership');
    const failedState = readJson(path.join(gameDir, 'loop-state.json'));
    assert.equal(failedState.stoppedAt, undefined);
    assert.equal(failedState.cleanupError.code, 'SERVER_STOP_UNCONFIRMED');

    let contenderResolverCalls = 0;
    const contender = createGameLoop({
      gameDir,
      resolver: async () => {
        contenderResolverCalls += 1;
        return resolverFor(makeAdapter())();
      },
      opts: { port: 0, waitMs: 0 },
    });
    await assert.rejects(contender.resume(), (error) => error.code === 'LOCKED');
    assert.equal(contenderResolverCalls, 0, 'contender reached resolver while failed owner retained the lock');

    ChildProcess.prototype.kill = originalKill;
    prototypeRestored = true;
    await loop.requestStop();
    await waitUntilDead(serverHandle.pid);
    assert.equal(loop.serverPid, null);
    assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
    const stopped = readJson(path.join(gameDir, 'loop-state.json'));
    assert.equal(typeof stopped.stoppedAt, 'string');
    assert.equal(Object.hasOwn(stopped, 'cleanupError'), false);
  } finally {
    if (!prototypeRestored) ChildProcess.prototype.kill = originalKill;
    if (serverHandle && serverHandle.exitCode === null && serverHandle.signalCode === null) {
      originalKill.call(serverHandle, 'SIGKILL');
      await waitUntilDead(serverHandle.pid).catch(() => {});
    }
  }
});

test('SIGTERM waits for the real in-flight publish, records stop state, and removes its server child', { timeout: 20_000 }, async (t) => {
  if (skipOnWin32(t, 'production spawn uses POSIX PATH/shebang fixtures')) return;
  const gameDir = tmpGame();
  const held = await holdNamedLock(gameDir, 'publish.lock.d');
  const loopUrl = pathToFileURL(path.join(ROOT, 'tools/game-loop.js')).href;
  const script = `
    import { createGameLoop } from ${JSON.stringify(loopUrl)};
    const adapter = {
      kind: 'fake', watchdog: {t1Ms: 10, t2Ms: 10},
      async warmup({playerId}) { return {sessionId: 's-' + playerId, raw: 'ready'}; },
      async decide() { return {raw: '{}'}; },
      async dispose() {}
    };
    const loop = createGameLoop({
      gameDir: ${JSON.stringify(gameDir)},
      resolver: async () => ({player: adapter, upper: adapter, notices: []}),
      opts: {port: 0, waitMs: 0}
    });
    let stopping = false;
    process.once('SIGTERM', async () => {
      if (stopping) return;
      stopping = true;
      try { await loop.requestStop(); process.exit(0); }
      catch { process.exit(5); }
    });
    await loop.bootstrap({ai: 1, stack: 500});
    process.stdout.write(JSON.stringify({ready: true, serverPid: loop.serverPid}) + '\\n');
    await loop.run();
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(async () => {
    held.release();
    await held.done.catch(() => {});
    await terminateIfAlive(child);
  });
  const ready = JSON.parse(await readLine(child, 10_000));
  await waitFor(() => readJson(path.join(gameDir, 'state.json')).hand !== null, 'signal child step did not start');

  child.kill('SIGTERM');
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.doesNotThrow(() => process.kill(child.pid, 0), 'sidecar exited before publish lock released');
  held.release();
  await held.done;
  const exit = await new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  assert.deepEqual(exit, { code: 0, signal: null });
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).view.handNo, 1);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).stoppedAt != null, true);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  await waitUntilDead(ready.serverPid);
});

test('production SIGTERM reports cleanup failure and exits nonzero instead of masking it', { timeout: 20_000, concurrency: false }, async (t) => {
  if (skipOnWin32(t, 'production spawn uses POSIX PATH/ps/shebang fixtures')) return;
  const gameDir = tmpGame();
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-loop-main-bin-'));
  const marker = path.join(binDir, 'reuse.marker');
  const targetFile = path.join(binDir, 'reuse.pid');
  const claudePath = path.join(binDir, 'claude');
  fs.writeFileSync(claudePath, `#!/usr/bin/env node
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    const input = fs.readFileSync(0, 'utf8');
    if (args.includes('stream-json')) {
      process.stdout.write(JSON.stringify({type:'system',subtype:'init',tools:[],mcp_servers:[],plugins:[],hooks:[]}) + '\\n');
      process.stdout.write(JSON.stringify({type:'result',result:'ok'}) + '\\n');
    } else {
      const decisionId = /decisionId:\\s*([^\\s]+)/.exec(input)?.[1];
      process.stdout.write(decisionId ? JSON.stringify({decisionId, action: input.includes('canCheck=true') ? 'check' : 'fold'}) : 'ready\\n');
    }
  `);
  fs.chmodSync(claudePath, 0o755);
  const psPath = path.join(binDir, 'ps');
  fs.writeFileSync(psPath, `#!/bin/sh
    if [ -f "${marker}" ] && [ -f "${targetFile}" ]; then
      target=$(sed -n '1p' "${targetFile}")
      if [ "$2" = "$target" ]; then echo 'Mon Jan  1 00:00:00 2001'; exit 0; fi
    fi
    exec ${REAL_PS} "$@"
  `);
  fs.chmodSync(psPath, 0o755);
  let stderr = '';
  const child = spawn(process.execPath, [
    GAME_LOOP, '--ai', '1', '--stack', '100', '--game-dir', gameDir, '--player-runtime', 'claude',
  ], {
    env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  let serverPid = null;
  t.after(async () => {
    await terminateIfAlive(child);
    if (serverPid) {
      try { process.kill(serverPid, 'SIGKILL'); } catch { /* already dead */ }
      await waitUntilDead(serverPid).catch(() => {});
    }
  });
  await waitFor(() => {
    try {
      const state = readJson(path.join(gameDir, 'loop-state.json'));
      const lock = readJson(path.join(gameDir, 'lock.json'));
      if (state.phase !== 'playing' || !Number.isInteger(lock.serverPid)) return null;
      serverPid = lock.serverPid;
      return lock;
    } catch {
      return null;
    }
  }, 'production game-loop did not reach playing', 10_000);
  const userTurn = await waitForUserSnapshot(gameDir, 5_000);
  const userAction = preferredUserAction(userTurn.snapshot.view.legal);
  await postUserAction(userTurn.lock, userAction);
  await waitForUserAction(gameDir, (action) => action.decisionId === userAction.decisionId, 5_000);
  fs.writeFileSync(targetFile, `${serverPid}\n`);
  fs.writeFileSync(marker, 'reuse');
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));

  child.kill('SIGTERM');
  const result = await exited;

  assert.deepEqual(result, { code: 5, signal: null });
  const envelope = stderr.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)).at(-1);
  assert.equal(envelope.code, 'SERVER_IDENTITY_MISMATCH');
  assert.doesNotThrow(() => process.kill(serverPid, 0), 'cleanup failure fixture server was signalled');
  const retainedOwner = readOwnedLock(gameDir, 'loop.lock.d');
  assert.notEqual(retainedOwner, null, 'nonzero SIGTERM exit removed the failed owner lock');
  assert.equal(retainedOwner.status, 'dead');
  assert.equal(retainedOwner.pid, child.pid);
  const failedState = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(failedState.stoppedAt, undefined);
  assert.equal(failedState.cleanupError.code, 'SERVER_IDENTITY_MISMATCH');
  const cleanupLog = fs.readFileSync(path.join(gameDir, 'loop.log'), 'utf8')
    .trim().split('\n').map((line) => JSON.parse(line))
    .findLast((row) => row.event === 'cleanup-failed');
  assert.equal(cleanupLog.code, 'SERVER_IDENTITY_MISMATCH');

  const recovery = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, waitMs: 0 },
  });
  let recoveredLoop = recovery;
  try {
    await recovery.resume();
  } catch (error) {
    if (error.code !== 'COACH_HANDLE_UNRESOLVED') throw error;
    const halted = readJson(path.join(gameDir, 'loop-state.json'));
    if (halted.halt.recovery.commands.length === 0) assert.match(halted.halt.message, /pid:/);
    for (const command of halted.halt.recovery.commands) {
      await assert205UnconfirmedCommand(gameDir, command);
      await execFileAsync(command.program, [...command.args, '--operator-confirmed', '1'], { encoding: 'utf8', timeout: 5_000 });
    }
    recoveredLoop = createGameLoop({
      gameDir,
      resolver: resolverFor(makeAdapter()),
      opts: { port: 0, waitMs: 0 },
    });
    await recoveredLoop.resume();
  }
  await recoveredLoop.requestStop();
  await waitUntilDead(serverPid);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('--force stops loop, rereads replacement server identity, then stops that server before archive', { timeout: 20_000 }, async (t) => {
  if (skipOnWin32(t, 'force-stop signal log uses POSIX PATH/shebang fixtures')) return;
  const gameDir = tmpGame();
  const signalLog = path.join(os.tmpdir(), `holdem-force-signals-${process.pid}-${Date.now()}.log`);
  const initialized = await initGame(gameDir);
  await execFileAsync(process.execPath, [CLI, 'step', '--new-hand', '--game-dir', gameDir], {
    encoding: 'utf8', timeout: 5_000,
  });
  fs.writeFileSync(path.join(gameDir, 'must-archive.txt'), 'old-game');
  const original = await startLoggedServer(gameDir, initialized.sessionToken, signalLog, 'original');
  const holder = await startReplacingLoopHolder(gameDir, initialized.sessionToken, signalLog);
  let replacementPid = null;
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, forceStopMs: 4_000 },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(holder);
    await terminateIfAlive(original.child);
    if (replacementPid) {
      try { process.kill(replacementPid, 'SIGKILL'); } catch { /* already dead */ }
    }
    try { fs.unlinkSync(signalLog); } catch { /* already gone */ }
  });

  const bootstrapped = await loop.bootstrap({ ai: 1, force: true });
  const lines = fs.readFileSync(signalLog, 'utf8').trim().split('\n');
  const readyLine = lines.find((line) => line.startsWith('replacement:ready:'));
  replacementPid = Number(readyLine?.split(':').at(-1));
  assert.deepEqual(lines.slice(0, 3).map((line) => line.replace(/:\d+$/, ':PID')), [
    'loop:SIGTERM',
    'replacement:ready:PID',
    'replacement:SIGTERM',
  ]);
  assert.equal(lines.includes('original:SIGTERM'), false, 'pre-loop server lock was not reread');
  assert.doesNotThrow(() => process.kill(original.child.pid, 0), 'stale pre-loop server was signalled');
  await waitUntilDead(replacementPid);
  assert.equal(bootstrapped.phase, 'playing');
  assert.equal(typeof bootstrapped.archivedTo, 'string');
  assert.equal(fs.existsSync(path.join(gameDir, bootstrapped.archivedTo, 'must-archive.txt')), true);
});

test('--force with no live loop rejects a forged unrelated server pid before any signal or archive', { timeout: 15_000 }, async (t) => {
  const gameDir = tmpGame();
  const initialized = await initGame(gameDir);
  await execFileAsync(process.execPath, [CLI, 'step', '--new-hand', '--game-dir', gameDir], {
    encoding: 'utf8', timeout: 5_000,
  });
  fs.writeFileSync(path.join(gameDir, 'must-survive-forged-force.txt'), 'old-game');
  const external = await startExternalServer(gameDir, initialized.sessionToken);
  const signalLog = path.join(os.tmpdir(), `holdem-forged-force-${process.pid}-${Date.now()}.log`);
  const unrelated = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    process.once('SIGTERM', () => {
      fs.appendFileSync(${JSON.stringify(signalLog)}, 'SIGTERM\\n');
      process.exit(0);
    });
    process.stdout.write('ready\\n');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'ignore'] });
  assert.equal(await readLine(unrelated), 'ready');

  const lockPath = path.join(gameDir, 'lock.json');
  fs.writeFileSync(lockPath, JSON.stringify({
    ...external.lock,
    serverPid: unrelated.pid,
  }));
  const before = snapshotTree(gameDir);
  let resolverCalls = 0;
  const loop = createGameLoop({
    gameDir,
    resolver: async (...args) => {
      resolverCalls += 1;
      return resolverFor(makeAdapter())(...args);
    },
    opts: { port: 0 },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(unrelated);
    await terminateIfAlive(external.child);
    try { fs.unlinkSync(signalLog); } catch { /* no signal */ }
  });

  await assert.rejects(
    loop.bootstrap({ ai: 1, force: true }),
    (error) => error.code === 'SERVER_LISTENER_MISMATCH',
  );
  assert.equal(resolverCalls, 0);
  assert.equal(fs.existsSync(signalLog), false, 'forged unrelated pid received a server signal');
  assert.doesNotThrow(() => process.kill(unrelated.pid, 0));
  assert.doesNotThrow(() => process.kill(external.child.pid, 0));
  assert.deepEqual(snapshotTree(gameDir), before);
});

test('--force stale-lock cleanup atomically preserves an inode swapped at retirement', { timeout: 15_000, concurrency: false }, async (t) => {
  if (skipOnWin32(t, 'inode swap at retirement is POSIX; win32 rename of pinned files is EPERM')) return;
  const gameDir = tmpGame();
  const initialized = await initGame(gameDir);
  const external = await startExternalServer(gameDir, initialized.sessionToken);
  const lockPath = path.join(gameDir, 'lock.json');
  const originalRaw = fs.readFileSync(lockPath, 'utf8');
  process.kill(external.child.pid, 'SIGKILL');
  await waitUntilDead(external.child.pid);
  const replacementPath = `${lockPath}.force-retirement-swap`;
  fs.writeFileSync(replacementPath, originalRaw);
  const replacementStat = fs.lstatSync(replacementPath);
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0 },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  let swapped = false;
  await withServerLockSwapAtRetirement(lockPath, replacementPath, async (wasSwapped) => {
    await assert.rejects(
      loop.bootstrap({ ai: 1, stack: 100, force: true }),
      (error) => error.code === 'SERVER_LOCK_REPLACED',
    );
    swapped = wasSwapped();
  });

  assert.equal(swapped, true, 'test did not swap at force retirement');
  const finalStat = fs.lstatSync(lockPath);
  assert.equal(finalStat.dev, replacementStat.dev);
  assert.equal(finalStat.ino, replacementStat.ino, 'force cleanup deleted the replacement inode');
  assert.equal(fs.readFileSync(lockPath, 'utf8'), originalRaw);
});

test('--force leaves the game byte-for-byte unchanged when loop termination is unconfirmed', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  if (skipOnWin32(t, 'SIGTERM is TerminateProcess on win32; ignoreTerm cannot survive it')) return;
  const gameDir = tmpGame();
  await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'must-survive-force.txt'), 'old-game');
  const holder = await startOwnedLoopHolder(gameDir, { ignoreTerm: true });
  const before = snapshotTree(gameDir);
  const signals = [];
  let resolverCalls = 0;
  const loop = createGameLoop({
    gameDir,
    resolver: async () => { resolverCalls += 1; return resolverFor(makeAdapter())(); },
    opts: {
      port: 0,
      forceStopMs: 60,
      signalProcess: (pid, signal) => { signals.push([pid, signal]); },
    },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(holder);
  });

  await assert.rejects(loop.bootstrap({ ai: 1, force: true }), (error) => error.code === 'LOOP_ALIVE');
  assert.deepEqual(signals, [[holder.pid, 'SIGTERM'], [holder.pid, 'SIGKILL']]);
  assert.equal(resolverCalls, 0);
  assert.deepEqual(snapshotTree(gameDir), before);
  assert.doesNotThrow(() => process.kill(holder.pid, 0));
});

test('--force treats a reused-pid startTime mismatch as dead and never signals that process', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const signalLog = path.join(gameDir, 'pid-reuse-signals.log');
  const holder = await startOwnedLoopHolder(gameDir, { signalLog });
  // Wrong in this host's own identity format; a foreign format is 'unknown'. #256: on Linux
  // the holder's real evidence with another start tick.
  const reused = reusedPidRecord(holder.pid);
  if (reused === null) {
    await terminateIfAlive(holder);
    t.skip('this Linux runner cannot read the lifetime evidence');
    return;
  }
  fs.writeFileSync(path.join(gameDir, 'loop.lock.d', 'pid'), reused);
  const signals = [];
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: {
      port: 0,
      signalProcess: (pid, signal) => {
        signals.push([pid, signal]);
        process.kill(pid, signal);
      },
    },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(holder);
  });

  await loop.bootstrap({ ai: 1, force: true });
  assert.deepEqual(signals, []);
  assert.equal(fs.existsSync(signalLog), false);
  assert.doesNotThrow(() => process.kill(holder.pid, 0));
  assert.notEqual(processStartTime(holder.pid), 'Mon Jan  1 00:00:00 2001');
});

test('--force treats loop pid reuse after TERM as an identity error, not death, and blocks archive plus KILL', { timeout: 10_000, concurrency: false }, async (t) => {
  if (skipOnWin32(t, 'SIGTERM is TerminateProcess on win32; ignoreTerm cannot survive it')) return;
  const gameDir = tmpGame();
  await initGame(gameDir);
  await execFileAsync(process.execPath, [CLI, 'step', '--new-hand', '--game-dir', gameDir], {
    encoding: 'utf8', timeout: 5_000,
  });
  fs.writeFileSync(path.join(gameDir, 'must-survive-loop-reuse.txt'), 'old-game');
  const holder = await startOwnedLoopHolder(gameDir, { ignoreTerm: true });
  const marker = path.join(os.tmpdir(), `holdem-loop-reused-${process.pid}-${Date.now()}`);
  const before = snapshotTree(gameDir);
  const signals = [];
  const startTimeOf = createStartTimeProbe(ownedProcessStartTime);
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: {
      port: 0,
      forceStopMs: 100,
      pollMs: 10,
      ownedProcessStartTime: startTimeOf,
      signalProcess: (pid, signal) => {
        signals.push([pid, signal]);
        if (pid === holder.pid && signal === 'SIGTERM') {
          fs.writeFileSync(marker, 'term-sent');
          return;
        }
        process.kill(pid, signal);
      },
    },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(holder);
    try { fs.unlinkSync(marker); } catch { /* absent */ }
  });

  startTimeOf.mismatchWhen((pid) => pid === holder.pid && fs.existsSync(marker));
  await assert.rejects(
    loop.bootstrap({ ai: 1, force: true }),
    (error) => error.code === 'LOOP_IDENTITY_MISMATCH',
  );
  startTimeOf.reset();
  assert.deepEqual(signals, [[holder.pid, 'SIGTERM']], 'pid reuse 후 추가 시그널을 보냈다');
  assert.doesNotThrow(() => process.kill(holder.pid, 0));
  assert.deepEqual(snapshotTree(gameDir), before);
});

test('--force rechecks server startTime immediately after async binding and before the first signal', { timeout: 15_000, concurrency: false }, async (t) => {
  if (!REAL_LSOF) {
    t.skip('lsof is required for authoritative listener binding');
    return;
  }
  const gameDir = tmpGame();
  const initialized = await initGame(gameDir);
  await execFileAsync(process.execPath, [CLI, 'step', '--new-hand', '--game-dir', gameDir], {
    encoding: 'utf8', timeout: 5_000,
  });
  fs.writeFileSync(path.join(gameDir, 'must-survive-adjacency.txt'), 'old-game');
  const external = await startExternalServer(gameDir, initialized.sessionToken);
  const holder = await startOwnedLoopHolder(gameDir);
  const marker = path.join(os.tmpdir(), `holdem-server-adjacency-${process.pid}-${Date.now()}`);
  const lsofDir = fs.mkdtempSync(path.join(os.tmpdir(), 'holdem-loop-lsof-'));
  const lsofPath = path.join(lsofDir, 'lsof');
  fs.writeFileSync(lsofPath, `#!/bin/sh\ntouch "${marker}"\nexec ${REAL_LSOF} "$@"\n`);
  fs.chmodSync(lsofPath, 0o755);
  const beforeState = fs.readFileSync(path.join(gameDir, 'state.json'));
  const beforeArchives = fs.existsSync(path.join(gameDir, 'archive'))
    ? fs.readdirSync(path.join(gameDir, 'archive')).sort()
    : [];
  const signals = [];
  const startTimeOf = createStartTimeProbe();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: {
      port: 0,
      lsofPath,
      forceStopMs: 100,
      processStartTime: startTimeOf,
      signalProcess: (pid, signal) => {
        signals.push([pid, signal]);
        if (pid === external.child.pid) return;
        process.kill(pid, signal);
      },
    },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(holder);
    await terminateIfAlive(external.child);
    try { fs.unlinkSync(marker); } catch { /* absent */ }
  });

  startTimeOf.mismatchWhen((pid) => pid === external.child.pid && fs.existsSync(marker));
  await assert.rejects(
    loop.bootstrap({ ai: 1, force: true }),
    (error) => error.code === 'SERVER_IDENTITY_MISMATCH',
  );
  startTimeOf.reset();
  assert.deepEqual(signals, [[holder.pid, 'SIGTERM']], 'binding 후 재사용된 server pid에 시그널을 보냈다');
  assert.doesNotThrow(() => process.kill(external.child.pid, 0));
  assert.deepEqual(fs.readFileSync(path.join(gameDir, 'state.json')), beforeState);
  assert.equal(fs.readFileSync(path.join(gameDir, 'must-survive-adjacency.txt'), 'utf8'), 'old-game');
  assert.deepEqual(
    fs.existsSync(path.join(gameDir, 'archive')) ? fs.readdirSync(path.join(gameDir, 'archive')).sort() : [],
    beforeArchives,
  );
});

test('--force aborts before archive when the stopped server pid is observed as reused', { timeout: 10_000 * WIN32_SCALE, concurrency: false }, async (t) => {
  const gameDir = tmpGame();
  const marker = path.join(os.tmpdir(), `holdem-server-reused-${process.pid}-${Date.now()}`);
  const initialized = await initGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'must-survive-server-reuse.txt'), 'old-game');
  const server = await startExternalServer(gameDir, initialized.sessionToken);
  const holder = await startOwnedLoopHolder(gameDir);
  const beforeState = fs.readFileSync(path.join(gameDir, 'state.json'));
  const beforeArchives = fs.existsSync(path.join(gameDir, 'archive'))
    ? fs.readdirSync(path.join(gameDir, 'archive')).sort()
    : [];
  const startTimeOf = createStartTimeProbe();
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: {
      port: 0,
      forceStopMs: 100,
      processStartTime: startTimeOf,
      signalProcess: (pid, signal) => {
        if (pid === server.child.pid) {
          fs.writeFileSync(marker, signal);
          return;
        }
        process.kill(pid, signal);
      },
    },
  });
  t.after(async () => {
    await loop.requestStop().catch(() => {});
    await terminateIfAlive(holder);
    await terminateIfAlive(server.child);
    try { fs.unlinkSync(marker); } catch { /* already gone */ }
  });

  startTimeOf.mismatchWhen((pid) => pid === server.child.pid && fs.existsSync(marker));
  await assert.rejects(
    loop.bootstrap({ ai: 1, force: true }),
    (error) => error.code === 'SERVER_IDENTITY_MISMATCH',
  );
  startTimeOf.reset();
  assert.equal(fs.readFileSync(marker, 'utf8'), 'SIGTERM');
  assert.doesNotThrow(() => process.kill(server.child.pid, 0));
  assert.deepEqual(fs.readFileSync(path.join(gameDir, 'state.json')), beforeState);
  assert.equal(fs.readFileSync(path.join(gameDir, 'must-survive-server-reuse.txt'), 'utf8'), 'old-game');
  assert.deepEqual(
    fs.existsSync(path.join(gameDir, 'archive'))
      ? fs.readdirSync(path.join(gameDir, 'archive')).sort()
      : [],
    beforeArchives,
  );
});

test('#171: upperAdapter가 null이면 사실 기반 리뷰로 종료한다', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const { loop, calls } = finalizingLoop(t, gameDir, init.sessionToken, { upper: null });

  await loop.resume();
  assert.equal((await loop.run()).phase, 'done');

  const loopState = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(loopState.halt, undefined);
  const expectedBudget = process.platform === 'win32' ? 200_000 : 20_000;
  assert.equal(loopState.finalization.budgetMs, expectedBudget, '기본 finalization 예산은 POSIX 20초, win32 200초다');
  assert.equal(loopState.finalization.resultWaitMs, expectedBudget - 10_000);
  assert.equal(loopState.finalization.cutoff.reviewGate, 'open');
  assert.equal(Object.hasOwn(loopState.finalization, 'deadlineScope'), false);
  assert.equal(Object.hasOwn(loopState.finalization, 'reviewHandoff'), false);
  assert.equal(coachInvocations(calls, 'completeness').length, 0);
  assert.equal(loopState.notices.some((notice) => notice.includes('리뷰')), true);
  assert.match(fs.readFileSync(path.join(gameDir, 'review.md'), 'utf8'), /LLM 설명을 제공할 수 없습니다/);
  assert.equal(coachInvocations(calls, 'reserve').length, 0);
  const note = readJson(path.join(gameDir, 'ui-snapshot.json')).coach.find((row) => row.handNo === 1);
  assert.equal(note.unavailable, true, '코치 노트가 봉인되지 않았다');
  assert.notEqual(readJson(path.join(gameDir, '.coach-authority.json')).publishedSeals['1'], undefined);
  assert.equal(exitCodeFor({ code: 'REVIEW_FAILED' }), 3);
});

test('종료: finalizing 체크포인트는 재개해도 다시 봉인·게시하지 않는다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const first = finalizingLoop(t, gameDir, init.sessionToken, {
    upper: makeCoachAdapter({ evaluatorRounds: [{ raw: '', terminate: { confirmed: false } }] }),
  });
  await first.loop.resume();
  await assert.rejects(first.loop.run(), (error) => error.code === 'REVIEW_FAILED');
  await first.loop.requestStop();

  const snapshotBefore = readJson(path.join(gameDir, 'ui-snapshot.json'));
  const authorityBefore = readJson(path.join(gameDir, '.coach-authority.json'));
  // The second pass reuses the persisted checkpoint: no fixture rewrite.
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).phase, 'finalizing');
  const secondCalls = [];
  const upper = makeCoachAdapter();
  const secondLoop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper, notices: [] }),
    opts: {
      port: 0,
      waitMs: 0,
      onCoachInvoke: (args) => secondCalls.push({ kind: 'coach', args }),
      onPublishInvoke: (args) => secondCalls.push({ kind: 'publish', args }),
    },
  });
  t.after(() => secondLoop.requestStop().catch(() => {}));
  await secondLoop.resume();
  assert.equal((await secondLoop.run()).phase, 'done');

  assert.equal(nonReviewPublishInvocations(secondCalls).length, 0, '봉인된 코치 노트를 다시 게시했다');
  assert.equal(upper.starts.length, 0);
  const snapshotAfter = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(snapshotAfter.publishId, snapshotBefore.publishId + 1, '코치가 아니라 review publishId 한 개만 늘어야 한다');
  assert.deepEqual(snapshotAfter.coach, snapshotBefore.coach);
  const authorityAfter = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.deepEqual(
    Object.keys(authorityAfter.publishedSeals),
    Object.keys(authorityBefore.publishedSeals),
  );
  assert.deepEqual(authorityAfter.publishQueue, {});
  assert.deepEqual(readJson(path.join(gameDir, 'loop-state.json')).finalization.cutoff.sealed, []);
});

test('Task 7B: evaluator는 decision-time process만 받고 종합자는 별도 결과와 players로 review를 원자 게시한 뒤 done 정리한다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  expandFinishedGameToTwoHands(gameDir);
  const playersPath = path.join(gameDir, 'players.json');
  const players = readJson(playersPath);
  const opponent = players.find((player) => player.playerId !== 'user');
  opponent.archetype = 'PRIVATE_ARCHETYPE_SENTINEL';
  fs.writeFileSync(playersPath, JSON.stringify(players));
  const evaluatorText = '표본 2핸드는 참고용입니다. TRACE_ONLY_SENTINEL 결정은 공개 정보 기준으로 과도했습니다.';
  const upper = makeCoachAdapter({
    evaluatorRounds: [{ raw: evaluatorText }],
    synthesizerRounds: [{ raw: VALID_REVIEW }],
  });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper,
    stateOverrides: { handNo: 2 },
  });
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'discard-on-done', createdAt: '2026-08-31T00:00:00.000Z' },
  }));

  await loop.resume();
  const completed = await loop.run();

  assert.equal(completed.phase, 'done');
  assert.match(completed.finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(upper.evaluatorStarts.length, 1);
  assert.equal(upper.synthesizerStarts.length, 1);
  for (const start of [...upper.evaluatorStarts, ...upper.synthesizerStarts]) {
    assert.equal(start.tier, 'upper');
    assert.equal(start.timeoutMs, 300_000);
  }
  const evaluatorPrompt = upper.evaluatorStarts[0].prompt;
  assert.match(evaluatorPrompt, /decision-time process input:/);
  assert.match(evaluatorPrompt, /d-2-preflop-0/);
  assert.equal(evaluatorPrompt.includes('FUTURE_ACTION_SENTINEL'), false);
  assert.equal(evaluatorPrompt.includes('endStacks'), false);
  assert.equal(evaluatorPrompt.includes('showdown'), false);
  assert.equal(evaluatorPrompt.includes('"sample":2'), false);
  assert.equal(evaluatorPrompt.includes('PRIVATE_ARCHETYPE_SENTINEL'), false);
  assert.equal(evaluatorPrompt.includes('"result":"lose"'), false);
  const synthesizerPrompt = upper.synthesizerStarts[0].prompt;
  assert.match(synthesizerPrompt, new RegExp(evaluatorText));
  assert.match(synthesizerPrompt, /"result":"lose"/);
  assert.match(synthesizerPrompt, /replay outcome records/);
  assert.match(synthesizerPrompt, /endStacks/);
  assert.equal(synthesizerPrompt.includes('FUTURE_ACTION_SENTINEL'), true);
  assert.match(synthesizerPrompt, /PRIVATE_ARCHETYPE_SENTINEL/);
  assert.equal(synthesizerPrompt.includes('TRACE_ONLY_SENTINEL'), true, 'evaluator output was not preserved verbatim');

  assert.equal(fs.readFileSync(path.join(gameDir, 'review.md'), 'utf8'), VALID_REVIEW);
  assert.deepEqual(readJson(path.join(gameDir, '.review.json')), { review: VALID_REVIEW });
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, VALID_REVIEW);
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.phase, 'done');
  assert.equal(state.reviewSha256, sha256Text(VALID_REVIEW));
  assert.equal(fs.existsSync(path.join(gameDir, '.player-sessions.json')), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
  assert.equal(upper.disposed, 1);
});

test('Task 7B full review: adapter cleanup 실패는 done을 쓰지 않고 retryable cleanup evidence와 loop lock을 보존한다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'cleanup-failure-session', createdAt: '2026-08-31T00:00:00.000Z' },
  }));
  const upper = makeCoachAdapter();
  upper.dispose = async () => {
    throw Object.assign(new Error('adapter cleanup failed'), { code: 'ADAPTER_CLEANUP_FAILED' });
  };
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });

  await loop.resume();
  await assert.rejects(loop.run(), (error) => error.code === 'ADAPTER_CLEANUP_FAILED');

  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.phase, 'review_published');
  assert.equal(Object.hasOwn(state, 'finishedAt'), false);
  assert.equal(state.cleanupError.code, 'ADAPTER_CLEANUP_FAILED');
  assert.equal(fs.existsSync(path.join(gameDir, '.player-sessions.json')), false);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), true);
});

test('Task 7B full review: session과 adapter cleanup은 lock 소유 중 done checkpoint보다 먼저 끝난다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const sessionsPath = path.join(gameDir, '.player-sessions.json');
  fs.writeFileSync(sessionsPath, JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'cleanup-order-session', createdAt: '2026-08-31T00:00:00.000Z' },
  }));
  const upper = makeCoachAdapter();
  const originalDispose = upper.dispose.bind(upper);
  let observed = null;
  upper.dispose = async () => {
    observed = {
      phase: readJson(path.join(gameDir, 'loop-state.json')).phase,
      sessionsExist: fs.existsSync(sessionsPath),
      lockExists: fs.existsSync(path.join(gameDir, 'loop.lock.d')),
    };
    await originalDispose();
  };
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });

  await loop.resume();
  const completed = await loop.run();

  assert.deepEqual(observed, {
    phase: 'review_published',
    sessionsExist: false,
    lockExists: true,
  });
  assert.equal(completed.phase, 'done');
  assert.match(completed.finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('Task 7B full review: concurrent requestStop이 먼저 시작돼도 done patch를 같은 cleanup에 병합한다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter();
  let loopRef;
  let competingStop;
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper, notices: [] }),
    opts: {
      port: 0,
      beforeDoneRequestStop: () => {
        competingStop = loopRef.requestStop();
      },
    },
  });
  loopRef = loop;
  writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'finalizing', handNo: 1 });
  t.after(() => loop.requestStop().catch(() => {}));

  await loop.resume();
  const completed = await loop.run();
  await competingStop;

  assert.equal(completed.phase, 'done');
  assert.match(completed.finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('#171: 종합자 heading 실패는 종료 확인 뒤 기계 리뷰로 원본 게임과 코치를 보존한다', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter({
    evaluatorRounds: [{ raw: '참고용 과정 평가' }],
    synthesizerRounds: [
      { raw: '필수 heading이 없는 첫 출력' },
      { raw: '## 내 성향 통계\n나머지 세 heading이 없는 두 번째 출력' },
    ],
  });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  const engineBefore = fs.readFileSync(path.join(gameDir, 'state.json'));

  assert.equal((await loop.run()).phase, 'done');

  assert.deepEqual(fs.readFileSync(path.join(gameDir, 'state.json')), engineBefore);
  assert.equal(upper.evaluatorStarts.length, 1);
  assert.equal(upper.synthesizerStarts.length, 2);
  assert.deepEqual(upper.synthesizerStarts.map((start) => start.timeoutMs), [300_000, 300_000]);
  assert.ok(upper.synthesizerStarts[1].prompt.startsWith(upper.synthesizerStarts[0].prompt));
  assert.match(upper.synthesizerStarts[1].prompt, /교정 안내 \(REVIEW_HEADINGS_MISSING\)/);
  assert.deepEqual(
    upper.reviewTerminations.filter((entry) => entry.stage === 'synthesizer').map((entry) => entry.result.confirmed),
    [true, true],
  );
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.phase, 'done');
  assert.equal(state.halt, undefined);
  const review = fs.readFileSync(path.join(gameDir, 'review.md'), 'utf8');
  assert.match(review, /LLM 설명을 제공할 수 없습니다/);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, review);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).coach.length, 1);
});

test('Task 7B: 실패한 evaluator 종료를 확인하지 못하면 retry나 종합자를 시작하지 않는다', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter({
    evaluatorRounds: [
      { raw: '', terminate: { confirmed: false } },
      { raw: '종료 확인 없이 시작하면 안 되는 evaluator retry' },
    ],
  });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();

  await assert.rejects(loop.run(), (error) => error.code === 'REVIEW_FAILED');

  assert.equal(upper.evaluatorStarts.length, 1);
  assert.equal(upper.synthesizerStarts.length, 0);
  assert.deepEqual(upper.reviewTerminations.map((entry) => entry.result.confirmed), [false]);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).phase, 'finalizing');
});

test('#172: review failures classify empty, claims and headings without logging rejected text', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter({
    evaluatorRounds: [{ raw: '' }, { raw: '참고용 과정 평가' }],
    synthesizerRounds: [{ raw: '확정 누수입니다.' }, { raw: '필수 heading이 없습니다.' }],
  });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  assert.equal((await loop.run()).phase, 'done');
  const failures = readLoopLog(gameDir).filter((row) => row.event === 'review-attempt-failed');
  assert.deepEqual(failures.map((row) => row.code), ['EMPTY_REVIEW_OUTPUT', 'REVIEW_CLAIM_REJECTED', 'REVIEW_HEADINGS_MISSING']);
  assert.deepEqual(failures.map((row) => row.retryCorrectionCode), ['EMPTY_REVIEW_OUTPUT', 'REVIEW_CLAIM_REJECTED', null]);
  assert.match(upper.evaluatorStarts[1].prompt, /교정 안내 \(EMPTY_REVIEW_OUTPUT\)/);
  assert.match(upper.synthesizerStarts[1].prompt, /교정 안내 \(REVIEW_CLAIM_REJECTED\)/);
  assert.doesNotMatch(upper.synthesizerStarts[1].prompt, /확정 누수입니다/);
  for (const row of failures) {
    assert.equal(row.outputStatus, 'saved');
    assert.ok(row.message.length > 0);
    assert.equal(row.terminationConfirmed, true);
  }
  assert.equal(fs.readFileSync(path.join(gameDir, failures[0].outputPath), 'utf8'), '');
  assert.equal(fs.readFileSync(path.join(gameDir, failures[1].outputPath), 'utf8'), '확정 누수입니다.');
  assert.doesNotMatch(fs.readFileSync(path.join(gameDir, 'loop.log'), 'utf8'), /확정 누수입니다/);
});

test('#169: real Codex adapter completes first finalization with safe Korean caveats', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const scriptDir = createOwnedTempDir('review-codex-cli');
  const scriptPath = path.join(scriptDir, 'script.json');
  const logPath = path.join(scriptDir, 'calls.jsonl');
  const caveats = [
    '최적·정답 또는 확정된 누수로 판정할 수는 없다.',
    '최적해 판정이 아니라 공개 정보에 근거한 정성적 과정 평가다.',
    '최적성이나 확정적 누수는 판정할 수 없다.',
    '따라서 플레이의 최적성이나 확정적 누수를 판정할 근거는 없다.',
    '선택 자체의 정답 여부보다 사전 계획을 점검한다.',
    '아직 반복 성향이나 확정 누수로 단정할 수는 없습니다.',
    '실제 아키타입은 참고 정보이지 개별 행동의 정답표가 아닙니다.',
    '특정 액션을 정답으로 외우는 것이 아니라 근거를 세운다.',
  ].join('\n');
  const jsonl = (text) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }) + '\n';
  fs.writeFileSync(scriptPath, JSON.stringify({
    matchers: [
      { includes: '역할: 격리 evaluator', reply: jsonl(caveats) },
      { includes: '역할: 종합자', reply: jsonl(VALID_REVIEW + '\n' + caveats) },
    ],
    default: { reply: jsonl(JSON.stringify({ handNo: 1, text: '참고용 코치 기록' })) },
  }));
  const upper = createPlayerRuntime('codex', {
    env: { FAKE_CLI_SCRIPT: scriptPath, FAKE_CLI_LOG: logPath },
    exec: (spec) => spawnCli({ ...spec, command: process.execPath, args: [path.join(ROOT, 'test/helpers/fake-cli.js'), ...spec.args] }),
  });
  t.after(() => upper.dispose());
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  assert.equal((await loop.run()).phase, 'done');
  const calls = fs.readFileSync(logPath, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.filter((row) => row.stdin.includes('역할: 격리 evaluator')).length, 1);
  assert.equal(calls.filter((row) => row.stdin.includes('역할: 종합자')).length, 1);
  assert.ok(calls.every((row) => row.argv.includes('--json')));
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, VALID_REVIEW + '\n' + caveats);
  assert.equal(readLoopLog(gameDir).filter((row) => row.event === 'review-attempt-failed').length, 0);
});

for (const stage of ['evaluator', 'synthesizer']) {
  test(`#171: ${stage} exhaustion requires confirmed termination on the second attempt`, { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
    const gameDir = tmpGame();
    const init = await seedFinishedGame(gameDir);
    const upper = makeCoachAdapter({
      [`${stage}Rounds`]: [{ raw: '' }, { raw: '', terminate: { confirmed: false } }],
    });
    const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
    await loop.resume();
    await assert.rejects(loop.run(), { code: 'REVIEW_FAILED' });
    const state = readJson(path.join(gameDir, 'loop-state.json'));
    assert.equal(state.halt.reason, 'REVIEW_TERMINATION_UNCONFIRMED');
    assert.equal(state.phase, 'finalizing');
    assert.equal(fs.existsSync(path.join(gameDir, 'review.md')), false);
    assert.equal(readLoopLog(gameDir).some((row) => row.event === 'review-machine-fallback'), false);
  });
}

test('#171: an undefined adapter rejection still terminates its review handle', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter({ evaluatorRounds: [{ raw: 'unused', terminate: { confirmed: false } }] });
  const start = upper.oneshotStart.bind(upper);
  upper.oneshotStart = (input) => {
    const handle = start(input);
    return input.prompt.includes('역할: 격리 evaluator')
      ? { ...handle, done: Promise.reject(undefined) }
      : handle;
  };
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  await assert.rejects(loop.run(), { code: 'REVIEW_FAILED' });
  assert.equal(upper.reviewTerminations.length, 1);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).halt.reason, 'REVIEW_TERMINATION_UNCONFIRMED');
  assert.equal(fs.existsSync(path.join(gameDir, 'review.md')), false);
});

for (const opponentRuntime of ['llm', 'policy']) {
  test(`#171: ${opponentRuntime} evaluator exhaustion publishes factual review and supports done resume`, { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
    const gameDir = tmpGame();
    const init = await seedFinishedGame(gameDir);
    const configured = readJson(path.join(gameDir, 'state.json'));
    configured.config.opponentRuntime = opponentRuntime;
    fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(configured));
    const upper = makeCoachAdapter({ evaluatorRounds: [{ raw: '확정 누수라고 판정한다.' }, { error: Object.assign(new Error('CLI failed'), { code: 'CLI_FAILED' }) }] });
    const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper, stateOverrides: { opponentRuntime } });
    await loop.resume();
    const engineBefore = fs.readFileSync(path.join(gameDir, 'state.json'));
    assert.equal((await loop.run()).phase, 'done');
    assert.deepEqual(fs.readFileSync(path.join(gameDir, 'state.json')), engineBefore);
    assert.equal(upper.evaluatorStarts.length, 2);
    assert.equal(upper.synthesizerStarts.length, 0);
    const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
    assert.match(snapshot.review, /LLM 설명을 제공할 수 없습니다/);
    assert.equal(snapshot.coach.length, 1);
    const next = createGameLoop({ gameDir, resolver: async () => { throw new Error('done resume must not resolve models'); }, opts: { port: 0 } });
    t.after(() => next.requestStop().catch(() => {}));
    assert.equal((await next.resume()).phase, 'done');
    assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).publishId, snapshot.publishId);
  });
}

test('#171: corruption discovered after model exhaustion cannot become a fallback', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter({ evaluatorRounds: [{ raw: '' }, {
    raw: '',
    onTerminate: () => {
      const state = readJson(path.join(gameDir, 'state.json'));
      state.result = 'unknown-result';
      fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(state));
    },
  }] });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  await assert.rejects(loop.run(), { code: 'REVIEW_FAILED' });
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).halt.reason, 'BAD_REVIEW_RESULT');
  assert.equal(fs.existsSync(path.join(gameDir, 'review.md')), false);
});

test('#171: fallback rechecks completed-hand authority after the last review child terminates', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter({ evaluatorRounds: [{ raw: '' }, {
    raw: '',
    onTerminate: () => {
      const state = readJson(path.join(gameDir, 'state.json'));
      state.lastHand.handNo += 1;
      fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify(state));
    },
  }] });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  await assert.rejects(loop.run(), { code: 'REVIEW_FAILED' });
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).halt.reason, 'BAD_REVIEW_EVIDENCE');
  assert.equal(fs.existsSync(path.join(gameDir, 'review.md')), false);
});

test('#172: real Codex empty output is classified and private diagnostics do not reach export', { timeout: REVIEW_TEST_TIMEOUT }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const fixture = createOwnedTempDir('review-codex-empty');
  const scriptPath = path.join(fixture, 'script.json');
  const jsonl = (text) => JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }) + '\n';
  fs.writeFileSync(scriptPath, JSON.stringify({
    matchers: [{ includes: '역할: 격리 evaluator', reply: jsonl('') }],
    default: { reply: jsonl(JSON.stringify({ handNo: 1, text: '참고용 코치 기록' })) },
  }));
  const upper = createPlayerRuntime('codex', {
    env: { FAKE_CLI_SCRIPT: scriptPath },
    exec: (spec) => spawnCli({ ...spec, command: process.execPath, args: [path.join(ROOT, 'test/helpers/fake-cli.js'), ...spec.args] }),
  });
  t.after(() => upper.dispose());
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  assert.equal((await loop.run()).phase, 'done');
  const failures = readLoopLog(gameDir).filter((row) => row.event === 'review-attempt-failed');
  assert.deepEqual(failures.map((row) => row.code), ['EMPTY_REVIEW_OUTPUT', 'EMPTY_REVIEW_OUTPUT']);
  for (const row of failures) {
    assert.equal(row.outputStatus, 'saved');
    assert.equal(fs.readFileSync(path.join(gameDir, row.outputPath), 'utf8'), '');
  }
  const sentinel = 'PRIVATE_DIAGNOSTIC_SENTINEL';
  fs.writeFileSync(path.join(gameDir, failures[0].outputPath), sentinel);
  const out = path.join(fixture, 'export.json');
  await execFileAsync(process.execPath, [path.join(ROOT, 'tools/export-hh.js'), '--game-dir', gameDir, '--format', 'canonical-json', '--out', out]);
  assert.doesNotMatch(fs.readFileSync(out, 'utf8'), /PRIVATE_DIAGNOSTIC_SENTINEL|review-diagnostics/);
  assert.doesNotMatch(JSON.stringify(readJson(path.join(gameDir, 'ui-snapshot.json'))), /PRIVATE_DIAGNOSTIC_SENTINEL|review-diagnostics/);
});

test('Task 7B: review_generated resume은 모델을 재호출하지 않고 file envelope만 게시해 done으로 간다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  seedGameOverSnapshot(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({ p1: { sessionId: 'old' } }));
  const upper = makeCoachAdapter();
  const engineCalls = [];
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async ({ need }) => {
      assert.equal(need, 'upper-only');
      return { player: null, upper, notices: [] };
    },
    opts: {
      port: 0,
      onEngineInvoke: (args) => engineCalls.push(args),
      onPublishInvoke: (args) => publishCalls.push(args),
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  await loop.resume();
  const completed = await loop.run();

  assert.equal(completed.phase, 'done');
  assert.equal(upper.evaluatorStarts.length + upper.synthesizerStarts.length, 0);
  assert.equal(engineCalls.some((args) => args[0] === 'init' || args.includes('--new-hand')), false);
  assert.equal(publishCalls.length, 1);
  assert.equal(flagValue(publishCalls[0], '--from'), path.join(gameDir, '.review.json'));
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, VALID_REVIEW);
  assert.equal(fs.existsSync(path.join(gameDir, '.player-sessions.json')), false);
});

test('review_generated with stale view publishes view-only then review', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify({
    revision: 1,
    publishId: 1,
    view: { gameOver: false, handNo: 1, toAct: 'user' },
    log: [],
    coach: [],
    history: [],
  }));
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: makeCoachAdapter(), notices: [] }),
    opts: {
      port: 0,
      onPublishInvoke: (args) => publishCalls.push(args),
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();
  const completed = await loop.run();
  assert.equal(completed.phase, 'done');
  assert.equal(publishCalls.some((args) => args.includes('--view-only')), true);
  assert.equal(flagValue(publishCalls[publishCalls.length - 1], '--from'), path.join(gameDir, '.review.json'));
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).view.gameOver, true);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, VALID_REVIEW);
});

test('finalizing resume with stale view publishes view-only before review', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const upper = makeCoachAdapter();
  const { loop, calls } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify({
    revision: 1,
    publishId: 1,
    view: { gameOver: false, handNo: 1, toAct: 'user' },
    log: [],
    coach: [],
    history: [],
  }));

  await loop.resume();
  const completed = await loop.run();
  assert.equal(completed.phase, 'done');

  const publishes = publishInvocations(calls);
  const viewIndex = publishes.findIndex((args) => args.includes('--view-only'));
  const reviewIndex = publishes.findIndex((args) => (
    path.basename(flagValue(args, '--from') ?? '') === '.review.json'
  ));
  assert.equal(viewIndex >= 0, true);
  assert.equal(reviewIndex >= 0, true);
  assert.equal(viewIndex < reviewIndex, true);
  assert.equal(publishes[viewIndex].includes('--deadline-monotonic-ns'), true);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).view.gameOver, true);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, VALID_REVIEW);
});

test('review_generated retries a leftover view attempt before posting review', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify({
    revision: 1,
    publishId: 1,
    view: { gameOver: false, handNo: 1, toAct: 'user' },
    log: [],
    coach: [],
    history: [],
  }));
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), JSON.stringify({
    body: { publishId: 2, view: { gameOver: true, handNo: 1 }, viewOnly: true },
    expectedGameEpoch: gameEpochOf(init.sessionToken),
  }));
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: makeCoachAdapter(), notices: [] }),
    opts: { port: 0, onPublishInvoke: (args) => publishCalls.push(args) },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();
  const completed = await loop.run();
  assert.equal(completed.phase, 'done');
  assert.equal(publishCalls[0].includes('--retry'), true);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).view.gameOver, true);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, VALID_REVIEW);
});

test('Task 7B: review ack 뒤 phase 전이 전 crash는 snapshot digest로 이중 게시를 생략한다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify({
    revision: 4,
    publishId: 4,
    view: { gameOver: true, result: 'lose' },
    log: [],
    coach: [],
    review: VALID_REVIEW,
    history: [],
  }));
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  const upper = makeCoachAdapter();
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper, notices: [] }),
    opts: { port: 0, onPublishInvoke: (args) => publishCalls.push(args) },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  await loop.resume();
  const completed = await loop.run();

  assert.equal(completed.phase, 'done');
  assert.equal(publishCalls.length, 0);
  assert.equal(upper.evaluatorStarts.length + upper.synthesizerStarts.length, 0);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).publishId, 4);
});

test('Task 7B full review: non-retry review publish 성공 뒤 digest 불일치는 새 publishId 없이 한 번에 fail closed한다', { timeout: 20_000, concurrency: false }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  seedGameOverSnapshot(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  const upper = makeCoachAdapter();
  let newReviewPublishes = 0;
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper, notices: [] }),
    opts: {
      port: 0,
      onPublishInvoke: (args) => {
        if (
          path.basename(flagValue(args, '--from') ?? '') === '.review.json'
          && !args.includes('--retry')
        ) newReviewPublishes += 1;
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();

  const snapshotPath = path.join(gameDir, 'ui-snapshot.json');
  const originalReadFile = fs.readFileSync;
  fs.readFileSync = function readWithReviewDigestMismatch(filePath, ...args) {
    const value = originalReadFile.call(this, filePath, ...args);
    if (path.resolve(String(filePath)) !== snapshotPath || newReviewPublishes === 0) return value;
    const wasBuffer = Buffer.isBuffer(value);
    const snapshot = JSON.parse(wasBuffer ? value.toString('utf8') : String(value));
    snapshot.review = 'post-publish digest mismatch';
    const corrupted = JSON.stringify(snapshot);
    return wasBuffer ? Buffer.from(corrupted) : corrupted;
  };
  try {
    await assert.rejects(loop.run(), (error) => error.code === 'REVIEW_FAILED');
  } finally {
    fs.readFileSync = originalReadFile;
  }

  assert.equal(newReviewPublishes, 1, 'digest 불일치 뒤 새 review publishId를 만들었다');
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.phase, 'review_generated');
  assert.equal(state.halt.code, 'REVIEW_FAILED');
});

test('Task 7B: review ack 뒤 attempt 삭제 전 crash는 recorded body를 --retry로 청소하고 새 publishId를 만들지 않는다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify({
    revision: 1,
    publishId: 1,
    view: { gameOver: true, result: 'lose' },
    log: [],
    coach: [],
    review: VALID_REVIEW,
    history: [],
  }));
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), JSON.stringify({
    body: { publishId: 1, review: VALID_REVIEW },
    expectedGameEpoch: gameEpochOf(init.sessionToken),
  }));
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: makeCoachAdapter(), notices: [] }),
    opts: { port: 0, onPublishInvoke: (args) => publishCalls.push(args) },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  await loop.resume();
  assert.equal((await loop.run()).phase, 'done');

  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0].includes('--retry'), true);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).publishId, 1);
});

test('malformed leftover attempt still halts REVIEW_FAILED', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  seedGameOverSnapshot(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), '{not json');
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: makeCoachAdapter(), notices: [] }),
    opts: { port: 0, onPublishInvoke: (args) => publishCalls.push(args) },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();
  await assert.rejects(loop.run(), (error) => error.code === 'REVIEW_FAILED');
  assert.equal(publishCalls[0].includes('--retry'), true);
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(state.halt.code, 'REVIEW_FAILED');
  assert.equal(state.phase, 'review_generated');
});

test('Task 7B: review_generated의 pending attempt는 --retry로 exact body를 해소한 뒤 done으로 간다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  fs.writeFileSync(path.join(gameDir, 'review.md'), VALID_REVIEW);
  fs.writeFileSync(path.join(gameDir, 'ui-snapshot.json'), JSON.stringify({
    revision: 0,
    publishId: 0,
    view: { gameOver: true, result: 'lose' },
    log: [],
    coach: [],
    history: [],
  }));
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), JSON.stringify({
    body: { publishId: 1, review: VALID_REVIEW },
    expectedGameEpoch: gameEpochOf(init.sessionToken),
  }));
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_generated',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  const upper = makeCoachAdapter();
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper, notices: [] }),
    opts: { port: 0, onPublishInvoke: (args) => publishCalls.push(args) },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  await loop.resume();
  const completed = await loop.run();

  assert.equal(completed.phase, 'done');
  assert.equal(publishCalls.length, 1);
  assert.equal(publishCalls[0].includes('--retry'), true);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  assert.equal(readJson(path.join(gameDir, 'ui-snapshot.json')).review, VALID_REVIEW);
});

test('Task 7B: review_published resume은 게시·모델·new-hand 없이 finishedAt과 session cleanup만 완료한다', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'review_published',
    reviewSha256: sha256Text(VALID_REVIEW),
  });
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({ p1: { sessionId: 'old' } }));
  const upper = makeCoachAdapter();
  const engineCalls = [];
  const publishCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async ({ need }) => {
      assert.equal(need, 'upper-only');
      return { player: null, upper, notices: [] };
    },
    opts: {
      port: 0,
      onEngineInvoke: (args) => engineCalls.push(args),
      onPublishInvoke: (args) => publishCalls.push(args),
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));

  await loop.resume();
  const completed = await loop.run();

  assert.equal(completed.phase, 'done');
  assert.match(completed.finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.equal(publishCalls.length, 0);
  assert.equal(engineCalls.some((args) => args[0] === 'init' || args.includes('--new-hand')), false);
  assert.equal(upper.evaluatorStarts.length + upper.synthesizerStarts.length, 0);
  assert.equal(fs.existsSync(path.join(gameDir, '.player-sessions.json')), false);
});

test('Task 7B: gameOver resume phase 유도는 loop-state 유무와 무관하게 init/new-hand 없이 종료한다', { timeout: 40_000 }, async (t) => {
  for (const existingPhase of [null, 'playing']) {
    await t.test(existingPhase ?? 'missing-loop-state', { timeout: 20_000 }, async (st) => {
      const gameDir = tmpGame();
      const init = await seedFinishedGame(gameDir);
      if (existingPhase) writeLoopStateFixture(gameDir, init.sessionToken, { phase: existingPhase });
      const upper = makeCoachAdapter();
      const engineCalls = [];
      const loop = createGameLoop({
        gameDir,
        resolver: async ({ need }) => {
          assert.equal(need, 'upper-only');
          return { player: null, upper, notices: [] };
        },
        opts: { port: 0, onEngineInvoke: (args) => engineCalls.push(args) },
      });
      st.after(() => loop.requestStop().catch(() => {}));

      const resumed = await loop.resume();
      assert.equal(resumed.phase, 'finalizing');
      const completed = await loop.run();

      assert.equal(completed.phase, 'done');
      assert.equal(engineCalls.some((args) => args[0] === 'init' || args.includes('--new-hand')), false);
    });
  }
});

test('production --store-dir creates permanent sessions and resume reuses current', { timeout: 60_000, concurrency: false }, async (t) => {
  if (skipOnWin32(t, 'production spawn uses POSIX PATH/shebang fixtures')) return;
  const storeDir = tmpGame();
  const binDir = createOwnedTempDir('holdem-store-main-bin');
  const claudePath = path.join(binDir, 'claude');
  fs.writeFileSync(claudePath, `#!/usr/bin/env node
    const fs = require('node:fs');
    const args = process.argv.slice(2);
    fs.readFileSync(0, 'utf8');
    if (args.includes('stream-json')) {
      process.stdout.write(JSON.stringify({type:'system',subtype:'init',tools:[],mcp_servers:[],plugins:[],hooks:[]}) + '\\n');
      process.stdout.write(JSON.stringify({type:'result',result:'ok'}) + '\\n');
    } else {
      process.stdout.write('ready\\n');
    }
  `);
  fs.chmodSync(claudePath, 0o755);
  const children = new Set();
  const sessions = new Set();
  const stopSessionRelay = async (sessionDir) => {
    const file = path.join(sessionDir, 'lock.json');
    if (!fs.existsSync(file)) return;
    const lock = readJson(file);
    const start = processStartTime(lock.serverPid);
    if (start === null) { await waitUntilDead(lock.serverPid); return; }
    const { stdout } = await execFileAsync(REAL_PS, ['-p', String(lock.serverPid), '-o', 'args=']);
    const args = stdout.trim();
    assert.ok(args.includes(SERVER) && args.includes(sessionDir));
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      if (processStartTime(lock.serverPid) === null) { await waitUntilDead(lock.serverPid); return; }
      assert.equal(processStartTime(lock.serverPid), start);
      assert.equal((await execFileAsync(REAL_PS, ['-p', String(lock.serverPid), '-o', 'args='])).stdout.trim(), args);
      assert.equal(processStartTime(lock.serverPid), start);
      process.kill(lock.serverPid, signal);
      try { await waitUntilDead(lock.serverPid); return; } catch (error) { if (signal === 'SIGKILL') throw error; }
    }
  };
  t.after(async () => {
    await Promise.all([...children].map((child) => terminateIfAlive(child)));
    for (const sessionDir of sessions) await stopSessionRelay(sessionDir);
    if (fs.existsSync(path.join(storeDir, '.training', 'study-service.json'))) {
      const service = await inspectStudyService(storeDir);
      if (service.status === 'running') {
        await stopStudyService(storeDir, { expectedInstanceId: service.instanceId });
        assert.throws(() => process.kill(service.pid, 0), (error) => error.code === 'ESRCH');
      }
    }
  });

  const launch = async (mode, expectedPreviousGameId = null) => {
    const argv = [GAME_LOOP, '--store-dir', storeDir, '--player-runtime', 'claude', '--port', '0'];
    if (mode === 'resume') argv.push('--resume');
    else argv.push('--ai', '1', '--stack', '100');
    const child = spawn(process.execPath, argv, {
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH}` },
      stdio: 'ignore',
    });
    children.add(child);
    const selected = await waitFor(() => {
      try {
        const current = readJson(path.join(storeDir, '.session-store', 'current.json'));
        if (mode === 'new' && expectedPreviousGameId !== null && current.gameId === expectedPreviousGameId) return null;
        if (mode === 'resume' && expectedPreviousGameId !== null && current.gameId !== expectedPreviousGameId) return null;
        const sessionDir = path.join(storeDir, '.session-store', current.sessionRel);
        sessions.add(sessionDir);
        const loopState = readJson(path.join(sessionDir, 'loop-state.json'));
        if (loopState.phase !== 'playing') return null;
        return { current, sessionDir, loopState };
      } catch {
        return null;
      }
    }, `store ${mode} did not reach playing`, 10_000);
    const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
    await new Promise((resolve) => setTimeout(resolve, 100));
    child.kill('SIGTERM');
    let outcome = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve({ timeout: true }), 2_000)),
    ]);
    if (outcome.timeout) {
      child.kill('SIGKILL');
      outcome = await exited;
    }
    assert.equal(
      (outcome.code === 0 && outcome.signal === null) || outcome.signal === 'SIGTERM' || outcome.signal === 'SIGKILL',
      true,
      JSON.stringify(outcome),
    );
    await stopSessionRelay(selected.sessionDir);
    children.delete(child);
    return selected;
  };

  const first = await launch('new');
  const firstStatePath = path.join(first.sessionDir, 'state.json');
  const firstBytes = fs.readFileSync(firstStatePath);
  const firstInode = fs.statSync(first.sessionDir).ino;
  const second = await launch('new', first.current.gameId);
  assert.notEqual(second.current.gameId, first.current.gameId);
  assert.equal(fs.statSync(first.sessionDir).ino, firstInode);
  assert.deepEqual(fs.readFileSync(firstStatePath), firstBytes);
  assert.equal(fs.existsSync(path.join(first.sessionDir, 'archive')), false);

  const tokenBeforeResume = readJson(path.join(second.sessionDir, 'state.json')).sessionToken;
  const resumed = await launch('resume', second.current.gameId);
  assert.equal(resumed.current.gameId, second.current.gameId);
  assert.equal(readJson(path.join(resumed.sessionDir, 'state.json')).sessionToken, tokenBeforeResume);
});

test('CLI parser covers the full surface and halt errors map to stable process exits', () => {
  assert.deepEqual(parseGameLoopArgs([
    '--game-dir', '/tmp/g', '--ai', '3', '--stack', '900', '--level-every', '4',
    '--blinds', '15/30', '--force', '--player-runtime', 'codex',
    '--practice-focus-file', '/tmp/focus.json',
  ]), {
    gameDir: path.resolve('/tmp/g'),
    ai: 3,
    stack: 900,
    levelEvery: 4,
    blinds: '15/30',
    force: true,
    resume: false,
    mirrorSelf: false,
    exploitSelf: false,
    playerRuntime: 'codex',
    practiceFocusFile: path.resolve('/tmp/focus.json'),
    mode: undefined,
    stackBb: undefined,
    hands: undefined,
    opponentRuntime: undefined,
    solverAdapterId: undefined,
  });
  assert.equal(parseGameLoopArgs(['--ai', '1', '--opponent-runtime', 'policy']).opponentRuntime, 'policy');
  assert.deepEqual(
    engineInitFlags({ mode: 'cash-training', stackBb: 100, hands: 20, blinds: '50/100' }),
    ['--blinds', '50/100', '--mode', 'cash-training', '--stack-bb', '100', '--hands', '20'],
  );
  assert.deepEqual(
    engineInitFlags({ opponentRuntime: 'policy' }),
    ['--opponent-runtime', 'policy'],
  );
  assert.equal(parseGameLoopArgs(['--resume', '--game-dir', '/tmp/g']).resume, true);
  assert.equal(parseGameLoopArgs(['--store-dir', '/tmp/store', '--ai', '2']).storeDir, path.resolve('/tmp/store'));
  assert.throws(
    () => parseGameLoopArgs(['--store-dir', '/tmp/store', '--game-dir', '/tmp/game', '--ai', '2']),
    (error) => error.code === 'USAGE',
  );
  assert.throws(() => parseGameLoopArgs(['--unknown']), (error) => error.code === 'USAGE');
  assert.throws(() => parseGameLoopArgs(['--ai']), (error) => error.code === 'USAGE');
  assert.equal(exitCodeFor(null), 0);
  assert.equal(exitCodeFor({ code: 'repair_failed' }), 2);
  assert.equal(exitCodeFor({ code: 'REVIEW_FAILED' }), 3);
  assert.equal(exitCodeFor({ code: 'NO_PLAYER_RUNTIME' }), 4);
  assert.equal(exitCodeFor({ code: 'STOPPING' }), 5);
});

// S2 accepted-review regressions use the real capture/reserve/seal/publish lifecycle.
function removeProcessDecisions(gameDir) {
  const file = path.join(gameDir, 'state.json');
  const state = readJson(file);
  if (state.lastHand) state.lastHand.decisions = [];
  if (state.hand) state.hand.decisions = [];
  fs.writeFileSync(file, JSON.stringify(state));
  for (const name of fs.existsSync(path.join(gameDir, 'hands')) ? fs.readdirSync(path.join(gameDir, 'hands')) : []) {
    const target = path.join(gameDir, 'hands', name);
    const record = readJson(target);
    record.decisions = [];
    fs.writeFileSync(target, JSON.stringify(record));
  }
}

test('S2 unavailable-only coaching seals and publishes without any model call', { timeout: 20_000 }, async (t) => {
  const calls = [];
  const upper = makeCoachAdapter();
  const { gameDir, loop } = await setupCoachHand(t, {
    upper, loopOpts: { onCoachInvoke: (args) => calls.push({ kind: 'coach', args }) },
  });
  removeProcessDecisions(gameDir);
  const running = startRun(loop);
  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.equal(upper.starts.length, 0, 'missing decisions must never receive ordinary coaching');
  assert.equal(note.unavailable, true);
  assert.equal(coachInvocations(calls, 'reserve').length, 1);
  assert.equal(coachInvocations(calls, 'bind-handle').length, 0);
  const completed = coachInvocations(calls, 'complete-unavailable');
  assert.equal(completed.length, 1);
  assert.notEqual(flagValue(completed[0], '--generation'), null);
  const auth = readJson(path.join(gameDir, '.coach-authority.json'));
  assert.ok(auth.publishedSeals['1']);
  assert.deepEqual(auth.publishQueue, {});
});

test('S2 unavailable-only final review closes the existing lifecycle without evaluator or synthesizer', { timeout: 20_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  removeProcessDecisions(gameDir);
  const upper = makeCoachAdapter();
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper });
  await loop.resume();
  assert.equal((await loop.run()).phase, 'done');
  assert.equal(upper.evaluatorStarts.length + upper.synthesizerStarts.length + upper.starts.length, 0);
  const snapshot = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.match(snapshot.review, /판정 불가/);
  assert.match(snapshot.review, /결정 시점/);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).finalization.cutoff.reviewGate, 'open');
  assert.equal(fs.existsSync(path.join(gameDir, 'loop.lock.d')), false);
});

test('S2 coach rejects unsupported authority through both existing attempts and publishes unavailable', { timeout: 20_000 }, async (t) => {
  const upper = makeCoachAdapter({ rounds: [
    { raw: JSON.stringify({ handNo: 1, text: '이것이 GTO 전략입니다.' }) },
    { raw: JSON.stringify({ handNo: 1, text: 'EV 3bb를 벌었으므로 확정 누수는 없습니다.' }) },
  ] });
  const { gameDir, loop } = await setupCoachHand(t, { upper });
  const running = startRun(loop);
  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.equal(upper.starts.length, 2);
  assert.equal(note.unavailable, true);
  assert.doesNotMatch(note.text, /GTO 전략|EV 3bb/);
});

test('S2 evaluator and synthesizer authority claims cannot cross retries or publication', { timeout: 30_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  expandFinishedGameToTwoHands(gameDir);
  const upper = makeCoachAdapter({
    evaluatorRounds: [{ raw: 'This is the optimal choice.' }, { raw: '참고용 과정 평가입니다.' }],
    synthesizerRounds: [{ raw: `${VALID_REVIEW}\nThis move is solver certified.` }, { raw: VALID_REVIEW }],
  });
  const logs = [];
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, { upper, stateOverrides: { handNo: 2 }, loopOpts: { log: (entry) => logs.push(entry) } });
  await loop.resume();
  assert.equal((await loop.run()).phase, 'done');
  // D9: an evaluator output that is nothing but an authority claim loses all of
  // its substance and is retried; the synthesizer's single bad sentence is
  // removed instead, so its first attempt is kept.
  assert.equal(upper.evaluatorStarts.length, 2);
  assert.equal(upper.synthesizerStarts.length, 1);
  assert.equal(upper.synthesizerStarts.some((row) => row.prompt.includes('the optimal choice')), false);
  assert.ok(upper.evaluatorStarts[1].prompt.startsWith(upper.evaluatorStarts[0].prompt));
  assert.match(upper.evaluatorStarts[1].prompt, /교정 안내 \(REVIEW_CLAIM_REJECTED\)/);
  assert.doesNotMatch(upper.evaluatorStarts[1].prompt, /the optimal choice|This move is solver certified/);
  assert.ok(logs.some((entry) => entry?.event === 'review-sanitized' || entry?.[0] === 'review-sanitized'
    || JSON.stringify(entry).includes('review-sanitized')));
  const review = readJson(path.join(gameDir, 'ui-snapshot.json')).review;
  assert.doesNotMatch(review, /the optimal choice|solver certified/);
  assert.match(review, /## 내 성향 통계/);
});

test('S2 mixed coaching sends eligible decisions only and appends a separate unavailable notice', { timeout: 20_000 }, async (t) => {
  const upper = makeCoachAdapter();
  const { gameDir, loop } = await setupCoachHand(t, { upper });
  const stateFile = path.join(gameDir, 'state.json');
  const state = readJson(stateFile);
  const decision = structuredClone(state.hand.decisions.find((row) => row.actorId === 'user'));
  decision.decisionId = 'd-1-turn-999';
  decision.legal = null;
  decision.chosenAction.outcome = 'UNAVAILABLE_PRIVATE_SENTINEL';
  state.hand.decisions.push(decision);
  fs.writeFileSync(stateFile, JSON.stringify(state));
  const running = startRun(loop);
  const note = await waitForCoachNote(gameDir, 1);
  await stopRun(loop, running);
  assert.equal(upper.starts.length, 1);
  assert.match(note.text, /과정 판정 불가/);
  assert.match(note.text, /기본 코치 응답/);
});

test('S2 mixed review sends eligible hands only and retains deterministic excluded-hand notices', { timeout: 25_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  expandFinishedGameToTwoHands(gameDir);
  const archiveFile = path.join(gameDir, 'hands', 'hand-0001.json');
  const archive = readJson(archiveFile);
  archive.decisions[0].legal = null;
  archive.endStacks = { user: 'UNAVAILABLE_OUTCOME_SENTINEL' };
  fs.writeFileSync(archiveFile, JSON.stringify(archive));
  const upper = makeCoachAdapter();
  const logs = [];
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper, stateOverrides: { handNo: 2 }, loopOpts: { log: (entry) => logs.push(entry) },
  });
  try {
    await loop.resume();
    assert.equal((await loop.run()).phase, 'done');
  } catch (error) {
    t.diagnostic(JSON.stringify({ code: error.code, events: logs, loopState: readJson(path.join(gameDir, 'loop-state.json')) }));
    throw error;
  }
  assert.equal(upper.evaluatorStarts.length, 1);
  assert.equal(upper.synthesizerStarts.length, 1);
  assert.doesNotMatch(upper.evaluatorStarts[0].prompt, /d-1-preflop-0|UNAVAILABLE_OUTCOME_SENTINEL|"processStatus":"unavailable"/);
  assert.match(upper.evaluatorStarts[0].prompt, /d-2-preflop-0/);
  assert.doesNotMatch(upper.synthesizerStarts[0].prompt, /UNAVAILABLE_OUTCOME_SENTINEL|과정 판정 불가/);
  const review = readJson(path.join(gameDir, 'ui-snapshot.json')).review;
  assert.match(review, /과정 판정 불가: 핸드 1/);
  assert.match(review, /팟 오즈 확인/);
});

const REASON_TOKEN = 'ZXQ_P3_REASON_TOKEN';
const NOTE_TOKEN = 'ZXQ_P3_NOTE_TOKEN';
const FOLD_CARD_TOKEN = 'Qc';

function replayPendingPath(gameDir) {
  return path.join(gameDir, '.replay-pending.json');
}

function readReplayPending(gameDir) {
  const file = replayPendingPath(gameDir);
  if (!fs.existsSync(file)) return null;
  return readJson(file);
}

function snapshotReplayRows(gameDir) {
  const snap = readJson(path.join(gameDir, 'ui-snapshot.json'));
  const raw = snap.handReplays ?? [];
  return Array.isArray(raw) ? raw : Object.values(raw);
}

test('P3: validatedDecision keeps a normalized reason and omits empty/non-string values', async () => {
  const { validatedDecision } = await import('../tools/game-loop.js');
  const next = {
    decisionId: 'd-1-preflop-0',
    message: 'legal 수치: canCheck=false callAmount=50 canRaise=true minRaiseTo=100 maxRaiseTo=500',
  };
  const kept = validatedDecision(JSON.stringify({
    decisionId: 'd-1-preflop-0', action: 'fold', reason: `  ${REASON_TOKEN}  \n`,
  }), next);
  assert.equal(kept.action, 'fold');
  assert.equal(kept.reason, REASON_TOKEN);

  const long = '한'.repeat(200);
  const cut = validatedDecision(JSON.stringify({
    decisionId: 'd-1-preflop-0', action: 'fold', reason: long,
  }), next);
  assert.equal([...cut.reason].length, 160);

  for (const reason of [12, '', '   ', '\n\t']) {
    const action = validatedDecision(JSON.stringify({
      decisionId: 'd-1-preflop-0', action: 'fold', reason,
    }), next);
    assert.equal(action.action, 'fold');
    assert.equal('reason' in action, false, `reason=${JSON.stringify(reason)}`);
  }
});

test('P3: validatedUserAction keeps string notes, ignores unknown keys, and drops non-string notes', async () => {
  const { validatedUserAction } = await import('../tools/game-loop.js');
  const kept = validatedUserAction({
    action: 'call', note: NOTE_TOKEN, surprise: true, extra: 'x',
  });
  assert.deepEqual(kept, { action: 'call', note: NOTE_TOKEN });
  assert.equal('surprise' in kept, false);

  const ignored = validatedUserAction({ action: 'fold', note: 12, surprise: true });
  assert.deepEqual(ignored, { action: 'fold' });
});

test('P3: LLM reason is written to .decision-meta.json and --meta-file, never argv', { timeout: 15_000 }, async (t) => {
  const engineCalls = [];
  const adapter = makeAdapter({
    onDecide: async ({ message }) => ({
      raw: JSON.stringify({
        decisionId: decisionIdOfMessage(message),
        action: 'fold',
        reason: REASON_TOKEN,
      }),
    }),
  });
  const { gameDir, loop } = await setupAiFirst(t, {
    adapter,
    loopOpts: { onEngineInvoke: (args) => engineCalls.push(args) },
  });
  await runUntilUserBoundary(loop, gameDir);

  const step = engineCalls.find((args) => args[0] === 'step' && args.includes('p1') && args.includes('fold'));
  assert.ok(step, 'p1 fold step was not invoked');
  assert.equal(step.includes('--meta-file'), true);
  assert.equal(step.some((arg) => String(arg).includes(REASON_TOKEN)), false);
  const metaFile = step[step.indexOf('--meta-file') + 1];
  assert.equal(path.resolve(metaFile), path.join(gameDir, '.decision-meta.json'));
  const meta = readJson(path.join(gameDir, '.decision-meta.json'));
  assert.equal(meta.reason, REASON_TOKEN);
  assert.equal(typeof meta.decisionId, 'string');
  const record = readJson(path.join(gameDir, 'state.json')).lastHand;
  assert.equal(record.actions.find((row) => row.playerId === 'p1')?.reason, REASON_TOKEN);
});

test('P3: failed LLM response never invokes force-default or decision metadata', { timeout: 15_000 }, async (t) => {
  const engineCalls = [];
  const adapter = makeAdapter({
    onDecide: async ({ timeoutMs }) => new Promise((_, reject) => {
      setTimeout(() => {
        reject(Object.assign(new Error('adapter timeout'), { code: 'TIMEOUT' }));
      }, timeoutMs);
    }),
  });
  const { gameDir, loop } = await setupAiFirst(t, {
    adapter,
    loopOpts: {
      watchdog: { t1Ms: 20, t2Ms: 15 },
      onEngineInvoke: (args) => engineCalls.push(args),
    },
  });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  const forced = engineCalls.find((args) => args.includes('--force-default'));
  assert.equal(forced, undefined);
  assert.equal(engineCalls.some((args) => args.includes('--meta-file')), false);
  assert.deepEqual(readJson(path.join(gameDir, 'state.json')).hand.actions, []);
});

test('P3: stale --meta-file is dropped, action still applies, log and notice fire once', { timeout: 15_000 }, async (t) => {
  const adapter = makeAdapter({
    onDecide: async ({ message }) => ({
      raw: JSON.stringify({
        decisionId: decisionIdOfMessage(message),
        action: 'fold',
        reason: REASON_TOKEN,
      }),
    }),
  });
  const { gameDir, loop } = await setupAiFirst(t, {
    adapter,
    loopOpts: {
      onEngineInvoke: (args) => {
        const index = args.indexOf('--meta-file');
        if (index === -1) return;
        fs.writeFileSync(args[index + 1], JSON.stringify({
          decisionId: 'stale-decision',
          reason: REASON_TOKEN,
        }));
      },
    },
  });
  await runUntilUserBoundary(loop, gameDir);
  const action = readJson(path.join(gameDir, 'state.json')).lastHand.actions.find((row) => row.playerId === 'p1');
  assert.equal(action.action, 'fold');
  assert.equal('reason' in action, false);
  const dropped = readLoopLog(gameDir).filter((row) => row.event === 'decision-meta-dropped');
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].code, 'META_STALE');
  assert.equal(dropped[0].playerId, 'p1');
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices
    .filter((row) => /decision-meta|META_STALE/.test(row));
  assert.equal(notices.length, 1);
});

test('P3: wait-action note is written to --meta-file; unknown keys still apply', { timeout: 15_000 }, async (t) => {
  const engineCalls = [];
  const { gameDir, loop } = await setupUserFirst(t, {
    loopOpts: { onEngineInvoke: (args) => engineCalls.push(args) },
  });
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const action = preferredUserAction(snapshot.view.legal);
  await postUserAction(lock, { ...action, note: NOTE_TOKEN, surprise: 'ignore-me' });
  await waitWhileRunning(
    running,
    () => waitForUserAction(gameDir, (entry) => entry.decisionId === action.decisionId),
    'user action with note was not applied',
  );
  await stopRun(loop, running);

  const step = engineCalls.find((args) => args[0] === 'step' && args.includes('user'));
  assert.ok(step);
  assert.equal(step.includes('--meta-file'), true);
  assert.equal(step.some((arg) => String(arg).includes(NOTE_TOKEN)), false);
  const meta = readJson(path.join(gameDir, '.decision-meta.json'));
  assert.equal(meta.note, NOTE_TOKEN);
  const applied = [
    ...(readJson(path.join(gameDir, 'state.json')).hand?.actions ?? []),
    ...(readJson(path.join(gameDir, 'state.json')).lastHand?.actions ?? []),
  ].find((row) => row.playerId === 'user');
  assert.equal(applied.note, NOTE_TOKEN);
});

test('P3: fresh bootstrap init argv includes showdown-policy and replay-reveal', { timeout: 10_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const engineCalls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: { port: 0, onEngineInvoke: (args) => engineCalls.push(args) },
  });
  t.after(() => loop.requestStop());
  await loop.bootstrap({
    ai: 1,
    stack: 100,
    showdownPolicy: 'open',
    replayReveal: 'all',
  });
  const init = engineCalls.find((args) => args[0] === 'init');
  assert.ok(init);
  assert.equal(init[init.indexOf('--showdown-policy') + 1], 'open');
  assert.equal(init[init.indexOf('--replay-reveal') + 1], 'all');
  const flags = engineInitFlags(applyModeDefaults(parseGameLoopArgs(['--store-dir', '/tmp/p3-fresh'])));
  assert.equal(flags.includes('--showdown-policy'), true);
  assert.equal(flags[flags.indexOf('--showdown-policy') + 1], 'open');
  assert.equal(flags[flags.indexOf('--replay-reveal') + 1], 'all');
  assert.equal(
    engineInitFlags(applyModeDefaults(parseGameLoopArgs(['--resume', '--store-dir', '/tmp/p3-fresh']))).includes('--showdown-policy'),
    false,
  );
  assert.equal(
    engineInitFlags(applyModeDefaults(parseGameLoopArgs(['--game-dir', '/tmp/p3-legacy', '--ai', '2']))).includes('--showdown-policy'),
    false,
  );
});

test('P3: closing-step crash resume publishes the lost handReplay trigger', { timeout: 20_000 }, async (t) => {
  const { gameDir, loop: first } = await setupAiFirst(t, { adapter: makeAdapter() });
  await cliJson(gameDir, ['step', '--new-hand']);
  const closed = await cliJson(gameDir, ['apply', 'p1', 'fold']);
  assert.equal(closed.handOver, true);
  assert.equal(readJson(path.join(gameDir, 'state.json')).hand, null);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  await seedEmptyCoachAuthority(gameDir, readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId);
  await first.requestStop();

  const pendingAtPublish = [];
  const loop = createGameLoop({
    gameDir,
    resolver: resolverFor(makeAdapter()),
    opts: {
      port: 0,
      waitMs: 0,
      onPublishInvoke: () => {
        pendingAtPublish.push(readReplayPending(gameDir));
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();
  await runUntilUserBoundary(loop, gameDir);

  assert.ok(pendingAtPublish[0]?.handNos?.includes(1), 'resume did not load the lost hand into pending before the first publish');
  assert.equal(snapshotReplayRows(gameDir).some((row) => row.handNo === 1 && !row.unavailable), true);
});

test('P3: last-hand gameOver crash still carries the trigger on the game-over view publish', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  assert.equal(readJson(path.join(gameDir, 'state.json')).gameOver, true);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  const pendingAtPublish = [];
  const upper = makeCoachAdapter({
    evaluatorRounds: [{ raw: '표본 1핸드는 참고용입니다.' }],
    synthesizerRounds: [{ raw: VALID_REVIEW }],
  });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper,
    stateOverrides: { phase: 'playing', handNo: 1 },
    loopOpts: {
      onPublishInvoke: () => pendingAtPublish.push(readReplayPending(gameDir)),
    },
  });
  await loop.resume();
  const done = await loop.run();
  assert.ok(['done', 'review_published', 'finalizing', 'review_generated'].includes(done.phase));
  assert.ok(pendingAtPublish[0]?.handNos?.includes(1), 'gameOver resume did not fill pending before finalization publish');
  assert.equal(snapshotReplayRows(gameDir).some((row) => row.handNo === 1 && !row.unavailable), true);
});

test('P3: corrupt .replay-pending.json does not halt run', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter(), loopOpts: { waitMs: 0 } });
  fs.writeFileSync(replayPendingPath(gameDir), '{not-json');
  const running = startRun(loop);
  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'corrupt pending halted run with BAD_REPLAY_PENDING');
  await stopRun(loop, running);
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices
    .filter((row) => /replay-pending/i.test(row));
  assert.ok(notices.length >= 1, 'corrupt pending was not noticed');
  assert.equal(readLoopLog(gameDir).some((row) => row.event === 'replay-pending-unreadable'), true);
  assert.notEqual(readJson(path.join(gameDir, 'loop-state.json')).halt?.code, 'BAD_REPLAY_PENDING');
});

test('P3: view-only BAD_ATTEMPT recovery still posts pending handNos and records marker notices', { timeout: 15_000 }, async (t) => {
  const { gameDir, loop } = await setupAiFirst(t, { adapter: makeAdapter(), loopOpts: { waitMs: 0 } });
  fs.writeFileSync(replayPendingPath(gameDir), JSON.stringify({ handNos: [99] }));
  fs.writeFileSync(path.join(gameDir, '.publish-attempt.json'), '{broken-json');
  const running = startRun(loop);
  await waitWhileRunning(running, () => waitForUserSnapshot(gameDir), 'BAD_ATTEMPT recovery did not resume play');
  await stopRun(loop, running);

  const marker = snapshotReplayRows(gameDir).find((row) => row.handNo === 99);
  assert.ok(marker);
  assert.equal(marker.unavailable, true);
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices
    .filter((row) => /99|REPLAY_NOT_COMPLETED|handReplay/.test(row));
  assert.ok(notices.length >= 1, 'marker response was not noticed');
  const pending = readReplayPending(gameDir);
  assert.equal(pending?.handNos?.includes(99), false);
});

test('P3: stacked handReplays do not change the next opponent turnSummary bytes', { timeout: 20_000 }, async (t) => {
  const adapter = makeAdapter({
    onDecide: async ({ message }) => ({
      raw: JSON.stringify({
        decisionId: decisionIdOfMessage(message),
        action: 'fold',
        reason: REASON_TOKEN,
      }),
    }),
  });
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await runUntilUserBoundary(loop, gameDir);
  const firstSummary = adapter.decideCalls[0].message;
  assert.ok(snapshotReplayRows(gameDir).length >= 1);
  assert.equal(firstSummary.includes(REASON_TOKEN), false);
  const later = adapter.decideCalls.at(-1).message;
  assert.equal(later.includes(REASON_TOKEN), false);
  assert.equal(later.includes('"reason"') === firstSummary.includes('"reason"'), true);
});

test('P3: synthesizer uses --replay captures; evaluator stays on --redacted', { timeout: 40_000 }, async (t) => {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const statePath = path.join(gameDir, 'state.json');
  const state = readJson(statePath);
  state.config = { ...(state.config ?? {}), replayReveal: 'all' };
  const folded = '2c';
  state.lastHand.holes.p2 = [folded, FOLD_CARD_TOKEN];
  state.lastHand.folded = [...new Set([...(state.lastHand.folded ?? []), 'p2'])];
  state.lastHand.actions = [
    ...(state.lastHand.actions ?? []),
    {
      decisionId: 'd-1-preflop-reason',
      playerId: 'p1',
      action: 'call',
      street: 'preflop',
      potTotal: 100,
      reason: REASON_TOKEN,
    },
  ];
  fs.writeFileSync(statePath, JSON.stringify(state));
  fs.mkdirSync(path.join(gameDir, 'hands'), { recursive: true });
  fs.writeFileSync(path.join(gameDir, 'hands', 'hand-0001.json'), JSON.stringify(state.lastHand));

  const upper = makeCoachAdapter({
    evaluatorRounds: [{ raw: '표본 1핸드는 참고용입니다. TRACE_EVAL' }],
    synthesizerRounds: [{ raw: VALID_REVIEW }],
  });
  const engineCalls = [];
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper,
    loopOpts: { onEngineInvoke: (args) => engineCalls.push(args) },
  });
  await loop.resume();
  await loop.run();

  const replayCaptures = engineCalls.filter((args) => args[0] === 'hand' && args.includes('--replay'));
  const redactedCaptures = engineCalls.filter((args) => args[0] === 'hand' && args.includes('--redacted'));
  assert.ok(replayCaptures.length >= 1);
  assert.ok(redactedCaptures.length >= 1);
  const evaluatorPrompt = upper.evaluatorStarts[0].prompt;
  assert.equal(evaluatorPrompt.includes(REASON_TOKEN), false);
  assert.equal(evaluatorPrompt.includes(FOLD_CARD_TOKEN), false);
  const synthesizerPrompt = upper.synthesizerStarts[0].prompt;
  assert.match(synthesizerPrompt, /replay/);
  assert.equal(synthesizerPrompt.includes(REASON_TOKEN), true);
  assert.equal(synthesizerPrompt.includes(FOLD_CARD_TOKEN), true);
  assert.equal(fs.existsSync(path.join(gameDir, '.review-hand-1-replay.json')), true);
});

test('P3: synthesizer replay budget strips reason then actions; evaluator prompt is unchanged', async () => {
  const mod = await import('../tools/game-loop.js');
  assert.equal(mod.REVIEW_REPLAY_BUDGET_BYTES, 200_000);
  assert.equal(typeof mod.trimReviewReplays, 'function');
  const huge = (handNo) => ({
    handNo,
    holes: { user: ['Ah', 'Kh'], p1: ['7c', '2d'] },
    positions: { user: 'BTN', p1: 'SB' },
    board: ['2s', '3d', '4c', '5h', '6s'],
    showdown: { reveals: [{ playerId: 'p1', cards: ['7c', '2d'] }], mucks: [] },
    folded: [],
    actions: Array.from({ length: 80 }, (_, index) => ({
      playerId: 'p1',
      action: 'raise',
      amount: 100 + index,
      reason: 'r'.repeat(160),
    })),
  });
  const records = Array.from({ length: 20 }, (_, index) => huge(index + 1));
  const rawBytes = Buffer.byteLength(JSON.stringify(records));
  assert.ok(rawBytes > 200_000);
  const { records: trimmed, stage } = mod.trimReviewReplays(records);
  assert.ok(stage === 'reason' || stage === 'actions', `stage=${stage}`);
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed)) <= 200_000);
  if (stage === 'reason') {
    assert.equal(trimmed.some((row) => (row.actions ?? []).some((action) => action.reason)), false);
    assert.ok(trimmed[0].actions.length > 0);
  }
  if (stage === 'actions') {
    assert.equal(trimmed.every((row) => !row.actions || row.actions.length === 0), true);
    assert.ok(trimmed[0].holes);
    assert.ok(trimmed[0].positions);
  }
});

test('#194 unopened flop bet applies once without correction', {timeout:20000 * WIN32_SCALE}, async t => {
  const adapter=makeAdapter({onDecide:async ({message})=>({raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'bet',amount:Number(/minRaiseTo=(\d+)/.exec(message)[1])})})});
  const {gameDir,loop}=await setupAiFirst(t,{adapter,stack:5000});
  await cliJson(gameDir,['step','--new-hand']);
  await cliJson(gameDir,['apply','p1','call']); await cliJson(gameDir,['apply','user','check']);
  if ((await cliJson(gameDir,['step'])).next.toAct==='user') await cliJson(gameDir,['apply','user','check']);
  assert.equal(readJson(path.join(gameDir,'state.json')).hand.currentBet,0);
  await runUntilUserBoundary(loop,gameDir);
  const actions=readJson(path.join(gameDir,'state.json')).hand.actions.filter(x=>x.street==='flop'&&x.playerId==='p1');
  assert.equal(actions.length,1); assert.equal(actions[0].action,'raise');
  assert.equal(adapter.decideCalls.length,1);
  assert.equal(readLoopLog(gameDir).filter(x=>x.event==='player-decision-normalized').length,1);
  assert.equal(loop.pendingDecision,null);
});

test('#194 rejection diagnostics never persist raw reply or damaged call number', {timeout:20000 * WIN32_SCALE}, async t => {
  let gameDir;
  const adapter=makeAdapter({onDecide:async()=>{
    const p=path.join(gameDir,'loop-state.json'); const s=readJson(p);
    if(s.pendingDecision.diagnostics) s.pendingDecision.diagnostics.callNo='PRIVATE_SENTINEL';
    writeJsonAtomic(p,s); return {raw:'As Ad PRIVATE_SENTINEL'};
  }});
  const setup=await setupAiFirst(t,{adapter}); gameDir=setup.gameDir;
  await assert.rejects(setup.loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(setup.loop.pendingDecision.diagnostics.detail,'no_json');
  for(const filename of ['loop.log','loop-state.json']) assert.doesNotMatch(fs.readFileSync(path.join(gameDir,filename),'utf8'),/As Ad|PRIVATE_SENTINEL/);
  // #312: warmup도 player-call을 남긴다(callNo 없음) — callNo 계약은 결정 호출의 것이다.
  assert.ok(readLoopLog(gameDir).filter(x=>x.event==='player-call'&&x.purpose==='decision').every(x=>Number.isInteger(x.callNo)));
});

test('#194 quarantined bundles stay removed across resume and retry authorization', {timeout:60000 * WIN32_SCALE}, async t => {
  for (const status of ['running','retry_authorized','recovery_required','unsafe']) await t.test(status,async st=>{
    const {gameDir,loop}=await setupAiFirst(st,{adapter:makeAdapter({onDecide:async()=>({raw:'invalid'})})});
    await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
    const p=loop.pendingDecision;
    await loop.requestStop();
    const filename=path.join(gameDir,'loop-state.json');
    writeJsonAtomic(filename,{...readJson(filename),pendingDecision:{...p,status,closeConfirmed:true,diagnostics:{...p.diagnostics,extra:'PRIVATE_SENTINEL'}}});
    const before=readJson(path.join(gameDir,'state.json'));
    const restored=createGameLoop({gameDir,resolver:resolverFor(makeAdapter()),opts:{port:0,waitMs:0}});
    st.after(()=>restored.requestStop()); await restored.resume();
    assert.equal(restored.pendingDecision.diagnosticsQuarantined,true);
    assert.equal(Object.hasOwn(restored.pendingDecision,'diagnostics'),false);
    assert.deepEqual(readJson(path.join(gameDir,'state.json')),before);
    if(status!=='unsafe') {
      await restored.retryDecision(p.decisionId);
      assert.equal(Object.hasOwn(restored.pendingDecision,'diagnostics'),false);
      await runUntilUserBoundary(restored,gameDir);
      assert.equal(restored.pendingDecision,null);
    }
  });
});

test('#194 pending apply boundary preserves diagnostics and crash reconciliation', {timeout:30000 * WIN32_SCALE}, async t => {
  let gameDir,captured;
  const setup=await setupAiFirst(t,{adapter:makeAdapter(),ai:2,loopOpts:{onEngineInvoke:args=>{
    if(args[0]==='step'&&args.includes('--expect-version')&&args[1]==='p1') captured=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
  }}}); gameDir=setup.gameDir;
  await runUntilUserBoundary(setup.loop,gameDir);
  assert.ok(captured); assert.equal(captured.schemaVersion,2);
  assert.equal(captured.diagnostics.callNo,1); assert.equal(captured.closeConfirmed,true);
  assert.deepEqual(captured.proposedAction,{action:'fold'});
  await setup.loop.requestStop();
  const filename=path.join(gameDir,'loop-state.json');
  writeJsonAtomic(filename,{...readJson(filename),pendingDecision:captured});
  const restored=createGameLoop({gameDir,resolver:resolverFor(makeAdapter()),opts:{port:0,waitMs:0}});
  t.after(()=>restored.requestStop()); await restored.resume();
  assert.equal(restored.pendingDecision,null);
  assert.ok(readLoopLog(gameDir).some(x=>x.event==='player-decision-reconciled'));
});

test('#194 correction consumes one remaining-budget call and preserves soft wait', {timeout:20000 * WIN32_SCALE}, async t=>{
  let clock=0,gameDir,inFlight=0,maxInFlight=0;
  const adapter=makeAdapter({onDecide:async({message},attempt)=>{
    maxInFlight=Math.max(maxInFlight,++inFlight);
    try {
      if(attempt===1) {await new Promise(r=>setTimeout(r,25)); clock+=15; return {raw:'invalid'};}
      const p=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
      assert.equal(p.diagnostics.callNo,2); assert.equal(p.diagnostics.corrections,1); assert.equal(p.softWait,true);
      assert.equal(Object.hasOwn(p,'closeConfirmed'),false); assert.equal(Object.hasOwn(p,'proposedAction'),false);
      return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
    } finally {inFlight--;}
  }});
  const setup=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:40},monotonicNow:()=>clock,minRepairFloorMs:100}}); gameDir=setup.gameDir;
  await runUntilUserBoundary(setup.loop,gameDir);
  assert.deepEqual(adapter.decideCalls.map(x=>x.timeoutMs),[40,25]);
  assert.ok(adapter.decideCalls[1].message.startsWith(adapter.decideCalls[0].message+'\n\n[교정]'));
  assert.equal(maxInFlight,1);
  const metric=readJson(path.join(gameDir,'loop-state.json')).metrics[0]; assert.equal(metric.corrected,true); assert.equal(metric.outcome,'retried_accepted');
});

test('#194 correction budget admission rolls counters back after logging', {timeout:30000 * WIN32_SCALE}, async t=>{
  for(const afterCommit of [false,true]) await t.test(String(afterCommit),async st=>{
    let clock=0;
    const adapter=makeAdapter({onDecide:async()=>{clock+=afterCommit?30:38;return {raw:'invalid'};}});
    const {gameDir,loop}=await setupAiFirst(st,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:40},monotonicNow:()=>clock,minRepairFloorMs:100,log:r=>{if(r.event==='player-correction') clock+=8;}}});
    await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
    assert.equal(adapter.decideCalls.length,1); assert.equal(loop.pendingDecision.diagnostics.callNo,1); assert.equal(loop.pendingDecision.diagnostics.corrections,0);
    assert.ok(readLoopLog(gameDir).some(x=>x.event==='player-correction-skipped'&&x.reason===(afterCommit?'budget_after_commit':'budget')));
  });
});

test('#194 repeated invalid responses inherit exactly one correction block in a new generation', {timeout:15000 * WIN32_SCALE},async t=>{
  const adapter=makeAdapter({onDecide:async()=>({raw:'invalid'})});
  const {gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{monotonicNow:()=>0}});
  await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(adapter.decideCalls.length,2);
  const p=loop.pendingDecision; assert.equal(p.diagnostics.lastRejection.callNo,2);
  await loop.retryDecision(p.decisionId); await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(loop.pendingDecision.generation,p.generation+1);
  assert.equal(adapter.decideCalls.length,4);
  assert.deepEqual(adapter.decideCalls.map(x=>(x.message.match(/\[교정\]/g)||[]).length),[0,1,1,1]);
  assert.deepEqual(readLoopLog(gameDir).filter(x=>x.event==='player-call'&&x.purpose==='decision').map(x=>x.callNo),[1,2,1,2]);
});

test('#194 engine rejection corrects once and drops the rejected proposed action', {timeout:20000 * WIN32_SCALE},async t=>{
  let armed=false,gameDir,plainSteps=0;
  const adapter=makeAdapter({onDecide:async({message},attempt)=>{
    if(attempt===1) armed=true;
    else { const p=readJson(path.join(gameDir,'loop-state.json')).pendingDecision; assert.equal(p.diagnostics.lastRejection.detail,'engine_rejected'); assert.equal(p.proposedAction,undefined); assert.equal(p.closeConfirmed,undefined); }
    return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
  }});
  const setup=await setupAiFirst(t,{adapter,loopOpts:{monotonicNow:()=>0,onEngineInvoke:args=>{
    if(args[0]==='step'&&!args.includes('--expect-version')) plainSteps++;
    if(armed&&args[0]==='step'&&args[1]==='p1'&&args.includes('--expect-version')) {armed=false;throw Object.assign(new Error('ILLEGAL_ACTION'),{code:'ILLEGAL_ACTION'});}
  }}});gameDir=setup.gameDir;
  await runUntilUserBoundary(setup.loop,gameDir);
  assert.ok(plainSteps>0); assert.equal(adapter.decideCalls.length,2);
  assert.equal(readJson(path.join(gameDir,'state.json')).lastHand.actions.length,1);
});

test('#194 pause and stop during a rejected call prevent automatic correction', {timeout:30000 * WIN32_SCALE},async t=>{
  for(const stop of [false,true]) await t.test(stop?'stop':'pause',async st=>{
    let release,entered=false;
    const gate=new Promise(r=>{release=r;});
    const adapter=makeAdapter({onDecide:async()=>{entered=true;await gate;return {raw:'invalid'};}});
    const {gameDir,loop}=await setupAiFirst(st,{adapter,loopOpts:{controlProtocolVersion:1,playerBudget:{softMs:500,hardMs:5000}}});
    const running=startRun(loop); await waitFor(()=>entered,'no decision',5000*WIN32_SCALE);
    const request=stop?loop.requestStop():loop.pause(); release(); await request;
    assert.equal(adapter.decideCalls.length,1);
    assert.ok(readLoopLog(gameDir).some(x=>x.event==='player-correction-skipped'&&x.reason===(stop?'stop':'pause')));
    assert.equal(loop.pendingDecision.diagnostics.corrections,0);
    if(stop) await running;
    else {await loop.endGame('correction-pause-end'); await running;}
  });
});

test('#194 correction timeout retains context across restart and restored-session repair', {timeout:30000 * WIN32_SCALE},async t=>{
  const adapter=makeAdapter({onDecide:async(_,n)=>{if(n===1)return {raw:'invalid'};throw Object.assign(new Error('TIMEOUT'),{code:'TIMEOUT'});}});
  const {gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:500,hardMs:5000}}});
  await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(loop.pendingDecision.code,'TIMEOUT'); assert.equal(loop.pendingDecision.diagnostics.lastRejection.detail,'no_json');
  const id=loop.pendingDecision.decisionId; await loop.requestStop();
  const repaired=makeAdapter({onDecide:async({message},n)=>{
    assert.match(message,/\[교정\]/);
    if(n===1) throw Object.assign(new Error('SESSION_EXPIRED'),{code:'SESSION_EXPIRED'});
    return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
  }});
  const restored=createGameLoop({gameDir,resolver:resolverFor(repaired),opts:{port:0,waitMs:0}});
  t.after(()=>restored.requestStop()); await restored.resume(); await restored.retryDecision(id); await runUntilUserBoundary(restored,gameDir);
  assert.equal(repaired.decideCalls.length,2);
  const metric=readJson(path.join(gameDir,'loop-state.json')).metrics[0]; assert.equal(metric.corrected,true); assert.equal(metric.sessionRepaired,true);
});

test('#194 generation changed during correction cannot apply a stale reply', {timeout:15000 * WIN32_SCALE},async t=>{
  let gameDir;
  const adapter=makeAdapter({onDecide:async({message},n)=>{
    if(n===1) return {raw:'invalid'};
    const filename=path.join(gameDir,'loop-state.json'),state=readJson(filename); state.pendingDecision.generation++; writeJsonAtomic(filename,state);
    return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
  }});
  const setup=await setupAiFirst(t,{adapter,loopOpts:{monotonicNow:()=>0}});gameDir=setup.gameDir;
  await assert.rejects(setup.loop.run(),{code:'STALE_PLAYER_DECISION'});
  assert.deepEqual(readJson(path.join(gameDir,'state.json')).hand.actions,[]);
});

test('#194 BB option bet needs correction while legacy unopened bet retries without it', {timeout:30000 * WIN32_SCALE},async t=>{
  for(const legacy of [false,true]) await t.test(legacy?'legacy':'BB option',async st=>{
    const onDecide=async({message},n)=>({raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:n===1?'bet':'raise',amount:Number(/minRaiseTo=(\d+)/.exec(message)[1])})});
    let adapter=makeAdapter({onDecide});
    const {gameDir,loop}=await setupAiFirst(st,{adapter,stack:5000,loopOpts:{monotonicNow:()=>0}});
    let activeLoop=loop;
    if(!legacy) putUserOnTheButton(gameDir);
    await cliJson(gameDir,['step','--new-hand']);
    if(legacy) {await cliJson(gameDir,['apply','p1','call']);await cliJson(gameDir,['apply','user','check']);
      if((await cliJson(gameDir,['step'])).next.toAct==='user') await cliJson(gameDir,['apply','user','check']);}
    else await cliJson(gameDir,['apply','user','call']);
    const next=(await cliJson(gameDir,['step'])).next;
    assert.equal(next.toAct,'p1');
    if(legacy) {
      const filename=path.join(gameDir,'loop-state.json'),state=readJson(filename);
      const version=(await cliJson(gameDir,['step'])).stateVersion;
      writeJsonAtomic(filename,{...state,pendingDecision:{schemaVersion:1,gameEpoch:state.gameEpoch,decisionId:next.decisionId,stateVersion:version,playerId:'p1',generation:1,status:'recovery_required',closeConfirmed:true,code:'INVALID_DECISION'}});
      await loop.requestStop();
      adapter=makeAdapter({onDecide});
      activeLoop=createGameLoop({gameDir,resolver:resolverFor(adapter),opts:{port:0,waitMs:0}});
      st.after(()=>activeLoop.requestStop());
      await activeLoop.resume();
      assert.equal(activeLoop.pendingDecision.schemaVersion,1);
      assert.equal(activeLoop.pendingDecision.diagnosticsQuarantined,undefined);
      await activeLoop.retryDecision(next.decisionId);
    }
    await runUntilUserBoundary(activeLoop,gameDir);
    const metric=readJson(path.join(gameDir,'loop-state.json')).metrics[0];
    assert.equal(adapter.decideCalls.length,legacy?1:2);
    assert.equal(metric.outcome,'retried_accepted'); assert.equal(metric.corrected,legacy?undefined:true);
    if(!legacy) assert.ok(readLoopLog(gameDir).some(x=>x.event==='player-decision-rejected'&&x.detail==='bet_ambiguous'));
  });
});

test('#194 repair bookkeeping cannot dispatch after the shared deadline', {timeout:20000 * WIN32_SCALE},async t=>{
  const {gameDir,loop}=await setupAiFirst(t,{adapter:makeAdapter(),loopOpts:{playerBudget:{softMs:10,hardMs:40}}});
  await loop.requestStop();
  let clock=0,armed=false;
  const adapter=makeAdapter({onWarmup:()=>{armed=true;clock=15;},onDecide:async(_,n)=>{
    if(n===1) throw Object.assign(new Error('SESSION_EXPIRED'),{code:'SESSION_EXPIRED'});
    return {raw:'invalid'};
  }});
  const restored=createGameLoop({gameDir,resolver:resolverFor(adapter),opts:{port:0,waitMs:0,monotonicNow:()=>{
    if(armed&&readJson(path.join(gameDir,'loop-state.json')).pendingDecision?.diagnostics?.callNo===2) clock=40;
    return clock;
  }}});
  t.after(()=>restored.requestStop());await restored.resume();
  await assert.rejects(restored.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(adapter.decideCalls.length,1);
  assert.equal(restored.pendingDecision.diagnostics.callNo,1);
  assert.equal(restored.pendingDecision.code,'TIMEOUT');
});

test('#194 correction first admission rechecks budget after candidate selection', {timeout:15000 * WIN32_SCALE},async t=>{
  let rejected=false,checks=0,skipChecks=0;
  const adapter=makeAdapter({onDecide:async()=>({raw:'invalid'})});
  const {gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:40},minRepairFloorMs:100,
    log:r=>{if(r.event==='player-decision-rejected') rejected=true;if(r.event==='player-correction-skipped') skipChecks=checks;},
    monotonicNow:()=>rejected?(++checks===1?30:40):0}});
  await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.equal(skipChecks,3,'candidate check, repeat admission, then skipped-event timestamp');
  assert.equal(adapter.decideCalls.length,1); assert.equal(loop.pendingDecision.diagnostics.callNo,1);
  assert.equal(readLoopLog(gameDir).some(x=>x.event==='player-correction'),false);
  assert.ok(readLoopLog(gameDir).some(x=>x.event==='player-correction-skipped'&&x.reason==='budget'));
});

test('#194 restored repair then correction makes at most three serial decisions', {timeout:20000 * WIN32_SCALE},async t=>{
  for(const accepts of [true,false]) await t.test(String(accepts),async st=>{
  const {gameDir,loop}=await setupAiFirst(st,{adapter:makeAdapter(),loopOpts:{playerBudget:{softMs:10,hardMs:100}}});await loop.requestStop();
  let clock=0;
  const adapter=makeAdapter({onDecide:async({message},n)=>{
    clock+=10;
    if(n===1) throw Object.assign(new Error('SESSION_EXPIRED'),{code:'SESSION_EXPIRED'});
    if(n===2||!accepts) return {raw:'invalid'};
    return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
  }});
  const restored=createGameLoop({gameDir,resolver:resolverFor(adapter),opts:{port:0,waitMs:0,monotonicNow:()=>clock}});
  st.after(()=>restored.requestStop());await restored.resume();
  if(accepts) await runUntilUserBoundary(restored,gameDir);
  else await assert.rejects(restored.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.deepEqual(adapter.decideCalls.map(x=>x.timeoutMs),[100,90,80]);
  assert.deepEqual(readLoopLog(gameDir).filter(x=>x.event==='player-call'&&x.purpose==='decision').map(x=>x.callNo),[1,2,3]);
  assert.equal(adapter.calls.length,1);
  if(accepts) assert.equal(readJson(path.join(gameDir,'loop-state.json')).metrics[0].corrected,true);
  else {
    const {validateDiagnostics,retryWillCorrect}=await import('../tools/player-decision.js');
    assert.equal(restored.pendingDecision.diagnostics.callNo,3);
    assert.equal(restored.pendingDecision.diagnostics.lastRejection.callNo,3);
    assert.equal(validateDiagnostics(restored.pendingDecision.diagnostics,restored.pendingDecision).ok,true);
    assert.equal(retryWillCorrect(restored.pendingDecision),true);
  }
  });
});

test('#194 crash during correction remains unsafe with its diagnostic bundle', {timeout:20000 * WIN32_SCALE},async t=>{
  let gameDir,captured;
  const adapter=makeAdapter({onDecide:async(_,n)=>{
    if(n===2) captured=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
    return {raw:'invalid'};
  }});
  const setup=await setupAiFirst(t,{adapter,loopOpts:{monotonicNow:()=>0}});gameDir=setup.gameDir;
  await assert.rejects(setup.loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});await setup.loop.requestStop();
  assert.equal(captured.diagnostics.callNo,2);assert.equal(captured.closeConfirmed,undefined);
  const filename=path.join(gameDir,'loop-state.json');writeJsonAtomic(filename,{...readJson(filename),pendingDecision:captured});
  const restored=createGameLoop({gameDir,resolver:resolverFor(makeAdapter()),opts:{port:0,waitMs:0}});
  t.after(()=>restored.requestStop());await restored.resume();
  assert.equal(restored.pendingDecision.status,'unsafe');assert.equal(restored.pendingDecision.diagnostics.callNo,2);
  await assert.rejects(restored.retryDecision(captured.decisionId),{code:'PLAYER_RECOVERY_REQUIRED'});
  assert.deepEqual(readJson(path.join(gameDir,'state.json')).hand.actions,[]);
});

test('#194 zero floor never permits a nonpositive correction timeout', {timeout:20000 * WIN32_SCALE},async t=>{
  for(const atCommit of [false,true]) await t.test(String(atCommit),async st=>{
    let clock=0;
    const adapter=makeAdapter({onDecide:async()=>{clock=atCommit?30:40;return {raw:'invalid'};}});
    const {gameDir,loop}=await setupAiFirst(st,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:40},minRepairFloorMs:0,monotonicNow:()=>clock,
      log:r=>{if(r.event==='player-correction') clock=40;}}});
    await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
    assert.equal(adapter.decideCalls.length,1);assert.equal(loop.pendingDecision.diagnostics.callNo,1);
    assert.equal(loop.pendingDecision.diagnostics.corrections,0);
    assert.ok(readLoopLog(gameDir).some(x=>x.event==='player-correction-skipped'&&x.reason===(atCommit?'budget_after_commit':'budget')));
  });
});

test('#194 stale identity at soft deadline does not escape the async decision', {timeout:20000 * WIN32_SCALE},async t=>{
  let gameDir;
  const adapter=makeAdapter({onDecide:async({message})=>{
    const filename=path.join(gameDir,'loop-state.json'),s=readJson(filename);s.pendingDecision.stateVersion++;writeJsonAtomic(filename,s);
    await new Promise(r=>setTimeout(r,35));
    return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
  }});
  const setup=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:5,hardMs:500}}});gameDir=setup.gameDir;
  await assert.rejects(setup.loop.run(),{code:'STALE_PLAYER_DECISION'});
  assert.deepEqual(readJson(path.join(gameDir,'state.json')).hand.actions,[]);
  assert.equal(readLoopLog(gameDir).some(x=>x.event==='player-soft-wait'),false);
});

// #325: a decision call the provider failed for capacity (adapter timing: a failed turn of the closed
// `capacity` class) is retried once per decision generation, on the same session with the same message,
// after a short wait that an interrupt, stop, pause or a short budget skips.
const capacityRejection = (timing = {}) => Object.assign(new Error('CLI_FAILED: codex 결정 호출이 실패했습니다.'), {
  code: 'CLI_FAILED',
  timing: { turnEnd: 'failed', turnError: 'capacity', errorEvents: { capacity: 1 }, exitCode: 1, exitSignal: null, ...timing },
});
const CAPACITY_BUDGET = { softMs: 5_000, hardMs: 60_000 };
const capacityEvents = (gameDir) => readLoopLog(gameDir).filter((entry) => entry.event.startsWith('player-capacity-retry'));

test('#325 a capacity rejection is retried once on the same session after the wait and the decision is applied', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const seen = [];
  let gameDir;
  const adapter = makeAdapter({
    onDecide: async ({ sessionId, message }, callNo) => {
      const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
      seen.push({ at: Date.now(), sessionId, message, callNo: pending.diagnostics.callNo });
      if (callNo === 1) throw capacityRejection();
      return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
    },
  });
  const setup = await setupAiFirst(t, { adapter, loopOpts: { playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 300 } });
  gameDir = setup.gameDir;
  await runUntilUserBoundary(setup.loop, gameDir);
  assert.equal(adapter.decideCalls.length, 2);
  assert.equal(seen[1].sessionId, seen[0].sessionId, 'the same session');
  assert.equal(seen[1].message, seen[0].message, 'the same message');
  assert.deepEqual(seen.map((row) => row.callNo), [1, 2], 'the retry call number is stored before the call starts');
  assert.ok(seen[1].at - seen[0].at >= 300, 'the retry waits first');
  assert.ok(adapter.decideCalls[1].timeoutMs < adapter.decideCalls[0].timeoutMs, 'the retry uses the remaining budget');
  const events = capacityEvents(gameDir);
  assert.deepEqual(events.map((entry) => [entry.event, entry.callNo, entry.delayMs]), [['player-capacity-retry', 2, 300]]);
  const calls = readLoopLog(gameDir).filter((entry) => entry.event === 'player-call' && entry.purpose === 'decision');
  assert.deepEqual(calls.map((entry) => [entry.callNo, entry.code]), [[1, 'CLI_FAILED'], [2, 'RESPONSE_RECEIVED']]);
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'player-recovery-required'), false);
  const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics.find((entry) => entry.playerId === 'p1');
  assert.equal(metric.outcome, 'retried_accepted');
  assert.notEqual(metric.sessionRepaired, true);
});

test('#325 a second capacity rejection ends the decision in recovery after exactly two calls', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({ onDecide: async () => { throw capacityRejection(); } });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, loopOpts: { playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0 } });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(adapter.decideCalls.length, 2, 'one retry per decision generation, not a loop');
  const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  assert.deepEqual([pending.status, pending.code, pending.category, pending.diagnostics.callNo], ['recovery_required', 'CLI_FAILED', 'transport', 2]);
  assert.equal(capacityEvents(gameDir).length, 1);
});

test('#325 the retry is used once per decision generation, not again for the correction call', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  // Call 1 is rejected for capacity, its retry answers without JSON (a correctable rejection), and the
  // correction call is rejected for capacity again: the generation already used its capacity retry.
  const adapter = makeAdapter({ onDecide: async (input, callNo) => {
    if (callNo === 2) return { raw: 'invalid' };
    throw capacityRejection();
  } });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, loopOpts: { playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0 } });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(adapter.decideCalls.length, 3);
  assert.equal(readLoopLog(gameDir).filter((entry) => entry.event === 'player-correction').length, 1);
  assert.equal(capacityEvents(gameDir).length, 1);
  const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
  assert.deepEqual([pending.code, pending.diagnostics.callNo, pending.diagnostics.corrections], ['CLI_FAILED', 3, 1]);
});

test('#325 failures outside the capacity class are not retried', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  for (const [label, makeError] of [
    ['a CLI failure without timing', () => Object.assign(new Error('CLI_FAILED'), { code: 'CLI_FAILED' })],
    ['a completed turn with no answer (exit 0)', () => capacityRejection({ turnEnd: 'completed', turnError: null, errorEvents: {}, exitCode: 0 })],
    ['a failed turn of another class', () => capacityRejection({ turnError: 'rate_limit' })],
    ['a timeout', () => Object.assign(capacityRejection(), { code: 'TIMEOUT' })],
    ['an unconfirmed close (fatal)', () => Object.assign(capacityRejection(), { code: 'CHILD_CLOSE_UNCONFIRMED' })],
  ]) await t.test(label, async (st) => {
    const adapter = makeAdapter({ onDecide: async () => { throw makeError(); } });
    const { gameDir, loop } = await setupAiFirst(st, { adapter, loopOpts: { playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0 } });
    const fatal = label.includes('fatal');
    await assert.rejects(loop.run(), { code: fatal ? 'CHILD_CLOSE_UNCONFIRMED' : 'PLAYER_RECOVERY_REQUIRED' });
    assert.equal(adapter.decideCalls.length, 1);
    assert.deepEqual(capacityEvents(gameDir), []);
    const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
    assert.equal(pending.status, fatal ? 'unsafe' : 'recovery_required');
    assert.equal(pending.diagnostics.callNo, 1);
  });
});

test('#325 an interrupt, a stop or a pause during the wait skips the retry and ends the wait', { timeout: 60_000 * WIN32_SCALE }, async (t) => {
  for (const how of ['interrupt', 'stop', 'pause']) await t.test(how, async (st) => {
    let failedAt = null;
    const adapter = makeAdapter({ onDecide: async () => { failedAt = Date.now(); throw capacityRejection(); } });
    const { gameDir, loop } = await setupAiFirst(st, { adapter, loopOpts: {
      playerBudget: { softMs: 100, hardMs: 300_000 }, capacityRetryDelayMs: 120_000,
      ...(how === 'pause' ? { controlProtocolVersion: 1 } : {}),
    } });
    const running = startRun(loop);
    const settled = running.then(() => null, (error) => error);
    await waitFor(() => failedAt !== null && readJson(path.join(gameDir, 'loop-state.json')).pendingDecision?.softWait === true,
      'the decision did not reach the capacity wait', 10_000 * WIN32_SCALE);
    const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
    let afterStop = null;
    if (how === 'interrupt') {
      assert.deepEqual(await loop.interruptDecision({ gameEpoch: pending.gameEpoch, decisionId: pending.decisionId, generation: pending.generation }),
        { interrupted: true });
    } else if (how === 'stop') {
      await loop.requestStop();
      afterStop = fs.readFileSync(path.join(gameDir, 'loop-state.json'));
    } else await loop.pause();
    const error = how === 'pause' ? null : await settled;
    assert.ok(Date.now() - failedAt < 60_000, 'the wait (120 s) ended early');
    assert.equal(adapter.decideCalls.length, 1);
    const events = capacityEvents(gameDir);
    assert.equal(events.some((entry) => entry.event === 'player-capacity-retry'), false);
    // A stop closes the loop log before the wait may notice it; the skip line is best effort there.
    if (how !== 'stop') assert.deepEqual(events.map((entry) => [entry.event, entry.reason]), [['player-capacity-retry-skipped', how === 'interrupt' ? 'interrupted' : how]]);
    const after = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
    assert.equal(after.status, 'recovery_required');
    // A stop is an owned stop: its final patch records the running decision as interrupted, and the
    // decision path writes nothing after it.
    assert.equal(after.code, how === 'pause' ? 'CLI_FAILED' : 'INTERRUPTED');
    assert.equal(after.diagnostics.callNo, 1, 'a call that never started is not counted');
    if (how === 'interrupt') assert.equal(error?.code, 'PLAYER_RECOVERY_REQUIRED');
    if (how === 'stop') {
      assert.equal(error, null, 'an owned stop ends the run without an error');
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.deepEqual(fs.readFileSync(path.join(gameDir, 'loop-state.json')), afterStop, 'nothing is written after the stop completed');
    }
    if (how === 'pause') {
      assert.equal(loop.playState, 'paused');
      await loop.endGame('capacity-pause-end');
      await settled;
    }
  });
});

test('#325 a stop that completes while an interrupted wait is still asleep wins: nothing is written after it', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  let waitEntered = false;
  let releaseWait;
  const gate = new Promise((resolve) => { releaseWait = resolve; });
  const adapter = makeAdapter({ onDecide: async () => { throw capacityRejection(); } });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, loopOpts: {
    playerBudget: { softMs: 100, hardMs: 60_000 },
    capacityRetryWait: async () => { waitEntered = true; await gate; },
  } });
  const running = startRun(loop);
  const settled = running.then(() => null, (error) => error);
  const statePath = path.join(gameDir, 'loop-state.json');
  await waitFor(() => waitEntered && readJson(statePath).pendingDecision?.softWait === true, 'the decision did not reach the capacity wait', 10_000 * WIN32_SCALE);
  const pending = readJson(statePath).pendingDecision;
  // The interrupt aborts the decision at once, then the stop runs to completion before the wait wakes.
  const interrupting = loop.interruptDecision({ gameEpoch: pending.gameEpoch, decisionId: pending.decisionId, generation: pending.generation });
  await loop.requestStop();
  const afterStop = fs.readFileSync(statePath);
  releaseWait();
  assert.deepEqual(await interrupting, { interrupted: true }, 'the stop owner records the interrupted decision');
  assert.equal(await settled, null);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.deepEqual(fs.readFileSync(statePath), afterStop, 'the decision path wrote after the stop completed');
  assert.equal(adapter.decideCalls.length, 1);
  assert.deepEqual([readJson(statePath).pendingDecision.status, readJson(statePath).pendingDecision.code], ['recovery_required', 'INTERRUPTED']);
});

test('#325 a budget that falls under the repair floor while the call number is stored skips the retry and restores the number', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let gameDir;
  // The clock jumps once the retry's call number (2) is on disk: 1.5 s left of a 60 s budget, under the 2 s floor.
  const clock = () => {
    try { return readJson(path.join(gameDir, 'loop-state.json')).pendingDecision?.diagnostics?.callNo === 2 ? 58_500 : 0; }
    catch { return 0; }
  };
  const adapter = makeAdapter({ onDecide: async () => { throw capacityRejection(); } });
  const setup = await setupAiFirst(t, { adapter, loopOpts: { playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0, monotonicNow: () => clock() } });
  gameDir = setup.gameDir;
  await assert.rejects(setup.loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(adapter.decideCalls.length, 1);
  assert.deepEqual(capacityEvents(gameDir).map((entry) => [entry.event, entry.reason]), [['player-capacity-retry-skipped', 'budget_after_commit']]);
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).pendingDecision.diagnostics.callNo, 1);
});

// A restored session whose first call is rejected as expired (CLI_FAILED without capacity timing).
async function setupRestoredCapacity(t, onDecide) {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  putAiFirst(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken);
  const oldCreatedAt = '2026-08-29T01:00:00.000Z';
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'expired-p1', createdAt: oldCreatedAt },
    p2: { runtime: 'fake', sessionId: 'persisted-p2', createdAt: oldCreatedAt },
  }));
  const adapter = makeAdapter({ onDecide });
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0 } });
  t.after(() => loop.requestStop());
  await loop.resume();
  return { gameDir, loop, adapter };
}
const expired = () => Object.assign(new Error('remote session expired'), { code: 'CLI_FAILED' });
const fold = (message) => ({ raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) });

test('#325 a capacity rejection of the call after a restored-session repair is retried on the repaired session', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const { gameDir, loop, adapter } = await setupRestoredCapacity(t, async ({ sessionId, message }, n) => {
    if (sessionId === 'expired-p1') throw expired();
    if (n === 2) throw capacityRejection();
    return fold(message);
  });
  await runUntilUserBoundary(loop, gameDir);
  assert.deepEqual(adapter.calls.map((call) => call.playerId), ['p1'], 'one repair warmup');
  assert.deepEqual(adapter.decideCalls.slice(0, 3).map((call) => call.sessionId), ['expired-p1', 'session-p1', 'session-p1']);
  assert.deepEqual(capacityEvents(gameDir).map((entry) => [entry.event, entry.callNo]), [['player-capacity-retry', 3]]);
  const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics.find((entry) => entry.playerId === 'p1');
  assert.deepEqual([metric.outcome, metric.sessionRepaired], ['retried_accepted', true]);
});

test('#325 when the capacity retry of a restored session fails otherwise, the session is still not recreated', { timeout: 30_000 * WIN32_SCALE }, async (t) => {
  for (const [label, second] of [
    ['a CLI failure without timing', () => Object.assign(new Error('CLI_FAILED'), { code: 'CLI_FAILED' })],
    ['a completed turn with no answer', () => capacityRejection({ turnEnd: 'completed', turnError: null, errorEvents: {}, exitCode: 0 })],
  ]) await t.test(label, async (st) => {
    const gameDir = tmpGame();
    const init = await initGame(gameDir);
    putAiFirst(gameDir);
    writeLoopStateFixture(gameDir, init.sessionToken);
    fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
      p1: { runtime: 'fake', sessionId: 'persisted-p1', createdAt: '2026-08-29T01:00:00.000Z' },
      p2: { runtime: 'fake', sessionId: 'persisted-p2', createdAt: '2026-08-29T01:00:00.000Z' },
    }));
    const adapter = makeAdapter({ onDecide: async (input, n) => { throw n === 1 ? capacityRejection() : second(); } });
    const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter),
      opts: { port: 0, waitMs: 0, playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0 } });
    st.after(() => loop.requestStop());
    await loop.resume();
    await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    assert.deepEqual(adapter.calls, [], 'no warmup recreated the session');
    assert.equal(adapter.decideCalls.length, 2);
    const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
    assert.deepEqual([pending.status, pending.code, pending.sessionRepaired], ['recovery_required', 'CLI_FAILED', false]);
  });
});

test('#325 a generation may make four calls: repair, correction and capacity retries once each, and the record stays valid', { timeout: 40_000 * WIN32_SCALE }, async (t) => {
  for (const lastAnswers of [true, false]) await t.test(lastAnswers ? 'the fourth call answers' : 'the fourth call is rejected', async (st) => {
    // Call 1 expired → repair → call 2 without JSON → correction call 3 rejected for capacity → call 4.
    const { gameDir, loop, adapter } = await setupRestoredCapacity(st, async ({ sessionId, message }, n) => {
      if (sessionId === 'expired-p1') throw expired();
      if (n === 2) return { raw: 'invalid' };
      if (n === 3) throw capacityRejection();
      return n === 4 && !lastAnswers ? { raw: 'invalid' } : fold(message);
    });
    if (lastAnswers) {
      await runUntilUserBoundary(loop, gameDir);
      const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics.find((entry) => entry.playerId === 'p1');
      assert.deepEqual([metric.outcome, metric.sessionRepaired, metric.corrected], ['retried_accepted', true, true]);
    } else {
      await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
      const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
      assert.deepEqual([pending.code, pending.diagnostics.callNo, pending.diagnostics.corrections, pending.diagnostics.lastRejection.callNo],
        ['INVALID_DECISION', 4, 1, 4]);
      await loop.requestStop();
      const resumed = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: { port: 0, waitMs: 0 } });
      st.after(() => resumed.requestStop().catch(() => {}));
      await resumed.resume();
      assert.equal(resumed.pendingDecision.diagnosticsQuarantined, undefined, 'a four-call record is not quarantined');
      assert.equal(resumed.pendingDecision.diagnostics.callNo, 4);
    }
    assert.deepEqual(adapter.decideCalls.slice(0, 4).map((call) => call.sessionId), ['expired-p1', 'session-p1', 'session-p1', 'session-p1']);
    assert.equal(adapter.calls.length, 1, 'one repair warmup');
    const p1Calls = readLoopLog(gameDir).filter((entry) => entry.event === 'player-call' && entry.purpose === 'decision' && entry.callNo !== undefined)
      .slice(0, 4).map((entry) => entry.callNo);
    assert.deepEqual(p1Calls, [1, 2, 3, 4]);
  });
});

test('#325 a remaining budget under the repair floor skips the retry', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  let clockMs = 0;
  const adapter = makeAdapter({ onDecide: async () => { clockMs = 60_000 - 1_000; throw capacityRejection(); } });
  const { gameDir, loop } = await setupAiFirst(t, { adapter, loopOpts: {
    playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0, monotonicNow: () => clockMs,
  } });
  await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
  assert.equal(adapter.decideCalls.length, 1);
  assert.deepEqual(capacityEvents(gameDir).map((entry) => [entry.event, entry.reason]), [['player-capacity-retry-skipped', 'budget']]);
});

for (const both of [false, true]) test(`#325 a restored session's capacity rejection is retried without recreating the session${both ? ', also when the retry is rejected' : ''}`, { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const init = await initGame(gameDir);
  putAiFirst(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken);
  const oldCreatedAt = '2026-08-29T01:00:00.000Z';
  fs.writeFileSync(path.join(gameDir, '.player-sessions.json'), JSON.stringify({
    p1: { runtime: 'fake', sessionId: 'persisted-p1', createdAt: oldCreatedAt },
    p2: { runtime: 'fake', sessionId: 'persisted-p2', createdAt: oldCreatedAt },
  }));
  let failed = false;
  const adapter = makeAdapter({
    onDecide: async ({ message }) => {
      if (both || !failed) { failed = true; throw capacityRejection(); }
      return { raw: JSON.stringify({ decisionId: decisionIdOfMessage(message), action: 'fold' }) };
    },
  });
  const loop = createGameLoop({ gameDir, resolver: resolverFor(adapter),
    opts: { port: 0, waitMs: 0, playerBudget: CAPACITY_BUDGET, capacityRetryDelayMs: 0 } });
  t.after(() => loop.requestStop());
  await loop.resume();
  if (both) {
    // The session is not at fault, so a second capacity rejection ends the decision without a repair warmup.
    await assert.rejects(loop.run(), { code: 'PLAYER_RECOVERY_REQUIRED' });
    assert.deepEqual(adapter.calls, [], 'no warmup recreated a session');
    assert.deepEqual(adapter.decideCalls.map((call) => call.sessionId), ['persisted-p1', 'persisted-p1']);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(gameDir, '.player-sessions.json'), 'utf8')).p1.sessionId, 'persisted-p1');
    const pending = readJson(path.join(gameDir, 'loop-state.json')).pendingDecision;
    assert.deepEqual([pending.status, pending.code, pending.sessionRepaired], ['recovery_required', 'CLI_FAILED', false]);
    return;
  }
  await runUntilUserBoundary(loop, gameDir);
  assert.deepEqual(adapter.calls, [], 'no warmup recreated a session');
  assert.deepEqual(adapter.decideCalls.slice(0, 2).map((call) => call.sessionId), ['persisted-p1', 'persisted-p1']);
  assert.equal(readLoopLog(gameDir).some((entry) => entry.event === 'player-session-repair-failed'), false);
  const metric = readJson(path.join(gameDir, 'loop-state.json')).metrics.find((entry) => entry.playerId === 'p1');
  assert.equal(metric.outcome, 'retried_accepted');
  assert.notEqual(metric.sessionRepaired, true);
});

test('interruptDecision is identity-bound and waits for confirmed attempt outcome', {timeout:20000*WIN32_SCALE},async t=>{
  let closed=false,loop,gameDir,beforeSoft;
  const adapter=makeAdapter({onDecide:({signal})=>new Promise((resolve,reject)=>{
    const pending=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
    beforeSoft=loop.interruptDecision({gameEpoch:pending.gameEpoch,decisionId:pending.decisionId,generation:pending.generation});
    const timer=setTimeout(()=>reject(Object.assign(new Error('timeout'),{code:'TIMEOUT'})),1500);
    signal?.addEventListener('abort',()=>{clearTimeout(timer);setTimeout(()=>{closed=true;reject(Object.assign(new Error('interrupted'),{code:'INTERRUPTED'}));},50);},{once:true});
  })});
  ({gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:200,hardMs:2000}}}));
  assert.equal(typeof loop.interruptDecision,'function');
  const running=loop.run();const recovered=assert.rejects(running,{code:'PLAYER_RECOVERY_REQUIRED'});
  await waitFor(()=>readJson(path.join(gameDir,'loop-state.json')).pendingDecision?.softWait===true,'no soft wait');
  const pending=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
  const identity={gameEpoch:pending.gameEpoch,decisionId:pending.decisionId,generation:pending.generation};
  assert.deepEqual(await loop.interruptDecision({...identity,generation:identity.generation+1}),{interrupted:false});
  assert.deepEqual(await loop.interruptDecision({...identity,decisionId:'stale'}),{interrupted:false});
  assert.deepEqual(await loop.interruptDecision({...identity,gameEpoch:'stale'}),{interrupted:false});
  let settled=false;const answer=loop.interruptDecision(identity).then(value=>{settled=true;return value;});
  await Promise.resolve();assert.equal(settled,false);assert.equal(closed,false);
  assert.deepEqual(await answer,{interrupted:true});await recovered;assert.equal(closed,true);
  assert.deepEqual(await beforeSoft,{interrupted:false});
  const after=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
  assert.equal(after.code,'INTERRUPTED');assert.equal(after.category,'interrupted');assert.equal(after.softWait,false);assert.equal(after.closeConfirmed,true);assert.equal(after.status,'recovery_required');
  assert.deepEqual(readJson(path.join(gameDir,'state.json')).hand.actions,[]);
  assert.deepEqual(await loop.interruptDecision(identity),{interrupted:false});
});
// #297: codex의 npm 런처는 실제 바이너리를 상속 stdio의 자식으로 돌린다. 직계 pid만 SIGKILL하면 그 손자가 stdio를
// 쥔 채 남아 close가 오지 않고, 사용자의 "AI 취소"가 CHILD_CLOSE_UNCONFIRMED(unsafe)로 끝났다. 실제 어댑터에 그 모양의
// 가짜 CLI(`wrapper: true`)를 물려 중단이 확인된 INTERRUPTED로 끝나는지 본다.
// #311: Windows에는 그룹 신호가 없지만, Node 런처(libuv)는 자식을 kill-on-close Job에 넣는다 — 런처가 끝나면 손자도
// 함께 끝나 close가 온다. 같은 테스트가 Windows에서도 그 계약을 지킨다.
test('#297 interruptDecision through the real codex adapter ends the launcher grandchild and records a confirmed INTERRUPTED', {timeout:30000*WIN32_SCALE},async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'holdem-297-wrapper-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const scriptPath=path.join(dir,'script.json'),logPath=path.join(dir,'calls.jsonl');
  const ready=`${JSON.stringify({type:'thread.started',thread_id:'th-297'})}\n${JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ready'}})}\n`;
  fs.writeFileSync(scriptPath,JSON.stringify({wrapper:true,matchers:[{argvIncludes:'resume',delayMs:30_000,reply:''}],default:{reply:ready}}));
  const adapter=createPlayerRuntime('codex',{env:{FAKE_CLI_SCRIPT:scriptPath,FAKE_CLI_LOG:logPath},terminateKillWaitMs:1000,
    exec:(spec)=>spawnCli({...spec,command:process.execPath,args:[path.join(ROOT,'test/helpers/fake-cli.js'),...spec.args]})});
  const rows=()=>(fs.existsSync(logPath)?fs.readFileSync(logPath,'utf8'):'').split('\n').filter(Boolean).map(JSON.parse);
  const running=isRunning;
  const leafOf=()=>rows().find(row=>Array.isArray(row.argv)&&row.argv.includes('resume'));
  t.after(()=>{const leaf=leafOf();if(leaf&&running(leaf.pid)){try{process.kill(leaf.pid,'SIGKILL');}catch{}}});
  const {gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:200,hardMs:20_000}}});
  const run=loop.run();const recovered=assert.rejects(run,{code:'PLAYER_RECOVERY_REQUIRED'});
  await waitFor(()=>leafOf()&&readJson(path.join(gameDir,'loop-state.json')).pendingDecision?.softWait===true,'decide child was not ready');
  const leaf=leafOf();
  assert.ok(rows().some(row=>row.wrapperPid&&row.childPid===leaf.pid),'the decision runs in the launcher grandchild');
  const pending=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
  assert.deepEqual(await loop.interruptDecision({gameEpoch:pending.gameEpoch,decisionId:pending.decisionId,generation:pending.generation}),{interrupted:true});
  await recovered;
  const after=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
  assert.equal(after.code,'INTERRUPTED');assert.equal(after.closeConfirmed,true);assert.equal(after.status,'recovery_required');
  await waitFor(()=>!running(leaf.pid),'the grandchild is still running after the interrupt');
  assert.deepEqual(readJson(path.join(gameDir,'state.json')).hand.actions,[],'an interrupt never picks an action');
});
test('a valid response wins an interrupt racing before proposedAction commit', {timeout:20000*WIN32_SCALE},async t=>{
  let loop,gameDir,answer;
  const adapter=makeAdapter({onDecide:async({message})=>{
    await new Promise(resolve=>setTimeout(resolve,50));
    const pending=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
    answer=loop.interruptDecision({gameEpoch:pending.gameEpoch,decisionId:pending.decisionId,generation:pending.generation});
    return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
  }});
  ({gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:2000}}}));
  await runUntilUserBoundary(loop,gameDir);
  assert.deepEqual(await answer,{interrupted:false});
  assert.equal(readJson(path.join(gameDir,'loop-state.json')).pendingDecision,undefined);
  assert.equal(readJson(path.join(gameDir,'state.json')).lastHand.actions.length,1);
});

test('interruptDecision covers repair warmup, fresh warmup and correction children', {timeout:60000*WIN32_SCALE},async t=>{
  for(const stage of ['repair','fresh','correction'])await t.test(stage,async st=>{
    let entered=false,closed=false,armed=false,oldIdentity;
    const waitForAbort=({signal})=>new Promise((resolve,reject)=>{
      entered=true;
      const timer=setTimeout(()=>reject(Object.assign(Error('missing interrupt signal'),{code:'TIMEOUT'})),5000*WIN32_SCALE);
      const abort=()=>{clearTimeout(timer);closed=true;reject(Object.assign(Error('interrupted'),{code:'INTERRUPTED'}));};
      if(signal?.aborted)abort();else signal?.addEventListener('abort',abort,{once:true});
    });
    const adapter=makeAdapter({
      onWarmup:input=>armed&&stage!=='correction'?waitForAbort(input):undefined,
      onDecide:async(input,count)=>{
        if(stage==='repair')throw Object.assign(Error('restore failed'),{code:'CLI_FAILED'});
        if(stage==='correction'&&count===2)return waitForAbort(input);
        return {raw:'invalid'};
      },
    });
    let {gameDir,loop}=await setupAiFirst(st,{adapter,loopOpts:{playerBudget:{softMs:20,hardMs:8000*WIN32_SCALE}}});
    if(stage==='repair') {
      await loop.requestStop();
      loop=createGameLoop({gameDir,resolver:resolverFor(adapter),opts:{port:0,waitMs:0,playerBudget:{softMs:20,hardMs:8000*WIN32_SCALE}}});
      st.after(()=>loop.requestStop().catch(()=>{}));await loop.resume();
    } else if(stage==='fresh') {
      await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
      const prior=loop.pendingDecision;oldIdentity={gameEpoch:prior.gameEpoch,decisionId:prior.decisionId,generation:prior.generation};
      await loop.retryDecision(prior.decisionId,{freshAuthorization:{source:'app',requestId:'interrupt-fresh'}});
    }
    armed=true;
    const running=loop.run(),recovered=assert.rejects(running,{code:'PLAYER_RECOVERY_REQUIRED'});
    await waitFor(()=>entered&&loop.pendingDecision?.softWait===true,'interrupt child not ready',6000*WIN32_SCALE);
    const {gameEpoch,decisionId,generation}=loop.pendingDecision;
    if(oldIdentity){assert.ok(generation>oldIdentity.generation);assert.deepEqual(await loop.interruptDecision(oldIdentity),{interrupted:false});assert.equal(closed,false);}
    assert.deepEqual(await loop.interruptDecision({gameEpoch,decisionId,generation}),{interrupted:true});
    await recovered;assert.equal(closed,true);assert.equal(loop.pendingDecision.code,'INTERRUPTED');
    assert.equal(loop.pendingDecision.closeConfirmed,true);
    assert.equal(readJson(path.join(gameDir,'state.json')).hand.actions.length,0);
  });
});

test('interrupt before correction dispatch does not count an unstarted correction child', {timeout:20000*WIN32_SCALE},async t=>{
 let loop,gameDir,answer,calls=0;
 const adapter=makeAdapter({onDecide:async()=>{calls++;await new Promise(resolve=>setTimeout(resolve,100));return {raw:'invalid'};}});
 ({gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:5000},log:entry=>{
  if(entry.event==='player-correction'){
   const p=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
   answer=loop.interruptDecision({gameEpoch:p.gameEpoch,decisionId:p.decisionId,generation:p.generation});
  }
 }}}));
 await assert.rejects(loop.run(),{code:'PLAYER_RECOVERY_REQUIRED'});
 assert.deepEqual(await answer,{interrupted:true});assert.equal(calls,1);
 const pending=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
 assert.equal(pending.code,'INTERRUPTED');assert.equal(pending.diagnostics.callNo,1);assert.equal(pending.diagnostics.corrections,0);
});

test('interrupt after proposedAction commit cannot replace the accepted action', {timeout:20000*WIN32_SCALE},async t=>{
 let loop,gameDir,answer;
 ({gameDir,loop}=await setupAiFirst(t,{adapter:makeAdapter(),loopOpts:{onEngineInvoke:args=>{
  if(args[0]==='step'&&args[1]==='p1'){
   const p=readJson(path.join(gameDir,'loop-state.json')).pendingDecision;
   if(p?.proposedAction)answer=loop.interruptDecision({gameEpoch:p.gameEpoch,decisionId:p.decisionId,generation:p.generation});
  }
 }}}));
 await runUntilUserBoundary(loop,gameDir);assert.ok(answer);assert.deepEqual(await answer,{interrupted:false});
 assert.equal(readJson(path.join(gameDir,'state.json')).lastHand.actions.length,1);
});

test('soft-wait logging failure is contained while the same decision completes', {timeout:15000*WIN32_SCALE},async t=>{
 let reported=false;
 const adapter=makeAdapter({onDecide:async({message})=>{
  await new Promise(resolve=>setTimeout(resolve,100));
  return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
 }});
 const {gameDir,loop}=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:5000},log:entry=>{
  if(entry.event==='player-soft-wait')throw Object.assign(Error('logger unavailable'),{code:'LOGGER_FAILED'});
  if(entry.event==='player-soft-wait-error'){reported=true;assert.equal(entry.code,'LOGGER_FAILED');assert.ok(entry.decisionId);assert.ok(entry.generation);}
 }}});
 await runUntilUserBoundary(loop,gameDir);
 assert.equal(reported,true);
 assert.equal(readJson(path.join(gameDir,'loop-state.json')).metrics.length,1);
});

test('completed player decisions bound persisted metric history and retain dropped count', {timeout:15000*WIN32_SCALE},async t=>{
 const {gameDir,loop}=await setupAiFirst(t,{adapter:makeAdapter()});
 const file=path.join(gameDir,'loop-state.json'),state=readJson(file);
 assert.equal(state.metricsDropped,0);
 state.metrics=Array.from({length:5000},(_,id)=>({id}));state.metricsDropped=12;
 fs.writeFileSync(file,JSON.stringify(state));
 await runUntilUserBoundary(loop,gameDir);
 const result=readJson(file);assert.equal(result.metrics.length,5000);assert.equal(result.metrics[0].id,1);
 assert.equal(result.metricsDropped,13);assert.ok(result.metrics.at(-1).decisionId);
});

test('soft-wait readLoopState failure is contained and the awaited decision still completes', {timeout:15000*WIN32_SCALE},async t=>{
 let gameDir,reported=false;
 const adapter=makeAdapter({onDecide:async({message})=>{
  const file=path.join(gameDir,'loop-state.json'), saved=fs.readFileSync(file);
  fs.writeFileSync(file,'{invalid-json');
  try {await new Promise(resolve=>setTimeout(resolve,100));}
  finally {fs.writeFileSync(file,saved);}
  return {raw:JSON.stringify({decisionId:decisionIdOfMessage(message),action:'fold'})};
 }});
 const setup=await setupAiFirst(t,{adapter,loopOpts:{playerBudget:{softMs:10,hardMs:5000},log:entry=>{
  if(entry.event==='player-soft-wait-error'){reported=true;assert.equal(entry.code,'BAD_LOOP_STATE');}
 }}});
 gameDir=setup.gameDir;
 await runUntilUserBoundary(setup.loop,gameDir);
 assert.equal(reported,true);
 assert.equal(readJson(path.join(gameDir,'loop-state.json')).metrics.length,1);
});

test('runtime-models·player-call 로그는 어댑터가 실제로 쓴 모델과 출처를 남긴다', { timeout: 20_000 * WIN32_SCALE }, async (t) => {
  const adapter = makeAdapter({ kind: 'codex' });
  adapter.models = {
    player: 'gpt-7-luna', upper: 'gpt-7-sol', source: { player: 'catalog', upper: 'fallback' },
    replaced: { player: null, upper: 'gpt-7.1-sol' }, catalog: 'ok',
  };
  const { gameDir, loop } = await setupAiFirst(t, { adapter });
  await runUntilUserBoundary(loop, gameDir);
  const log = readLoopLog(gameDir);
  const resolved = log.find((entry) => entry.event === 'runtime-models');
  assert.deepEqual(resolved.player, { runtime: 'codex', model: 'gpt-7-luna', source: 'catalog', replaced: null, catalog: 'ok' });
  assert.deepEqual(resolved.upper, { runtime: 'codex', model: 'gpt-7-sol', source: 'fallback', replaced: 'gpt-7.1-sol', catalog: 'ok' });
  const calls = log.filter((entry) => entry.event === 'player-call');
  assert.ok(calls.length > 0);
  assert.ok(calls.every((entry) => entry.model === 'gpt-7-luna'));
});
