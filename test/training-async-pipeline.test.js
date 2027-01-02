// 이 파일의 통합 테스트는 실제 사이드카·서버·엔진 자식 프로세스를 띄운다. GitHub 러너에서
// 같은 테스트의 실측 소요가 6.2s / 12.0s / 39.75s로 흔들렸고(마지막은 40s 예산에 250ms 남기고
// 통과), 그 다음 두 번은 40.5s·64.2s로 예산을 넘겨 실패했다. 바깥 timeout은 멈춘 테스트를
// 끊는 안전망일 뿐 성능 계약이 아니다 — 계약은 각 waitFor 예산과 "다음 핸드 < 1s" 단언이며
// 그 둘은 그대로다. 관측된 5배 변동을 덮도록 안전망만 넓힌다.
import { test as nodeTest } from 'node:test';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { loadPreflopDataset } from '../tools/preflop-dataset.js';
import { validateExplanation } from '../training/explain.js';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createGameLoop } from '../tools/game-loop.js';
import { gameEpochOf } from '../publish-contract.js';
import { evaluationIdOf } from '../training/contracts.js';
import { createTrainingControl, hasCutoffMarker } from '../tools/training-control.js';
import { LEGACY_REFERENCE_SOURCE } from '../shared/reference.js';
import { startServer } from '../server/server.js';
import * as pipeline from '../tools/training-pipeline.js';
import {
  seedFinishedGame,
  seedGameOverSnapshot,
  writeLoopStateFixture,
  makeCoachAdapter,
  TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
} from './helpers/game-loop-fixtures.mjs';

const WIN32_SKIP = process.platform === 'win32'
  ? 'sidecar+server+engine children overrun GHA windows-latest finalize/next-hand budgets'
  : undefined;

function test(name, opts, fn) {
  if (typeof opts === 'function') {
    return nodeTest(name, WIN32_SKIP ? { skip: WIN32_SKIP } : {}, opts);
  }
  return nodeTest(name, WIN32_SKIP ? { ...opts, skip: WIN32_SKIP } : opts, fn);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REFERENCE = loadPreflopDataset();
const REFERENCE_ACTIONS = REFERENCE.data.spots['6max-100bb-btn-rfi-unopened'].AJo;
const OPEN_FREQUENCY = REFERENCE_ACTIONS.find((row) => row.action === 'raise').frequency;
const VALID_EXPLAIN = `휴리스틱 기준표에서 BTN AJo는 ${OPEN_FREQUENCY} 빈도로 2.5bb 오픈이 주력입니다.`;

function tmpGame() {
  return createOwnedTempDir('holdem-tasync');
}

function putUserOnTheButton(gameDir) {
  const statePath = path.join(gameDir, 'state.json');
  const state = readJson(statePath);
  const userIdx = state.seats.findIndex((seat) => seat.playerId === 'user');
  state.button = (userIdx + state.seats.length - 1) % state.seats.length;
  fs.writeFileSync(statePath, JSON.stringify(state));
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

async function waitFor(predicate, message, timeoutMs = 8_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (lastError) throw new Error(`${message}: ${lastError.message}`);
  assert.fail(message);
}

async function waitForUserSnapshot(gameDir, timeoutMs = 8_000) {
  return waitFor(async () => {
    const lock = readJson(path.join(gameDir, 'lock.json'));
    const response = await fetch(
      `http://127.0.0.1:${lock.port}/api/snapshot?token=${lock.sessionToken}`,
    );
    if (!response.ok) return null;
    const snapshot = await response.json();
    return snapshot.view?.legal?.toAct === 'user' ? { lock, snapshot } : null;
  }, 'user snapshot did not become available', timeoutMs);
}

async function snapshotOf(gameDir) {
  let lock;
  try {
    lock = readJson(path.join(gameDir, 'lock.json'));
  } catch {
    return null;
  }
  try {
    const response = await fetch(
      `http://127.0.0.1:${lock.port}/api/snapshot?token=${lock.sessionToken}`,
    );
    if (!response.ok) return null;
    return response.json();
  } catch {
    return null;
  }
}

async function postUserAction(lock, action) {
  const response = await fetch(
    `http://127.0.0.1:${lock.port}/api/action?token=${lock.sessionToken}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(action),
    },
  );
  return response.json();
}

function startRun(loop) {
  const promise = loop.run();
  promise.catch(() => {});
  return promise;
}

function cannedEvaluation(decisionId, gameEpoch) {
  return {
    schemaVersion: 1,
    evaluationId: evaluationIdOf({
      gameEpoch,
      decisionId,
      providerId: 'local-preflop-baseline',
      providerVersion: '1.0.0',
    }),
    decisionId,
    status: 'supported',
    street: 'preflop',
    spotKey: '6max-100bb-btn-rfi-unopened',
    handClass: 'AJo',
    recommended: REFERENCE_ACTIONS.map((row) => ({ ...row, evBb: null })),
    chosen: { action: 'fold', frequency: REFERENCE_ACTIONS.find((row) => row.action === 'fold').frequency, evBb: null },
    bestEvBb: null,
    evLossBb: null,
    grade: 'mixed',
    forced: false,
    source: { id: REFERENCE.data.id, version: REFERENCE.data.version, contentSha256: REFERENCE.contentSha256 },
  };
}

function handRecord(sessionDir, handNo) {
  const state = readJson(path.join(sessionDir, 'state.json'));
  if (state.lastHand?.handNo === handNo) return state.lastHand;
  try {
    return JSON.parse(fs.readFileSync(
      path.join(sessionDir, 'hands', `hand-${String(handNo).padStart(4, '0')}.json`),
      'utf8',
    ));
  } catch {
    return null;
  }
}

function userDecisions(sessionDir, handNo) {
  return (handRecord(sessionDir, handNo)?.decisions ?? []).filter((snap) => snap.actorId === 'user');
}

function userDecision(sessionDir, handNo) {
  return userDecisions(sessionDir, handNo)[0] ?? null;
}

function handleOf(result, { delayMs = 0, gate = null, onTerminate, terminateResult = { confirmed: true } } = {}) {
  let timer = null;
  let cancelled = false;
  let resolvePromise;
  const promise = new Promise((resolve) => {
    resolvePromise = resolve;
    const finish = () => resolve(typeof result === 'function' ? result() : result);
    const run = async () => {
      if (gate) await gate;
      if (cancelled) {
        resolve({ ok: false, code: 'TERMINATED' });
        return;
      }
      if (delayMs > 0) timer = setTimeout(finish, delayMs);
      else finish();
    };
    run();
  });
  return {
    promise,
    async terminate() {
      cancelled = true;
      if (timer) clearTimeout(timer);
      resolvePromise?.({ ok: false, code: 'TERMINATED' });
      onTerminate?.();
      return typeof terminateResult === 'function' ? terminateResult() : terminateResult;
    },
  };
}

function makeEvaluate({ delayMs = 0, failTimes = 0, gate = null, calls } = {}) {
  const log = calls ?? [];
  return (sessionDir, handNo) => {
    log.push({ sessionDir, handNo, at: Date.now() });
    if (log.length <= failTimes) {
      return handleOf({ ok: false, code: 'EVALUATE_FAILED' }, { delayMs, gate });
    }
    return handleOf(() => {
      const state = readJson(path.join(sessionDir, 'state.json'));
      // As tools/evaluate-cli.js answers (#319): a hand it cannot read fails; a hand the user
      // never acted in (a walk) is ok with nothing to evaluate, so its pipeline settles.
      if (!handRecord(sessionDir, handNo)) return { ok: false, code: 'HAND_NOT_FOUND' };
      const snaps = userDecisions(sessionDir, handNo);
      return {
        ok: true,
        evaluations: snaps.map((snap) => cannedEvaluation(snap.decisionId, gameEpochOf(state.sessionToken))),
      };
    }, { delayMs: delayMs || 40, gate });
  };
}

function makeExplain({ delayMs = 0, gate = null, calls, text = VALID_EXPLAIN, terminateResult } = {}) {
  const log = calls ?? [];
  return (evaluation) => {
    log.push(evaluation?.evaluationId ?? null);
    return handleOf(text, { delayMs, gate, terminateResult });
  };
}

async function playUntil(loop, gameDir, { until, timeoutMs = 20_000, choose = null, observeRun = false } = {}) {
  const running = startRun(loop);
  const sent = new Set();
  const deadline = Date.now() + timeoutMs;
  let reached = false;
  // A run can end by throwing before any state says done or halt (a turn publish the relay refused
  // rejects `run()` itself); with `observeRun` that ending is what the driver returns on, so the
  // caller sees the run's own error and not this driver's deadline.
  let runSettled = false;
  if (observeRun) running.then(() => { runSettled = true; }, () => { runSettled = true; });
  while (Date.now() < deadline) {
    let loopState = null;
    try { loopState = readJson(path.join(gameDir, 'loop-state.json')); } catch { /* */ }
    if (loopState && until(loopState, gameDir)) { reached = true; break; }
    if (loopState?.halt) { reached = true; break; }
    if (runSettled) { reached = true; break; }
    try {
      const { lock, snapshot } = await waitForUserSnapshot(gameDir, 250);
      const legal = snapshot.view.legal;
      if (!sent.has(legal.decisionId)) {
        // Check/fold only: after issue #143, minRaiseTo is not always a legal
        // v2 size. Marking a rejected raise as sent leaves the user to act
        // forever, and the old driver then returned without throwing.
        const action = {
          decisionId: legal.decisionId,
          action: choose?.(legal) ?? (legal.canCheck ? 'check' : 'fold'),
        };
        const result = await postUserAction(lock, action);
        if (result?.status === 409 || result?.code === 'ACTION_REJECTED') continue;
        sent.add(legal.decisionId);
      }
    } catch { /* AI turn or terminal */ }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (!reached) {
    await loop.requestStop().catch(() => {});
    throw new Error('training action driver deadline');
  }
  return { running, sent };
}

function envelopeFromPublishArgs(args) {
  const index = args.indexOf('--from');
  if (index === -1) return null;
  const file = args[index + 1];
  if (!file || !fs.existsSync(file)) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

// #319: `makeEvaluate` stands in for tools/evaluate-cli.js, so it must answer what the CLI
// answers. A hand the user never acted in (the AI folded its small blind: a walk) is no
// failure there — the CLI answers ok with no evaluations, the pipeline comes back ok, and the
// hand leaves the deferred record. Answered as a failure, a walk that a stop had recorded
// (its evaluation still running) stayed on the record after the restart, and the "#303 one
// hand" wait for an empty record ran out.
test('#319 the test evaluator answers a hand without a user decision as tools/evaluate-cli.js does', async () => {
  const gameDir = tmpGame();
  const handNo = 1;
  // Only the fields both evaluators read: the session token and the hand's decision snapshots.
  fs.writeFileSync(path.join(gameDir, 'state.json'), JSON.stringify({
    sessionToken: 'tok-319-walk',
    lastHand: { handNo, decisions: [{ actorId: 'ai-1', decisionId: 'd-ai-1', street: 'preflop' }] },
  }));
  const stdout = execFileSync(process.execPath, [
    path.join(ROOT, 'tools', 'evaluate-cli.js'), 'evaluate', '--game-dir', gameDir, '--hand', String(handNo),
  ], { encoding: 'utf8' });
  const cli = JSON.parse(stdout.trim());
  assert.deepEqual([cli.ok, cli.evaluations], [true, []], stdout);
  const fixture = await makeEvaluate()(gameDir, handNo).promise;
  assert.deepEqual([fixture.ok, fixture.evaluations], [cli.ok, cli.evaluations], JSON.stringify(fixture));
});

test('turn loop does not wait on training; machine UI arrives before explanation', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  const explainGate = {};
  explainGate.promise = new Promise(resolve => { explainGate.release = resolve; });
  t.after(() => explainGate.release());
  const logs = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      log: (record) => logs.push(record),
      training: {
        evaluate: makeEvaluate(),
        explain: makeExplain({ gate: explainGate.promise, calls: explainCalls }),
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 2,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const hand1DoneAt = { t: null };
  const { running } = await playUntil(loop, gameDir, {
    until: (state) => {
      if (state.handNo >= 1 && hand1DoneAt.t == null) {
        try {
          const engine = readJson(path.join(gameDir, 'state.json'));
          if (engine.lastHand?.handNo === 1) hand1DoneAt.t = Date.now();
        } catch { /* */ }
      }
      return state.handNo >= 2 || state.phase === 'finalizing' || state.phase === 'done';
    },
  });
  assert.ok(hand1DoneAt.t, 'hand 1 did not complete');
  // The next hand has started while explanation completion is still gated.
  // This proves independence without conflating CI scheduling with training wait.

  await waitFor(() => (
    Object.values(createTrainingControl().loadAuthority(gameDir)?.items ?? {})[0] ?? null
  ), 'machine training item was not accepted', 8_000);
  const machine = await waitFor(async () => {
    const snap = await snapshotOf(gameDir);
    return snap?.training?.length ? snap : null;
  }, 'machine training card did not reach UI', 12_000);
  const first = machine.training[0];
  assert.equal(first.explanation, undefined);
  assert.equal((machine.trainingAnnotations ?? []).length, 0);

  explainGate.release();
  const withExplain = await waitFor(async () => {
    const snap = await snapshotOf(gameDir);
    const ann = (snap.trainingAnnotations ?? []).find((row) => row.field === 'explanation');
    return ann?.status === 'ready' ? snap : null;
  }, 'explanation annotation did not follow', 12_000);
  const filled = (withExplain.trainingAnnotations ?? []).find((row) => row.field === 'explanation');
  assert.equal(filled.status, 'ready');
  assert.equal(withExplain.training[0].payloadSha256, first.payloadSha256);
  await loop.requestStop();
  await running.catch(() => {});
});

test('last-hand kill → finalizing resume publishes machine before cutoff and annotation after', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const evalGate = {};
  evalGate.promise = new Promise((resolve) => { evalGate.release = resolve; });
  const publishes = [];
  const ordered = [];
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      finalizeBudgetMs: 6_000,
      finalizeCutoffLeadMs: 2_500,
      onPublishInvoke: (args) => {
        const envelope = envelopeFromPublishArgs(args);
        const kind = Array.isArray(envelope?.training) && envelope.training.length
          ? 'machine'
          : Array.isArray(envelope?.trainingAnnotations) && envelope.trainingAnnotations.length
            ? 'annotation'
            : 'other';
        publishes.push({ args, envelope, kind, at: Date.now() });
        if (kind === 'machine' || kind === 'annotation') ordered.push(kind);
      },
      training: {
        evaluate: makeEvaluate({ gate: evalGate.promise }),
        explain: makeExplain({ delayMs: 20_000 }),
      },
    },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 1,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(first, gameDir, {
    until: (state) => state.phase === 'finalizing',
  });
  await first.requestStop().catch(() => {});
  await running.catch(() => {});

  const logs = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      finalizeBudgetMs: 8_000,
      finalizeCutoffLeadMs: 3_000,
      log: (record) => {
        logs.push(record);
        if (record.event === 'training-cutoff-marker') ordered.push('cutoff');
      },
      onPublishInvoke: (args) => {
        const envelope = envelopeFromPublishArgs(args);
        const kind = Array.isArray(envelope?.training) && envelope.training.length
          ? 'machine'
          : Array.isArray(envelope?.trainingAnnotations) && envelope.trainingAnnotations.length
            ? 'annotation'
            : 'other';
        publishes.push({ args, envelope, kind, at: Date.now() });
        if (kind === 'machine' || kind === 'annotation') ordered.push(kind);
      },
      training: {
        evaluate: makeEvaluate(),
        explain: makeExplain({ delayMs: 20_000 }),
      },
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  const state = await resumed.resume();
  assert.equal(state.phase, 'finalizing');
  const finished = await resumed.run();
  assert.notEqual(finished.halt?.code, 'REVIEW_GATE_CLOSED');
  assert.equal(finished.phase, 'done');

  const registerAt = logs.findIndex((row) => row.event === 'training-reconcile-registered');
  const settleStart = logs.findIndex((row) => row.event === 'training-settle-start');
  const settleReturn = logs.findIndex((row) => row.event === 'training-settle-return');
  assert.notEqual(registerAt, -1, 'reconcile did not register training tasks');
  assert.equal(settleStart === -1 || registerAt <= settleStart, true, 'settle started before reconcile registered tasks');
  assert.equal(settleReturn === -1 || registerAt < settleReturn, true, 'settle returned before reconcile registered tasks');

  const machinePubs = publishes.filter((row) => row.kind === 'machine');
  const annPubs = publishes.filter((row) => row.kind === 'annotation');
  assert.equal(machinePubs.length, 1, `expected exactly one machine publish, got ${machinePubs.length}`);
  assert.ok(annPubs.length >= 1, 'expected annotation publish after cutoff');
  const cutoffAt = ordered.indexOf('cutoff');
  const machineAt = ordered.indexOf('machine');
  const annAt = ordered.indexOf('annotation');
  assert.notEqual(cutoffAt, -1, 'cutoff marker was not logged');
  assert.equal(machineAt !== -1 && machineAt < cutoffAt, true, `machine publish was not before cutoff: ${ordered.join(',')}`);
  assert.equal(annAt !== -1 && annAt > cutoffAt, true, `annotation publish was not after cutoff: ${ordered.join(',')}`);

  const codes = JSON.stringify(logs.map((row) => row.code).filter(Boolean));
  assert.equal(codes.includes('STALE'), false, codes);
  assert.equal(codes.includes('PLAYTIME_PUBLISH_STOPPED'), false, codes);
  const auth = createTrainingControl().loadAuthority(gameDir);
  const item = Object.values(auth.items)[0];
  assert.ok(item);
  assert.equal(item.status, 'published');
  assert.equal(item.annotations.explanation.status, 'unavailable');
});

test('mid-hand kill → playing resume has the same machine-then-annotation shape', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      training: {
        evaluate: makeEvaluate({ delayMs: 30_000 }),
        explain: makeExplain({ delayMs: 30_000 }),
      },
    },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 2,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(first, gameDir, {
    until: (state) => state.handNo >= 1 && readJson(path.join(gameDir, 'state.json')).lastHand?.handNo === 1,
  });
  await first.requestStop().catch(() => {});
  await running.catch(() => {});
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).phase, 'playing');

  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      training: {
        evaluate: makeEvaluate(),
        explain: makeExplain(),
      },
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  const state = await resumed.resume();
  assert.equal(state.phase, 'playing');
  startRun(resumed);
  const item = await waitFor(() => {
    const auth = createTrainingControl().loadAuthority(gameDir);
    return Object.values(auth?.items ?? {})[0] ?? null;
  }, 'resumed machine item missing', 12_000);
  assert.equal(item.summary.explanation, undefined);
  const explained = await waitFor(() => {
    const auth = createTrainingControl().loadAuthority(gameDir);
    const live = Object.values(auth?.items ?? {})[0];
    return live?.annotations?.explanation?.status === 'ready' ? live : null;
  }, 'resumed explanation missing', 12_000);
  assert.equal(explained.evaluationId, item.evaluationId);
  await resumed.requestStop().catch(() => {});
});

// #478: the loop swallows a machine publish that failed (it logs, and the rows stay queued), and the
// pipeline then went on to publish the hand's annotation. A publish the publisher refuses before it
// records an attempt (LOCK_TIMEOUT, after its wait for publish.lock.d) leaves the machine row queued,
// so the relay was sent an annotation for a row it did not hold: 409 ANNOTATION_ORPHAN. That refusal
// is deliberately not retirable, so the attempt it leaves recorded is met by every later publisher
// (the next turn, the coach drain, the review) and the row can no longer be published behind it.
// The annotation must wait for its row; a later flush then sends the machine row first, the
// annotation after.
//
// What follows stands in for tools/publish.js: it fails the machine publishes it is told to the way
// publish.js fails before it records an attempt, and writes down every publish together with the
// relay's own answer, so a test reads what the relay accepted rather than what was asked of it. A
// failure is bound to a hand (`failHand`: the first `failTimes` machine publishes whose envelope
// carries a row of that hand), not to a call number, so which flush it hits cannot depend on how the
// hands' pipelines interleave. `parkFirstAnnotation` holds the first annotation publish inside the
// publisher, on the wire, until the test says go. Two options let the relay take a machine row and
// tell the loop otherwise, the way a publisher that dies after the POST does: `loseReplyAfterCutoff`
// (the first machine publish after the cutoff is taken, its attempt removed, and the child exits
// without a word) and `acceptButReportPendingHand` (every first-hand machine publish is taken, and
// the loop is told ATTEMPT_PENDING). Both record the relay's own answer, `ok`, and what the loop saw. A refused
// machine publish can also leave the relay's saved state unreadable (`garbleSnapshotOnFailure`, once the
// finalization has cut training off). `failHandUntilSettlement` refuses one hand's row until the cutoff and then twice more
// (finalize step 5.4's publish and its retry), so the settlement's machine flush is the first that is taken. Annotation
// publishes are refused the same way, before any attempt is recorded: the first few, or every one until the cutoff.
function writeHoldPublisher(gameDir, {
  failHand = null, failTimes = 2, failAlways = false, failUntilCutoff = false, leaveAttemptAfterCutoff = false,
  parkFirstAnnotation = false, loseReplyAfterCutoff = false, acceptButReportPendingHand = null,
  garbleSnapshotOnFailure = false, failHandUntilSettlement = null, failAnnotationTimes = 0, failAnnotationUntilCutoff = false,
} = {}) {
  // Beside the game, not in it: the engine's init clears everything in the game directory it is given.
  const stateDir = createOwnedTempDir('holdem-478-pub');
  const files = {
    wrapper: path.join(stateDir, 'publisher.mjs'),
    sequence: path.join(stateDir, 'sequence.jsonl'),
    parked: path.join(stateDir, 'annotation-parked'),
    go: path.join(stateDir, 'annotation-go'),
    released: path.join(stateDir, 'released'),
  };
  const config = {
    ...files,
    gameDir,
    failHand,
    failTimes,
    failAlways,
    failUntilCutoff,
    leaveAttemptAfterCutoff,
    parkFirstAnnotation,
    loseReplyAfterCutoff,
    acceptButReportPendingHand,
    garbleSnapshotOnFailure,
    failHandUntilSettlement,
    failAnnotationTimes,
    failAnnotationUntilCutoff,
    counters: path.join(stateDir, 'counter'),
    realPublisher: pathToFileURL(path.join(ROOT, 'tools', 'publish.js')).href,
  };
  fs.writeFileSync(files.wrapper, `
import fs from 'node:fs';
import path from 'node:path';
const CONFIG = ${JSON.stringify(config)};
const args = process.argv.slice(2);
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const retry = args.includes('--retry');
// A retry resends the recorded body, whatever envelope it is handed: that body is what was published.
const recorded = retry ? readJson(path.join(CONFIG.gameDir, '.publish-attempt.json'))?.body ?? null : null;
const envelope = recorded ?? readJson(args[args.indexOf('--from') + 1]);
const rows = (value) => (Array.isArray(value) ? value : []);
const kind = rows(envelope?.training).length ? 'machine' : rows(envelope?.trainingAnnotations).length ? 'annotation' : 'other';
const ids = kind === 'machine' ? rows(envelope.training).map((row) => row.evaluationId)
  : kind === 'annotation' ? rows(envelope.trainingAnnotations).map((row) => row.evaluationId) : [];
const handNos = kind === 'machine' ? rows(envelope.training).map((row) => row.handNo) : [];
const record = (answer, extra = {}) => {
  if (kind !== 'other') fs.appendFileSync(CONFIG.sequence, JSON.stringify({ kind, ids, handNos, retry, answer, ...extra }) + '\\n');
};
const bump = (name) => {
  const file = CONFIG.counters + '.' + name;
  const n = (Number(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 0) || 0) + 1;
  fs.writeFileSync(file, String(n));
  return n;
};
// The finalization has cut off training once the loop has written its cutoff.
const cutoffReached = () => Boolean(readJson(path.join(CONFIG.gameDir, 'loop-state.json'))?.finalization?.cutoff);
// failAlways lasts until the test calls release(): from then on the publisher takes machine rows.
const released = () => fs.existsSync(CONFIG.released);
if (kind === 'annotation' && !retry
  && ((CONFIG.failAnnotationUntilCutoff && !cutoffReached()) || bump('annotation-failed') <= CONFIG.failAnnotationTimes)) {
  record('LOCK_TIMEOUT');
  fs.writeSync(1, JSON.stringify({ ok: false, code: 'LOCK_TIMEOUT', message: 'another publisher holds the lock' }) + '\\n');
  process.exit(1);
}
if (kind === 'machine' && !retry) {
  const fails = (CONFIG.failAlways && !released())
    || (CONFIG.failUntilCutoff && !cutoffReached())
    || (CONFIG.failHand !== null && handNos.includes(CONFIG.failHand) && bump('failed') <= CONFIG.failTimes)
    || (CONFIG.failHandUntilSettlement !== null && handNos.includes(CONFIG.failHandUntilSettlement)
      && (!cutoffReached() || bump('after-cutoff') <= 2));
  if (fails) {
    // The relay's saved state cannot be read just as this publish is refused (a write cut short, a file replaced).
    // Only once the finalization has cut training off: the publishes before it (the finalization's own
    // reconciliation) leave the file as the relay wrote it, so the steps before the one under test are not touched.
    if (CONFIG.garbleSnapshotOnFailure && cutoffReached()) fs.writeFileSync(path.join(CONFIG.gameDir, 'ui-snapshot.json'), '{"training": [');
    // What publish.js prints for LOCK_TIMEOUT: it refused before it recorded any attempt.
    record('LOCK_TIMEOUT');
    fs.writeSync(1, JSON.stringify({ ok: false, code: 'LOCK_TIMEOUT', message: 'another publisher holds the lock' }) + '\\n');
    process.exit(1);
  }
}
// The first two machine publishes after the cutoff — the ordinary one and the loop's own bound resend of
// the attempt it left (executePublish recovers a PUBLISH_FAILED once) — reach the real publisher, which
// records its attempt, and the relay does not answer: publish.js reports PUBLISH_FAILED and leaves the
// attempt recorded (the body may or may not have been seen). The third, the settlement's, goes through.
if (kind === 'machine' && CONFIG.leaveAttemptAfterCutoff && cutoffReached() && bump('left') <= 2) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => (String(url).includes('/api/publish')
    ? Promise.reject(new TypeError('fetch failed')) : realFetch(url, init));
}
if (kind === 'annotation' && CONFIG.parkFirstAnnotation && bump('annotation') === 1) {
  // Written whole, then named: the test reads the file as soon as it exists.
  fs.writeFileSync(CONFIG.parked + '.part', JSON.stringify(ids));
  fs.renameSync(CONFIG.parked + '.part', CONFIG.parked);
  while (!fs.existsSync(CONFIG.go)) await new Promise((resolve) => setTimeout(resolve, 20));
}
// What the loop is told instead of the relay's ok, for a machine publish whose publisher the test lets die
// after the POST: the relay has the row and the attempt is gone, and the loop hears no success.
const lie = (() => {
  if (kind !== 'machine' || retry) return null;
  if (CONFIG.loseReplyAfterCutoff && cutoffReached() && bump('lost') === 1) return { saw: 'SILENCE', print: null };
  if (CONFIG.acceptButReportPendingHand !== null && handNos.includes(CONFIG.acceptButReportPendingHand)) {
    return { saw: 'ATTEMPT_PENDING', print: { ok: false, code: 'ATTEMPT_PENDING', message: 'a recorded attempt is pending' } };
  }
  return null;
})();
const realWrite = fs.writeSync;
fs.writeSync = function patched(fd, data, ...rest) {
  if (fd === 1) {
    let reply = null;
    try { reply = JSON.parse(String(data).trim()); } catch { /* not JSON */ }
    const told = lie && reply?.ok ? lie : null;
    record(reply ? (reply.ok ? 'ok' : reply.code) : 'unparsed', {
      ...(reply && !reply.ok ? { httpStatus: reply.httpStatus, serverCode: reply.serverCode } : {}),
      ...(told ? { loopSaw: told.saw } : {}),
    });
    if (told) {
      process.on('exit', () => { process.exitCode = 1; });
      if (told.print === null) return String(data).length;
      return realWrite.call(this, fd, JSON.stringify(told.print) + '\\n', ...rest);
    }
  }
  return realWrite.call(this, fd, data, ...rest);
};
await import(CONFIG.realPublisher);
`);
  return {
    ...files,
    entries: () => (fs.existsSync(files.sequence)
      ? fs.readFileSync(files.sequence, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line))
      : []),
    // Ends failAlways: the machine publishes after this call are taken.
    release: () => fs.writeFileSync(files.released, '1'),
  };
}

// The engine call that deals hand `handNo` waits here until `release()`. The loop awaits what
// `onEngineInvoke` returns before it starts the engine child, so no later hand is played, and no
// later hand's pipeline runs, while the test arranges what an earlier hand's flush finds. A gate that
// is not opened by what the test names opens by itself after `fallbackMs` — and says so in
// `openedBy`, which every test that uses one asserts.
function handGate(handNo, { fallbackMs = 45_000 } = {}) {
  let dealt = 0;
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  const gate = { reached: false, openedBy: null };
  gate.onEngineInvoke = (args) => {
    if (args[0] !== 'step' || !args.includes('--new-hand')) return undefined;
    dealt += 1;
    if (dealt !== handNo) return undefined;
    gate.reached = true;
    const timer = setTimeout(() => gate.release('fallback'), fallbackMs);
    return opened.then(() => clearTimeout(timer));
  };
  gate.release = (by = 'test') => {
    gate.openedBy ??= by;
    open();
  };
  return gate;
}

const HOLD_EVENTS = new Set(['training-annotation-held', 'publish-refused']);

// The user acts first in every hand: a hand the AI folds away has no decision of the user's, so no
// training row, and the tests count on one row per hand. The write is atomic: the evaluator reads
// state.json while the next hand is being dealt.
function putUserFirstAtomically(gameDir) {
  const statePath = path.join(gameDir, 'state.json');
  const state = readJson(statePath);
  const userIdx = state.seats.findIndex((seat) => seat.playerId === 'user');
  state.button = (userIdx + state.seats.length - 1) % state.seats.length;
  const tmp = `${statePath}.${process.pid}.button`;
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, statePath);
}

function holdLoop(gameDir, { publisher, logs, gates = [], explain, onLog, storeDir = null }) {
  return createGameLoop({
    gameDir,
    // The lock is kept apart from the game, as in the app (the store holds the lock and the game lives under it): a loop
    // that read the training authority from where it keeps its lock would find none, judge nothing owed, and send blind.
    lockDir: createOwnedTempDir('holdem-478-lock'),
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      // The app's loop has a profile store (a third directory, beside the lock and the game); most of these tests run without
      // one, and a test that is about where the loop looks for its authority passes one.
      ...(storeDir ? { storeDir } : {}),
      // The loop ends a child (the publisher stand-in among them) that has not answered in sixty seconds. These tests'
      // own timeouts are shorter, so only they end a child that never answers; the loop's limit decides nothing here.
      childTimeoutMs: 600_000,
      // Real time decides nothing in these tests. The finalization's result wait ends when the training work
      // has settled; its cutoff by the clock (ten seconds into the finalization by default) would end it earlier
      // on a slow machine, and a pipeline still short of its annotation at that moment is sealed by the cutoff
      // instead of reaching the hold — a test that stands on a hold made before the cutoff would then fail on
      // the schedule, not on the loop. The budget is longer than any of these tests' own timeouts, so only the
      // events the tests wait for end the wait; the sole clock a test uses to decide anything is the one it injects (L9).
      finalizeBudgetMs: 300_000,
      finalizeCutoffLeadMs: 10_000,
      publishCliPath: publisher.wrapper,
      onEngineInvoke: (args) => {
        if (args[0] === 'step' && args.includes('--new-hand')) putUserFirstAtomically(gameDir);
        const waits = gates.map((gate) => gate.onEngineInvoke(args)).filter(Boolean);
        return waits.length ? Promise.all(waits) : undefined;
      },
      log: (record) => {
        logs.push(record);
        onLog?.(record);
      },
      training: {
        evaluate: makeEvaluate(),
        explain: explain ?? makeExplain(),
      },
    },
  });
}

async function startHoldGame(loop, gameDir, hands) {
  await loop.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands,
    opponentRuntime: 'policy',
  });
  putUserFirstAtomically(gameDir);
}

// A loop that has a store binds its new session to the current reference source (`reference-source.json`, as the app's sessions are),
// and a session so bound refuses the canned evaluations of this file, which are the legacy baseline's (REFERENCE_SOURCE_CONFLICT at
// the evaluation's acceptance): no row would ever be owed, and there would be nothing to hold an annotation for. A session recorded
// before the current baseline keeps the source it bound, the legacy one, so a test about the store binds its session as such a
// session is bound. The store is otherwise what the app's is: a directory beside the game and the lock, consumed into.
function bindToLegacyReference(gameDir) {
  const target = path.join(gameDir, 'reference-source.json');
  const staged = path.join(gameDir, `.reference-source-${process.pid}.tmp`);
  fs.writeFileSync(staged, JSON.stringify({ schemaVersion: 1, source: LEGACY_REFERENCE_SOURCE }), { mode: 0o600 });
  fs.renameSync(staged, target);
}

const RUN_ENDED = (state) => state.phase === 'done' || Boolean(state.halt);

// The relay refusal first, so a regression reads as what it is rather than as whatever it left behind.
function assertNoRefusal(logs, outcome) {
  const refusals = logs.filter((row) => row.event === 'publish-refused')
    .map((row) => `${row.httpStatus} ${row.serverCode}`);
  assert.deepEqual(refusals, [], `the relay refused a publish (the run ended ${outcome.error?.code ?? outcome.state?.phase})`);
  assert.equal(outcome.error, undefined, `the run failed: ${outcome.error?.code} ${outcome.error?.message}`);
  assert.equal(outcome.state.phase, 'done', JSON.stringify(outcome.state.halt));
}

// Nothing travels ahead of its row: every annotation the publisher was handed names only rows that an
// earlier machine publish had the relay accept.
function assertAnnotationsFollowTheirRows(entries) {
  const accepted = new Set();
  for (const row of entries) {
    if (row.kind === 'machine' && row.answer === 'ok') for (const id of row.ids) accepted.add(id);
    if (row.kind === 'annotation') {
      for (const id of row.ids) {
        assert.ok(accepted.has(id), `an annotation for ${id} was sent before its machine row was accepted: ${JSON.stringify(entries)}`);
      }
    }
  }
}

function assertEverythingPublished(gameDir) {
  const auth = createTrainingControl().loadAuthority(gameDir);
  assert.deepEqual([Object.keys(auth.publishQueue ?? {}).length, Object.keys(auth.annotationQueue ?? {}).length], [0, 0]);
  const items = Object.values(auth.items);
  assert.ok(items.length >= 1, 'the session produced training items');
  const relay = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(relay.training.length, items.length, 'the relay holds every machine row');
  const annotated = JSON.stringify(relay.trainingAnnotations ?? {});
  for (const item of items) {
    assert.equal(item.status, 'published');
    assert.ok(annotated.includes(item.evaluationId), 'the relay holds the annotation of each row');
  }
  return items;
}

// The order the tests of the final flush stand on: the finalization cuts training off, finalize step 5.4's machine
// flush fails, and the annotation flush that follows holds its annotation back — so what comes after is the final
// flush's own doing, not a mid-game flush's.
function assertFinalFlushOrder(logs) {
  const names = logs.map((row) => row.event);
  const cutoff = names.indexOf('finalize-cutoff');
  assert.ok(cutoff >= 0, 'the finalization cut training off');
  const failed = names.findIndex((name, at) => at > cutoff && name === 'training-publish-error');
  assert.ok(failed > cutoff, 'finalize step 5.4\'s machine flush failed after the cutoff');
  assert.ok(names.findIndex((name, at) => at > failed && name === 'training-annotation-held') > failed,
    'and the annotation flush after it held its annotation back');
}

const itemsByHand = (gameDir) => new Map(
  Object.values(createTrainingControl().loadAuthority(gameDir)?.items ?? {}).map((item) => [item.handNo, item]),
);

const cutoffWritten = (gameDir) => {
  try { return Boolean(readJson(path.join(gameDir, 'loop-state.json'))?.finalization?.cutoff); } catch { return false; }
};

// Fails, once, the loop's own mark of a machine row — the write of the authority that turns a row published and
// takes it off the publish queue — with the EACCES a file held open gives on Windows. "The first authority write
// after the relay's answer" would not do: a reconciliation or a retry can write the authority in that gap and take
// the failure meant for the mark. So the staged file about to be renamed into place is read, and so is the file it
// replaces, and only a write that publishes a row the file on disk still owes is failed. The loop runs in this
// process, which is why the failure can be injected here; a read-only training/ directory cannot do it, because
// every write of the authority sets the directory's mode again.
function failMachineMarkOnce(t, gameDir, { when = () => true } = {}) {
  const authorityFiles = new Set([
    path.join(gameDir, 'training', '.training-authority.json'),
    path.join(fs.realpathSync(gameDir), 'training', '.training-authority.json'),
  ]);
  const marksARow = (staged, target) => {
    try {
      const next = JSON.parse(fs.readFileSync(staged, 'utf8'));
      const now = JSON.parse(fs.readFileSync(target, 'utf8'));
      return Object.entries(next.items ?? {}).some(([id, item]) => item?.status === 'published'
        && now.items?.[id]?.status !== 'published' && Boolean(now.publishQueue?.[id]) && !next.publishQueue?.[id]);
    } catch { return false; }
  };
  const failure = { injected: 0 };
  const realRename = fs.renameSync;
  fs.renameSync = function renameSync(from, to, ...rest) {
    if (failure.injected === 0 && authorityFiles.has(String(to)) && when() && marksARow(String(from), String(to))) {
      failure.injected += 1;
      throw Object.assign(new Error(`EACCES: permission denied, rename '${from}' -> '${to}'`), { code: 'EACCES' });
    }
    return realRename.call(this, from, to, ...rest);
  };
  t.after(() => { fs.renameSync = realRename; });
  return failure;
}

// One read of the training authority fails (EBUSY, the way Windows refuses a file another process has just opened or
// renamed over): the one the final annotation flush's pass makes, for its hold and its envelope alike. The loop runs in this
// process, which is why the failure can be injected here. That read is told from the others by its frame in the stack:
// the flush's retirement settlement and the machine flush read the same file, and must succeed.
function failPassAuthorityReadOnce(t, gameDir) {
  const authorityFiles = new Set([
    path.join(gameDir, 'training', '.training-authority.json'),
    path.join(fs.realpathSync(gameDir), 'training', '.training-authority.json'),
  ]);
  const failure = { injected: 0 };
  const realOpen = fs.openSync;
  fs.openSync = function openSync(file, ...rest) {
    if (failure.injected === 0 && authorityFiles.has(String(file))) {
      const limit = Error.stackTraceLimit;
      Error.stackTraceLimit = 60;
      const stack = new Error('who reads the authority').stack ?? '';
      Error.stackTraceLimit = limit;
      if (/\breadAuthorityForPublish\b/.test(stack) && !/\bunpublishedEnvelope\b/.test(stack)) {
        failure.injected += 1;
        throw Object.assign(new Error(`EBUSY: resource busy or locked, open '${file}'`), { code: 'EBUSY' });
      }
    }
    return realOpen.call(this, file, ...rest);
  };
  t.after(() => { fs.openSync = realOpen; });
  return failure;
}

test('#478 an annotation waits for its machine row: a machine publish that failed is retried first and never raced by the annotation', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // Hand 1's machine publish fails: the publisher's call and its single LOCK_TIMEOUT retry (publishSideEnvelope).
  const publisher = writeHoldPublisher(gameDir, { failHand: 1, failTimes: 2 });
  const logs = [];
  // Hand 2 is not dealt until hand 1's annotation flush has answered, so hand 2's machine flush
  // cannot publish hand 1's row first and hide the order this test is about.
  const secondHand = handGate(2);
  const loop = holdLoop(gameDir, {
    publisher,
    logs,
    gates: [secondHand],
    onLog: (record) => { if (HOLD_EVENTS.has(record.event)) secondHand.release(record.event); },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 2);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  assert.equal(secondHand.reached, true, 'the second hand was held back');
  assert.equal(secondHand.openedBy, 'training-annotation-held', 'hand 1\'s annotation flush held back its annotation rather than the barrier giving up');
  const entries = publisher.entries();
  const machine = entries.filter((row) => row.kind === 'machine');
  assert.deepEqual(machine.slice(0, 3).map((row) => row.answer), ['LOCK_TIMEOUT', 'LOCK_TIMEOUT', 'ok'],
    'the first flush failed and a later one published the rows');
  assert.deepEqual(machine.slice(0, 2).map((row) => row.handNos), [[1], [1]], 'the failed publishes were hand 1\'s alone');
  assert.ok(machine[2].handNos.includes(1), 'the later flush sent hand 1\'s row, which the first flush could not');
  assertAnnotationsFollowTheirRows(entries);
  assert.ok(entries.some((row) => row.kind === 'annotation' && row.answer === 'ok'), 'the annotations held back were published afterwards');
  assert.deepEqual(logs.filter((row) => row.event === 'training-publish-error').map((row) => row.code), ['LOCK_TIMEOUT']);
  const held = logs.filter((row) => row.event === 'training-annotation-held');
  assert.equal(held[0]?.reason, 'MACHINE_ROW_UNPUBLISHED');
  assert.equal(held[0]?.rows, 1);
  assert.equal(logs.some((row) => row.event === 'training-annotation-publish-error'), false);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false, 'no attempt is left recorded');
  assertEverythingPublished(gameDir);
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  assert.equal(notices.some((text) => /annotation publish held/.test(text)), false, 'nothing was left held at the end of the game');
});

test('#478 a flush that was already sending still holds an annotation sealed while it was on the wire', { timeout: 150_000 }, async (t) => {
  const gameDir = tmpGame();
  // Hand 1's machine row is published. Hand 2's machine flush fails (its call and the retry), so its
  // row is owed while hand 1's annotation flush is already past its first check, parked inside the
  // publisher. Hand 2's annotation is sealed during that wait; the flush's next pass would build an
  // envelope that carries it.
  const publisher = writeHoldPublisher(gameDir, { failHand: 2, failTimes: 2, parkFirstAnnotation: true });
  const logs = [];
  const explainGates = new Map();
  for (const handNo of [1, 2]) {
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.release = resolve; });
    explainGates.set(handNo, gate);
  }
  // Hand 2 is dealt when hand 1's explainer has been called: by then hand 1's machine flush is over
  // (the pipeline publishes the machine rows before it explains), so hand 2's row cannot be in an
  // envelope of hand 1's flush, and the failures below are hand 2's own flush.
  const secondHand = handGate(2);
  // Hand 3 is dealt when the test says so, after the flush has answered.
  const thirdHand = handGate(3);
  const explain = (evaluation) => {
    const handNo = Number(/^d-(\d+)-/.exec(evaluation?.decisionId ?? '')?.[1]);
    if (handNo === 1) secondHand.release('hand-1-explainer');
    return handleOf(VALID_EXPLAIN, { gate: explainGates.get(handNo)?.promise });
  };
  const loop = holdLoop(gameDir, { publisher, logs, gates: [secondHand, thirdHand], explain });
  t.after(() => {
    for (const gate of explainGates.values()) gate.release();
    secondHand.release('cleanup');
    thirdHand.release('cleanup');
    fs.writeFileSync(publisher.go, '');
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 3);
  const playing = playUntil(loop, gameDir, { timeoutMs: 120_000, until: RUN_ENDED, observeRun: true });
  playing.catch(() => {});

  await waitFor(() => logs.some((row) => row.event === 'training-publish-error'), 'hand 2\'s machine publish failed', 45_000);
  assert.equal(secondHand.openedBy, 'hand-1-explainer');
  // Exactly the state the interleaving needs: hand 1's row published, hand 2's owed, and the relay
  // holding hand 1's row alone.
  const hands = itemsByHand(gameDir);
  assert.equal(hands.get(1).status, 'published');
  assert.notEqual(hands.get(2).status, 'published');
  assert.ok(createTrainingControl().loadAuthority(gameDir).publishQueue[hands.get(2).evaluationId], 'hand 2\'s row is owed');
  assert.deepEqual(readJson(path.join(gameDir, 'ui-snapshot.json')).training.map((row) => row.evaluationId), [hands.get(1).evaluationId]);
  assert.equal(fs.existsSync(publisher.parked), false);
  explainGates.get(1).release();
  await waitFor(() => fs.existsSync(publisher.parked), 'hand 1\'s annotation is parked in the publisher', 30_000);
  assert.deepEqual(JSON.parse(fs.readFileSync(publisher.parked, 'utf8')), [hands.get(1).evaluationId], 'the parked publish carries hand 1\'s annotation alone');
  explainGates.get(2).release();
  await waitFor(() => Object.keys(createTrainingControl().loadAuthority(gameDir)?.annotationQueue ?? {}).includes(hands.get(2).evaluationId),
    'hand 2\'s annotation is sealed while hand 1\'s is on the wire', 30_000);
  fs.writeFileSync(publisher.go, '');
  await waitFor(() => logs.some((row) => HOLD_EVENTS.has(row.event)), 'the flush answered its next pass', 30_000);
  thirdHand.release('test');
  const { running } = await playing;
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  assert.equal(thirdHand.openedBy, 'test', 'the third hand waited for the flush\'s answer');
  const entries = publisher.entries();
  assertAnnotationsFollowTheirRows(entries);
  const annotations = entries.filter((row) => row.kind === 'annotation');
  assert.deepEqual(annotations[0].ids, [hands.get(1).evaluationId], 'the parked publish carried hand 1\'s annotation alone');
  const machine = entries.filter((row) => row.kind === 'machine');
  assert.deepEqual(machine.slice(0, 3).map((row) => [row.handNos, row.answer]),
    [[[1], 'ok'], [[2], 'LOCK_TIMEOUT'], [[2], 'LOCK_TIMEOUT']]);
  const held = logs.filter((row) => row.event === 'training-annotation-held');
  assert.ok(held.length >= 1, 'the next pass held hand 2\'s annotation back');
  assert.equal(held[0].rows, 1);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false, 'no attempt is left recorded');
  assertEverythingPublished(gameDir);
});

test('#504 one hand\'s stuck machine row does not keep another hand\'s annotation back', { timeout: 150_000 }, async (t) => {
  const gameDir = tmpGame();
  // Hand 1's row is published, and the publish of its annotation is refused (its call and the retry), so the annotation stays
  // queued. Hand 2's machine flush fails, and its annotation is sealed while no hand is dealt that would publish its row. The
  // flush that follows finds both queued. (Explanations run one at a time in a session, so hand 1's is over before hand 2's.)
  const publisher = writeHoldPublisher(gameDir, { failHand: 2, failTimes: 2, failAnnotationTimes: 2 });
  const logs = [];
  const explainGates = new Map();
  for (const handNo of [1, 2]) {
    const gate = {};
    gate.promise = new Promise((resolve) => { gate.release = resolve; });
    explainGates.set(handNo, gate);
  }
  const secondHand = handGate(2);
  const thirdHand = handGate(3);
  const explain = (evaluation) => {
    const handNo = Number(/^d-(\d+)-/.exec(evaluation?.decisionId ?? '')?.[1]);
    if (handNo === 1) secondHand.release('hand-1-explainer');
    return handleOf(VALID_EXPLAIN, { gate: explainGates.get(handNo)?.promise });
  };
  const loop = holdLoop(gameDir, { publisher, logs, gates: [secondHand, thirdHand], explain });
  t.after(() => {
    for (const gate of explainGates.values()) gate.release();
    secondHand.release('cleanup');
    thirdHand.release('cleanup');
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 3);
  const playing = playUntil(loop, gameDir, { timeoutMs: 120_000, until: RUN_ENDED, observeRun: true });
  playing.catch(() => {});

  const logged = (event) => logs.filter((row) => row.event === event);
  await waitFor(() => logged('training-publish-error').length === 1, 'hand 2\'s machine publish failed', 45_000);
  explainGates.get(1).release();
  await waitFor(() => logged('training-annotation-publish-error').length === 1, 'hand 1\'s annotation publish was refused', 30_000);
  assert.equal(logged('training-annotation-held').length, 0, 'nothing of hand 1\'s was held: it was sent and refused');
  explainGates.get(2).release();
  await waitFor(() => logged('training-annotation-held').length === 1, 'hand 2\'s annotation is held back', 30_000);
  const sent = publisher.entries().filter((row) => row.kind === 'annotation').map((row) => [row.ids, row.answer]);
  const hands = itemsByHand(gameDir);
  const queued = Object.keys(createTrainingControl().loadAuthority(gameDir).annotationQueue);
  thirdHand.release('test');
  const { running } = await playing;
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assert.equal(thirdHand.openedBy, 'test', 'no later hand published the stuck row meanwhile');
  const first = [hands.get(1).evaluationId];
  assert.deepEqual(sent, [[first, 'LOCK_TIMEOUT'], [first, 'LOCK_TIMEOUT'], [first, 'ok']], 'hand 1\'s went while hand 2\'s row was stuck');
  assert.deepEqual(queued, [hands.get(2).evaluationId], 'and hand 2\'s stayed queued');
  assert.equal(logged('training-annotation-held')[0].rows, 1);
  assertNoRefusal(logs, outcome);
  assertAnnotationsFollowTheirRows(publisher.entries());
  assertEverythingPublished(gameDir);
});

test('#504 a final flush that could not send the one annotation it may still says how many wait for their row', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // Hand 2's row is never taken and no annotation is: the first look leaves both to the settlement, and the second holds
  // hand 2's and fails to send hand 1's.
  const publisher = writeHoldPublisher(gameDir, { failHand: 2, failTimes: 1_000, failAnnotationTimes: 1_000 });
  const logs = [];
  const secondHand = handGate(2);
  const explain = (evaluation) => {
    if (/^d-1-/.test(evaluation?.decisionId ?? '')) secondHand.release('hand-1-explainer');
    return handleOf(VALID_EXPLAIN);
  };
  const loop = holdLoop(gameDir, { publisher, logs, gates: [secondHand], explain });
  t.after(() => secondHand.release('cleanup'));
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 2);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  const last = logs.slice(logs.findIndex((row) => row.event === 'finalize-cutoff'))
    .filter((row) => ['training-annotation-held', 'training-annotation-publish-error'].includes(row.event))
    .map((row) => row.rows ?? row.code);
  assert.deepEqual(last, [2, 'LOCK_TIMEOUT', 1]);
  const notices = (readJson(path.join(gameDir, 'loop-state.json')).notices ?? []).filter((text) => text.includes('publish held'));
  assert.deepEqual(notices, ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)'], 'the last judgment, not the first');
  assert.equal(Object.keys(createTrainingControl().loadAuthority(gameDir).annotationQueue).length, 2, 'neither is lost');
});

test('#504 the final flush settles the machine side before it sends any annotation past a stuck row', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // Hand 1's row is published and its annotation could go; hand 2's row is refused until the settlement. No annotation is
  // taken before the cutoff, so the final flush finds both: the machine flush comes first, and then both go together.
  const publisher = writeHoldPublisher(gameDir, { failHandUntilSettlement: 2, failAnnotationUntilCutoff: true });
  const logs = [];
  const secondHand = handGate(2);
  const explain = (evaluation) => {
    if (/^d-1-/.test(evaluation?.decisionId ?? '')) secondHand.release('hand-1-explainer');
    return handleOf(VALID_EXPLAIN);
  };
  const loop = holdLoop(gameDir, { publisher, logs, gates: [secondHand], explain });
  t.after(() => secondHand.release('cleanup'));
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 2);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  assertFinalFlushOrder(logs);
  const hands = itemsByHand(gameDir);
  const ids = [1, 2].map((handNo) => hands.get(handNo).evaluationId);
  const taken = publisher.entries().filter((row) => row.answer === 'ok').map((row) => [row.kind, [...row.ids].sort()]);
  assert.deepEqual(taken, [['machine', [ids[0]]], ['machine', [ids[1]]], ['annotation', [...ids].sort()]]);
  const cutoff = logs.findIndex((row) => row.event === 'finalize-cutoff');
  assert.deepEqual(logs.slice(cutoff).filter((row) => row.event === 'training-annotation-held').map((row) => row.rows), [2],
    'the first look left both to the settlement, and the second held nothing');
  assertEverythingPublished(gameDir);
});

test('#478 a machine row the relay accepted but the loop could not mark does not strand its annotation: the relay\'s saved state releases the hold', {
  timeout: 120_000,
}, async (t) => {
  const gameDir = tmpGame();
  // The relay accepts hand 1's machine row, and the loop's own mark of it then fails once (one EACCES from
  // the write of the authority that marks it): TRAINING_MARK_FAILED, the machine publisher halts, and the
  // row stays "owed" locally although the relay holds it. Waiting for the mark could never end, and the
  // unfixed loop delivered the annotation (the relay has the row); so must the fixed one — the relay's own
  // saved state says it has the row, so nothing is held.
  const publisher = writeHoldPublisher(gameDir);
  const failure = failMachineMarkOnce(t, gameDir);
  const logs = [];
  const explainGate = {};
  explainGate.promise = new Promise((resolve) => { explainGate.release = resolve; });
  const loop = holdLoop(gameDir, { publisher, logs, explain: () => handleOf(VALID_EXPLAIN, { gate: explainGate.promise }) });
  t.after(() => explainGate.release());
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 1);
  const playing = playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  playing.catch(() => {});
  try {
    await waitFor(() => logs.some((row) => row.event === 'training-publish-error' && row.code === 'TRAINING_MARK_FAILED'),
      'the loop could not mark the row the relay accepted', 60_000);
  } catch (error) {
    const events = logs.filter((row) => /training|publish|finalize/.test(row.event)).map(({ event, code, reason, rows }) => ({ event, code, reason, rows }));
    error.message += ` ${JSON.stringify({ injected: failure.injected, publisher: publisher.entries(), events })}`;
    throw error;
  }
  // The state this test is about, before the explanation is sealed: the relay holds hand 1's row, the
  // loop's authority still owes it, and the machine publisher is halted.
  assert.equal(failure.injected, 1);
  const heldByRelay = readJson(path.join(gameDir, 'ui-snapshot.json')).training.map((row) => row.evaluationId);
  assert.equal(heldByRelay.length, 1);
  const owed = createTrainingControl().loadAuthority(gameDir);
  assert.notEqual(owed.items[heldByRelay[0]].status, 'published', 'the loop never marked the row the relay holds');
  assert.ok(owed.publishQueue[heldByRelay[0]], 'and it is still owed locally');
  explainGate.release();
  const { running } = await playing;
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  const entries = publisher.entries();
  const machine = entries.filter((row) => row.kind === 'machine');
  assert.deepEqual(machine.filter((row) => !row.retry).map((row) => row.answer), ['ok'], 'one ordinary machine publish, which the relay took');
  // The coach can finish while that publish is on the wire: the finalization's reconciliation then captures the
  // attempt it recorded and queues a bound resend, which finds nothing recorded by the time it runs. It is a
  // retry of a publish that already went, never a second row.
  assert.equal(machine.filter((row) => row.retry).every((row) => row.answer === 'NO_ATTEMPT'), true, JSON.stringify(machine));
  assert.equal(entries.filter((row) => row.kind === 'annotation' && row.answer === 'ok').length, 1,
    'the annotation reached the relay although the loop never marked its row');
  assertAnnotationsFollowTheirRows(entries);
  assert.equal(logs.some((row) => row.event === 'training-annotation-held'), false, 'a row the relay holds holds nothing back');
  const relay = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(relay.training.length, 1);
  assert.ok(JSON.stringify(relay.trainingAnnotations ?? {}).includes(relay.training[0].evaluationId));
  assert.ok((readJson(path.join(gameDir, 'loop-state.json')).notices ?? []).includes('training machine publish halt: TRAINING_MARK_FAILED'));
});

test('#478 when machine publishes fail all game long, the game still ends, and says which annotations it held back', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const publisher = writeHoldPublisher(gameDir, { failAlways: true });
  const logs = [];
  // The final flush's first look is the first hold after finalize step 5.4's machine flush failed (the order
  // assertFinalFlushOrder stands on); the machine publishes the publisher is handed after it are the settlement's.
  let afterCutoff = false;
  let afterMachineFailure = false;
  let machineAtFirstLook = null;
  const loop = holdLoop(gameDir, {
    publisher,
    logs,
    onLog: (record) => {
      if (record.event === 'finalize-cutoff') afterCutoff = true;
      else if (afterCutoff && record.event === 'training-publish-error') afterMachineFailure = true;
      else if (afterMachineFailure && machineAtFirstLook === null && record.event === 'training-annotation-held') {
        machineAtFirstLook = publisher.entries().filter((row) => row.kind === 'machine').length;
      }
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 2);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  const entries = publisher.entries();
  assert.deepEqual(entries.filter((row) => row.kind === 'annotation'), [], 'no annotation went ahead of a row the relay never got');
  assert.equal(entries.filter((row) => row.kind === 'machine').every((row) => row.answer === 'LOCK_TIMEOUT'), true);
  assert.notEqual(machineAtFirstLook, null, 'the final flush looked, and held the annotations back');
  assert.deepEqual(entries.filter((row) => row.kind === 'machine').slice(machineAtFirstLook).map((row) => row.answer), ['LOCK_TIMEOUT', 'LOCK_TIMEOUT'],
    'one settlement after the first look — one ordinary machine flush, its publish and its one retry, both refused — and nothing after the second');
  assert.ok(logs.some((row) => row.event === 'training-annotation-held'));
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false, 'no attempt is left recorded');
  const auth = createTrainingControl().loadAuthority(gameDir);
  const owed = Object.keys(auth.publishQueue ?? {}).length;
  const queued = Object.keys(auth.annotationQueue ?? {}).length;
  assert.ok(owed >= 2 && queued >= 2, 'both hands\' rows and their annotations are still queued');
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  const held = notices.find((text) => /^training annotation publish held: MACHINE_ROW_UNPUBLISHED \(\d+\)$/.test(text));
  assert.ok(held, `the last flush said what it held back: ${JSON.stringify(notices)}`);
  assert.equal(Number(/\((\d+)\)/.exec(held)[1]), queued);
  const looks = logs.filter((row) => row.event === 'training-annotation-held');
  assert.equal(looks.at(-1).rows, queued, 'the last look logged how many rows it found missing, as the authority counts them');
});

test('#478 a loop that has a profile store holds an annotation for its row as well: the hold asks the game\'s own authority, not the store\'s', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // The app's loop has a profile store, a directory of its own beside the game's (and the lock's): it consumes the game's
  // items into it. The authority the machine flush owes its rows from is the game's. A hold that asked the store's would find
  // nothing owed and send the annotation ahead of its row, which the relay refuses (409, ANNOTATION_ORPHAN). Until the
  // finalization cuts training off every machine publish is refused, so the hand's own flush holds the annotation, and the
  // final flush delivers it after the row.
  const storeDir = createOwnedTempDir('holdem-478-store');
  const publisher = writeHoldPublisher(gameDir, { failUntilCutoff: true });
  const logs = [];
  const loop = holdLoop(gameDir, { publisher, logs, storeDir });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 1);
  bindToLegacyReference(gameDir);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  const names = logs.map((row) => row.event);
  const seen = `the run ended ${outcome.error?.code ?? outcome.state?.phase}; loop events: ${[...new Set(names)].join(', ')}; errors: ${logs.filter((row) => /error|failed/.test(row.event)).map((row) => `${row.event} ${row.code ?? ''}`).join('; ')}`;
  assert.ok(Object.keys(createTrainingControl().loadAuthority(gameDir)?.items ?? {}).length >= 1, `the hand's decision became an item of the authority (${seen})`);
  const entries = publisher.entries();
  const machine = entries.filter((row) => row.kind === 'machine');
  const takenAt = machine.findIndex((row) => row.answer === 'ok');
  assert.ok(takenAt >= 1 && machine.slice(0, takenAt).every((row) => row.answer === 'LOCK_TIMEOUT'),
    `the relay took the row only after the cutoff: ${JSON.stringify(machine)} (${seen})`);
  assertAnnotationsFollowTheirRows(entries);
  assert.equal(entries.filter((row) => row.kind === 'annotation' && row.answer === 'ok').length, 1, 'the annotation reached the relay');
  const heldAt = names.indexOf('training-annotation-held');
  assert.ok(heldAt >= 0 && heldAt < names.indexOf('finalize-cutoff'), 'the hand\'s own flush held the annotation back, before the cutoff');
  assert.equal(logs[heldAt].rows, 1);
  assertEverythingPublished(gameDir);
  const items = Object.values(createTrainingControl().loadAuthority(gameDir).items);
  assert.ok(items.every((item) => item.consumers.profiled === true || item.consumers.banked === true || item.consumers.lastError !== undefined),
    `the loop ran with its store: it tried to consume every item of the game into it (${JSON.stringify(items.map((item) => item.consumers))})`);
  assert.deepEqual(names.filter((name, at) => at > names.indexOf('finalize-cutoff') && ['training-consume-final', 'finalize-drained'].includes(name)),
    ['training-consume-final', 'finalize-drained'], 'the finalization\'s own last consumer pass ran (#504)');
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  assert.equal(notices.some((text) => /annotation publish held/.test(text)), false, 'nothing was left held at the end of the game');
});

test('#478 a machine attempt the finalization\'s own machine flush leaves recorded is settled before its annotation is given up on', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // Until the finalization cuts training off, every machine publish is refused before the publisher records
  // anything (as above), so the row is still owed when finalize step 5.4 publishes it. That publish reaches the
  // real publisher, which records its attempt, and the relay does not answer; neither does it answer the loop's
  // own resend of that attempt (executePublish recovers a PUBLISH_FAILED once): the attempt stays recorded and
  // the flush fails. Before the hold, the annotation flush's own publish met that attempt first and resent it;
  // the hold skips that publish, so the final annotation flush gives the machine side one more flush, which does.
  const publisher = writeHoldPublisher(gameDir, { failUntilCutoff: true, leaveAttemptAfterCutoff: true });
  const logs = [];
  const loop = holdLoop(gameDir, { publisher, logs });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 1);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  const entries = publisher.entries();
  const machine = entries.filter((row) => row.kind === 'machine');
  const leftAt = machine.findIndex((row) => row.answer === 'PUBLISH_FAILED');
  assert.ok(leftAt >= 1, `the finalization's machine publish was left recorded: ${JSON.stringify(machine)}`);
  assert.equal(machine.slice(0, leftAt).every((row) => row.answer === 'LOCK_TIMEOUT'), true, 'it was the first machine publish after the cutoff');
  assert.deepEqual(machine.slice(leftAt + 1).map((row) => [row.retry, row.answer]),
    [[true, 'PUBLISH_FAILED'], [false, 'ATTEMPT_PENDING'], [true, 'ok'], [false, 'ok']],
    'the loop\'s own resend of the attempt failed too; the final flush\'s machine flush then met the attempt, resent it, and sent its own envelope, which the relay took as well');
  assertAnnotationsFollowTheirRows(entries);
  assert.equal(entries.filter((row) => row.kind === 'annotation' && row.answer === 'ok').length, 1, 'the annotation reached the relay before the game was done');
  assertFinalFlushOrder(logs);
  assert.equal(fs.existsSync(path.join(gameDir, '.publish-attempt.json')), false);
  assertEverythingPublished(gameDir);
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  assert.equal(notices.some((text) => /annotation publish held/.test(text)), false, 'nothing was left held at the end of the game');
  assert.equal(notices.some((text) => /publish halt/.test(text)), false, 'and no publisher was halted for it');
});

test('#478 a machine row the relay took whose publisher died before saying so does not hold its annotation back', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // Until the finalization cuts training off, every machine publish is refused before the publisher records
  // anything. The first machine publish after the cutoff (finalize step 5.4) is taken by the relay, its
  // attempt removed — and the publisher child dies before it says so. The loop never hears of the row: no
  // attempt is recorded, the row is still owed locally, and nothing is halted. The unfixed loop sent the
  // annotation anyway, and the relay, which holds the row, took it. The hold must not turn that into an
  // annotation held for good: the row is owed here, but the relay's own saved state has it, so nothing waits.
  const publisher = writeHoldPublisher(gameDir, { failUntilCutoff: true, loseReplyAfterCutoff: true });
  const logs = [];
  const loop = holdLoop(gameDir, { publisher, logs });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 1);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  const entries = publisher.entries();
  const machine = entries.filter((row) => row.kind === 'machine');
  const lostAt = machine.findIndex((row) => row.loopSaw === 'SILENCE');
  assert.ok(lostAt >= 1, `a machine publish was taken by the relay and not reported: ${JSON.stringify(machine)}`);
  assert.equal(machine[lostAt].answer, 'ok');
  assert.equal(machine.slice(0, lostAt).every((row) => row.answer === 'LOCK_TIMEOUT'), true, 'it was the first machine publish after the cutoff');
  assert.deepEqual(machine.slice(lostAt + 1), [], 'nothing sent the row again: the annotation did not wait for a row the relay already held');
  const names = logs.map((row) => row.event);
  const cutoff = names.indexOf('finalize-cutoff');
  assert.ok(cutoff >= 0 && names.indexOf('training-publish-error', cutoff) > cutoff, 'finalize step 5.4\'s machine flush failed after the cutoff');
  assert.ok(names.includes('training-annotation-held'), 'the annotation had been held back while the relay had no row (every publish was refused until the cutoff)');
  assert.equal(names.indexOf('training-annotation-held', cutoff), -1, 'and the final annotation flush, after the lost reply, found nothing to hold for');
  assertAnnotationsFollowTheirRows(entries);
  assert.equal(entries.filter((row) => row.kind === 'annotation' && row.answer === 'ok').length, 1, 'the annotation reached the relay before the game was done');
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  assert.equal(notices.some((text) => /annotation publish held|publish halt/.test(text)), false, 'nothing was left held or halted at the end of the game');
  const relay = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(relay.training.length, 1);
  assert.ok(JSON.stringify(relay.trainingAnnotations ?? {}).includes(relay.training[0].evaluationId));
  const auth = createTrainingControl().loadAuthority(gameDir);
  assert.equal(Object.keys(auth.annotationQueue ?? {}).length, 0, 'the annotation was marked published');
  assert.equal(Object.keys(auth.publishQueue ?? {}).length, 1, 'and the row nobody heard the relay take is still owed here, as on the tree without the hold');
});

test('#478 a final machine flush that cannot mark the row it just sent halts the machine publisher only, and the annotation still goes', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // As the test of the machine attempt left recorded (L5: the relay holds nothing at the first look, so the
  // final flush settles first), and then the loop's own mark of the row fails once (the write of the authority
  // that marks it): TRAINING_MARK_FAILED, from the machine flush. The relay took the row, so at the second
  // look its saved state releases the hold and the annotation goes, as it did on the unfixed loop; and only
  // the machine publisher is halted — a settlement that halted the annotation publisher too would have
  // stopped the annotation flush from sending anything.
  const publisher = writeHoldPublisher(gameDir, { failUntilCutoff: true, leaveAttemptAfterCutoff: true });
  const failure = failMachineMarkOnce(t, gameDir, { when: () => cutoffWritten(gameDir) });
  const logs = [];
  const loop = holdLoop(gameDir, { publisher, logs });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 1);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  assert.equal(failure.injected, 1, 'the mark of the row after the cutoff failed once');
  // What the game ended with first: the halts, which no other sequence of publishes can stand in for ...
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  assert.ok(notices.includes('training machine publish halt: TRAINING_MARK_FAILED'), JSON.stringify(notices));
  assert.equal(notices.some((text) => /annotation publish halt|retry publish halt|annotation publish held/.test(text)), false,
    `only the machine publisher was halted, and nothing was left held: ${JSON.stringify(notices)}`);
  assert.equal(logs.some((row) => row.event === 'training-annotation-publish-error' || row.event === 'training-attempt-retry-error'), false);
  // ... then the sequence of publishes that led there.
  const entries = publisher.entries();
  const machine = entries.filter((row) => row.kind === 'machine');
  const leftAt = machine.findIndex((row) => row.answer === 'PUBLISH_FAILED');
  assert.deepEqual(machine.slice(leftAt + 1).map((row) => [row.retry, row.answer]),
    [[true, 'PUBLISH_FAILED'], [false, 'ATTEMPT_PENDING'], [true, 'ok'], [false, 'ok']],
    'the same four publishes as when the mark succeeds: the failure is in what the loop does after the relay took the row');
  assert.equal(logs.filter((row) => row.event === 'training-publish-error' && row.code === 'TRAINING_MARK_FAILED').length, 1);
  assertFinalFlushOrder(logs);
  assertAnnotationsFollowTheirRows(entries);
  assert.equal(entries.filter((row) => row.kind === 'annotation' && row.answer === 'ok').length, 1, 'the annotation reached the relay before the game was done');
  const relay = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(relay.training.length, 1);
  assert.ok(JSON.stringify(relay.trainingAnnotations ?? {}).includes(relay.training[0].evaluationId));
  const auth = createTrainingControl().loadAuthority(gameDir);
  assert.equal(Object.keys(auth.annotationQueue ?? {}).length, 0, 'the annotation was marked published');
  assert.equal(Object.keys(auth.publishQueue ?? {}).length, 1, 'the row the loop could not mark is still owed locally');
});

test('#478 a flush that made no progress after the relay took the row halts the machine publisher, and the annotation of that row still goes', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  // The relay takes hand 1's row every time it is sent, and every time the loop is told a recorded attempt is
  // pending that is gone by the time it is resent (NO_ATTEMPT): the flush settles, rebuilds and sends again
  // until it gives up, TRAINING_FLUSH_NO_PROGRESS, and halts the machine publisher. The relay holds this row
  // (its saved state says so), so the annotation must go, as it did on the unfixed loop.
  const publisher = writeHoldPublisher(gameDir, { acceptButReportPendingHand: 1 });
  const logs = [];
  const loop = holdLoop(gameDir, { publisher, logs });
  t.after(() => loop.requestStop().catch(() => {}));
  await startHoldGame(loop, gameDir, 1);
  const { running } = await playUntil(loop, gameDir, { timeoutMs: 90_000, until: RUN_ENDED, observeRun: true });
  const outcome = await running.then((state) => ({ state }), (error) => ({ error }));

  assertNoRefusal(logs, outcome);
  assert.deepEqual(logs.filter((row) => row.event === 'training-publish-error').map((row) => row.code), ['TRAINING_FLUSH_NO_PROGRESS']);
  const entries = publisher.entries();
  assert.equal(entries.filter((row) => row.kind === 'machine' && !row.retry).every((row) => row.answer === 'ok' && row.loopSaw === 'ATTEMPT_PENDING'), true,
    'the relay took the row each time and the loop was told otherwise');
  assert.equal(entries.filter((row) => row.kind === 'machine' && row.retry).every((row) => row.answer === 'NO_ATTEMPT'), true);
  assertAnnotationsFollowTheirRows(entries);
  assert.equal(entries.filter((row) => row.kind === 'annotation' && row.answer === 'ok').length, 1, 'the annotation reached the relay although the loop never marked its row');
  assert.equal(logs.some((row) => row.event === 'training-annotation-held'), false, 'a row the relay holds holds nothing back');
  const notices = readJson(path.join(gameDir, 'loop-state.json')).notices ?? [];
  assert.ok(notices.includes('training machine publish halt: TRAINING_FLUSH_NO_PROGRESS'), JSON.stringify(notices));
  const relay = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(relay.training.length, 1);
  assert.ok(JSON.stringify(relay.trainingAnnotations ?? {}).includes(relay.training[0].evaluationId));
});

// A finished game halted in its review stage, settled by the review waiver (#288): the waiver's own publish steps run
// the same machine and annotation flushes as the finalization. The state the waiver finds: hand 1's machine row owed
// (every machine publish is refused) and its annotation sealed. `loopOptsOf({ publisher, logs })` gives the options
// the loop gets beside its usual ones.
async function waiverWithOwedRow(t, loopOptsOf = () => ({}), publisherOptions = {}) {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  seedGameOverSnapshot(gameDir);
  bindToLegacyReference(gameDir);
  writeLoopStateFixture(gameDir, init.sessionToken, {
    phase: 'finalizing',
    handNo: 1,
    playerRuntime: null,
    upperRuntime: 'coach-fake',
    halt: { code: 'FINALIZATION_ABORTED', message: 'the review gate stays closed' },
    coachRuntimeClosures: [{ ownerSessionId: 'old-owner', confirmedAt: '2026-10-15T00:00:00.000Z' }],
  });
  const publisher = writeHoldPublisher(gameDir, { failAlways: true, ...publisherOptions });
  const logs = [];
  const loop = createGameLoop({
    gameDir,
    lockDir: createOwnedTempDir('holdem-478-lock'),
    resolver: async () => ({ player: null, upper: makeCoachAdapter(), notices: [] }),
    opts: {
      port: 0,
      waitMs: 0,
      trainingEnabled: true,
      // Owned here, as in holdLoop: the loop's sixty-second limit on a child decides nothing in these tests.
      childTimeoutMs: 600_000,
      // The budget starts at resume(), before the fixture has seeded its row; a publish that took the rest of it
      // would stop the final flush before it looked, and the tests below would fail on the schedule. It is longer
      // than the tests' own timeouts: only a clock a test injects (L9) can run it out.
      finalizeBudgetMs: 150_000,
      finalizeCutoffLeadMs: 2_000,
      publishCliPath: publisher.wrapper,
      abortUnrecoverable: { operationId: 'waive-478', reason: 'REVIEW_WAIVED' },
      scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      log: (record) => logs.push(record),
      training: { evaluate: makeEvaluate(), explain: makeExplain() },
      ...loopOptsOf({ publisher, logs }),
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.resume();

  const tc = createTrainingControl();
  const gameEpoch = gameEpochOf(init.sessionToken);
  const owner = readJson(path.join(gameDir, 'loop-state.json')).ownerSessionId;
  const decision = userDecision(gameDir, 1);
  assert.ok(decision, 'hand 1 has a decision of the user\'s');
  const evaluation = cannedEvaluation(decision.decisionId, gameEpoch);
  await tc.acceptEvaluations(gameDir, { gameEpoch, owner, handNo: 1, evaluations: [evaluation] });
  assert.equal((await tc.sealAnnotation(gameDir, evaluation.evaluationId, 'explanation', VALID_EXPLAIN)).ok, true);
  return { gameDir, publisher, logs, loop, tc };
}

test('#478 the review waiver sends no annotation ahead of a machine row it could not publish, and says what it held back', { timeout: 120_000 }, async (t) => {
  const { gameDir, publisher, logs, loop, tc } = await waiverWithOwedRow(t);

  await loop.run();

  const final = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(final.phase, 'done');
  const refusals = logs.filter((row) => row.event === 'publish-refused').map((row) => `${row.httpStatus} ${row.serverCode}`);
  assert.deepEqual(refusals, [], 'the relay refused nothing');
  const entries = publisher.entries();
  assert.ok(entries.some((row) => row.kind === 'machine'), 'the machine row was tried');
  assert.equal(entries.every((row) => row.kind === 'machine' && row.answer === 'LOCK_TIMEOUT'), true,
    `nothing but refused machine publishes reached the publisher: ${JSON.stringify(entries)}`);
  const auth = tc.loadAuthority(gameDir);
  assert.deepEqual([Object.keys(auth.publishQueue ?? {}).length, Object.keys(auth.annotationQueue ?? {}).length], [1, 1],
    'the row and its annotation are still queued');
  assert.ok(final.reviewWaiver.failedSteps.includes('annotations:MACHINE_ROW_UNPUBLISHED'), JSON.stringify(final.reviewWaiver));
  assert.ok(final.reviewWaiver.leftovers.includes('annotation-queue:1'), JSON.stringify(final.reviewWaiver));
  assert.ok(final.notices.includes('training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)'),
    `the waiver says what it held back: ${JSON.stringify(final.notices)}`);
});

test('#504 the review waiver ends with a consumer pass of its own, after the flushes', { timeout: 120_000 }, async (t) => {
  const storeDir = createOwnedTempDir('holdem-504-store');
  const { logs, loop } = await waiverWithOwedRow(t, () => ({ storeDir }));
  const before = logs.length;
  await loop.run();
  const order = logs.slice(before).map((row) => row.event).filter((name) => ['training-annotation-held', 'training-consume-final'].includes(name));
  assert.equal(order.at(-1), 'training-consume-final', JSON.stringify(order));
  assert.equal(order.filter((name) => name === 'training-consume-final').length, 1);
});

test('#478 when the finalization\'s time runs out during the final flush\'s settlement, it ends there and says what its first look found', { timeout: 120_000 }, async (t) => {
  // The waiver's 'training' step publishes the row (refused), then its 'annotations' step looks, finds the row owed,
  // and gives the machine side one more flush. The clock jumps past the finalization's deadline once that flush's
  // first publish has been answered, so the time is gone when the flush asks again. A second look would only stop at
  // once without judging anything, and report nothing: the game says the first look's word instead.
  let skewNs = 0n;
  let answeredBeforeSettlement = null;
  const machineAnswers = (publisher) => publisher.entries().filter((row) => row.kind === 'machine').length;
  const { gameDir, publisher, logs, loop } = await waiverWithOwedRow(t, ({ publisher, logs }) => ({
    // The fixture's budget is far longer than the test: the jump is what runs it out.
    monotonicNs: () => {
      if (skewNs === 0n && logs.some((row) => row.event === 'training-annotation-held')) {
        answeredBeforeSettlement ??= machineAnswers(publisher);
        if (machineAnswers(publisher) > answeredBeforeSettlement) skewNs = 3_600_000_000_000n;
      }
      return process.hrtime.bigint() + skewNs;
    },
  }));

  await loop.run();

  // What the game ended with first (no second look, the first look's word), then that the clock jump is what did it.
  const final = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(logs.filter((row) => row.event === 'training-annotation-held').length, 1, 'one look, and no second one');
  assert.ok(final.reviewWaiver.failedSteps.includes('annotations:MACHINE_ROW_UNPUBLISHED'), JSON.stringify(final.reviewWaiver));
  assert.ok(final.notices.includes('training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)'),
    `the game says what it held back: ${JSON.stringify(final.notices)}`);
  assert.deepEqual(publisher.entries().filter((row) => row.kind === 'annotation'), [], 'no annotation went ahead of its row');
  assert.ok(skewNs > 0n, 'the settlement\'s first publish was answered, and the time ran out after it');
});

test('#478 a relay state that cannot be read holds the final flush as it is told, and no settlement is made on its account', { timeout: 120_000 }, async (t) => {
  // The waiver's 'training' step publishes the row, and the publisher refuses it as it garbles the relay's saved state. The
  // 'annotations' step then cannot judge whether the relay keeps the row. It is not known to be missing, so no publish is
  // made on its account (the settlement is for a row known to be missing); nothing goes, and the game says why.
  const entriesAtLook = [];
  const { gameDir, publisher, logs, loop } = await waiverWithOwedRow(t, ({ publisher, logs }) => ({
    log: (record) => {
      logs.push(record);
      if (record.event === 'training-annotation-held') entriesAtLook.push(publisher.entries().length);
    },
  }), { garbleSnapshotOnFailure: true });

  await loop.run();

  const final = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(final.phase, 'done');
  assert.deepEqual(final.reviewWaiver.failedSteps.filter((step) => /^(training-attempt|game-over-view|coach-queue):/.test(step)), [],
    'the steps before the one that left the relay\'s state unreadable were not affected by it');
  assert.deepEqual(logs.filter((row) => row.event === 'training-annotation-held').map(({ reason, rows }) => ({ reason, rows })),
    [{ reason: 'RELAY_STATE_UNREADABLE', rows: 0 }], 'one look, held for what it could not read');
  assert.ok(final.reviewWaiver.failedSteps.includes('annotations:RELAY_STATE_UNREADABLE'), JSON.stringify(final.reviewWaiver));
  assert.ok(final.reviewWaiver.leftovers.includes('annotation-queue:1'), JSON.stringify(final.reviewWaiver));
  assert.ok(final.notices.includes('training annotation publish held: RELAY_STATE_UNREADABLE'), JSON.stringify(final.notices));
  assert.equal(publisher.entries().length, entriesAtLook[0], 'nothing was published after the look: no settlement');
  assert.deepEqual(publisher.entries().filter((row) => row.kind === 'annotation'), [], 'and no annotation went');
});

test('#478 a stop requested after the final flush\'s first look ends it there: the settlement starts no publisher', { timeout: 120_000 }, async (t) => {
  // The first look holds the annotation and says so; the stop is requested at that very moment. The settlement is a
  // machine publish, and a loop that has been told to stop starts no publisher for it.
  let stop = null;
  const entriesAtLook = [];
  // Every publisher the loop starts, whether or not it lives to record an answer.
  const started = [];
  const startedAtLook = [];
  const { publisher, logs, loop } = await waiverWithOwedRow(t, ({ publisher, logs }) => ({
    onPublishInvoke: (args) => started.push(args),
    log: (record) => {
      logs.push(record);
      if (record.event === 'training-annotation-held') {
        entriesAtLook.push(publisher.entries().length);
        startedAtLook.push(started.length);
        stop?.();
      }
    },
  }));
  stop = () => { loop.requestStop().catch(() => {}); };

  await loop.run().catch(() => {});

  assert.deepEqual(logs.filter((row) => row.event === 'training-annotation-held').map(({ reason, rows }) => ({ reason, rows })),
    [{ reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1 }], 'one look, held for the row the relay lacks');
  assert.equal(entriesAtLook.length, 1);
  assert.equal(started.length, startedAtLook[0], 'no publisher was started after the stop request: a settlement would have been one');
  assert.equal(publisher.entries().length, entriesAtLook[0], 'nothing was published after the stop request: no settlement');
  assert.deepEqual(publisher.entries().filter((row) => row.kind === 'annotation'), [], 'and no annotation went');
});

test('#478 time left after the result-wait cutoff is time for the final flush: its settlement and second look are not cut short by the cutoff', { timeout: 120_000 }, async (t) => {
  // The result-wait cutoff ends the wait for training work and admits no new training work; the finalization's deadline,
  // later, ends publishing. The final flush's settlement is publishing, so it belongs to the time between the two. The
  // cutoff is placed late in a long budget, a hundred seconds before the deadline, and the clock jumps to just past it
  // once the first look has held the annotation. The machine publisher refuses every publish until that moment (however
  // many the steps before the flush made), and takes the row after it: the settlement's publish is the first it takes.
  let installed = null;
  let jumped = null;
  let skewNs = 0n;
  const answersOf = (publisher) => publisher.entries().map((row) => `${row.kind}:${row.answer}`);
  const { gameDir, publisher, logs, loop } = await waiverWithOwedRow(t, ({ publisher, logs }) => ({
    // The cutoff falls 900 s into a 1000 s budget: this test's own timeout ends the run long before real time gets there,
    // so only the clock the test injects below puts the finalization between the cutoff and the deadline.
    finalizeBudgetMs: 1_000_000,
    finalizeCutoffLeadMs: 100_000,
    onFinalizationDeadline: (marks) => { installed = marks; },
    monotonicNs: () => process.hrtime.bigint() + skewNs,
    log: (record) => {
      logs.push(record);
      if (jumped === null && record.event === 'training-annotation-held' && installed !== null) {
        publisher.release();
        const now = process.hrtime.bigint();
        const target = installed.resultWaitCutoffNs + 5_000_000_000n;
        skewNs = target > now ? target - now : 0n;
        jumped = { cutoffNs: installed.resultWaitCutoffNs, deadlineNs: installed.deadlineNs, atNs: now + skewNs };
      }
    },
  }));

  await loop.run();

  assert.ok(jumped, `the first look held the annotation, and the clock then stood past the cutoff: ${JSON.stringify({
    cutoffInstalled: installed !== null, events: logs.map((row) => row.event), answers: answersOf(publisher),
  })}`);
  assert.ok(jumped.atNs >= jumped.cutoffNs && jumped.atNs < jumped.deadlineNs, 'between the result-wait cutoff and the deadline');
  const final = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(final.phase, 'done');
  assert.deepEqual(logs.filter((row) => row.event === 'training-annotation-held').map(({ reason, rows }) => ({ reason, rows })),
    [{ reason: 'MACHINE_ROW_UNPUBLISHED', rows: 1 }], 'the first look held, the second did not');
  const answers = answersOf(publisher);
  assert.deepEqual(answers.slice(-2), ['machine:ok', 'annotation:ok'], `the row went in the settlement, and its annotation after it: ${answers.join(' ')}`);
  assert.ok(answers.length > 2 && answers.slice(0, -2).every((answer) => answer === 'machine:LOCK_TIMEOUT'),
    `every publish before the settlement was refused, and there was one: ${answers.join(' ')}`);
  assert.equal(final.reviewWaiver.failedSteps.some((step) => step.startsWith('annotations:')), false, JSON.stringify(final.reviewWaiver));
  assert.equal(final.notices.some((text) => text.includes('training annotation publish held')), false, JSON.stringify(final.notices));
  const relay = readJson(path.join(gameDir, 'ui-snapshot.json'));
  assert.equal(relay.training.length, 1);
  assert.ok(JSON.stringify(relay.trainingAnnotations ?? {}).includes(relay.training[0].evaluationId), 'the relay holds the row and its annotation');
});

// The waiver's final flush with two annotations that travel one at a time (as after a refusal of a body they shared),
// behind a row the publisher refuses until the first look has held both. `onQueued` hears how many are still queued each
// time the loop reads its clock once the row can go: the flush reads it before every envelope. `onPublish` hears the
// same just before each publisher starts.
async function waiverWithTwoEnvelopes(t, { onQueued = () => {}, onPublish = () => {} }, publisherOptions = {}) {
  let gameDir = null;
  let skewNs = 0n;
  let held = false;
  let stop = null;
  const expire = () => { skewNs = 3_600_000_000_000n; };
  const queued = () => Object.keys(createTrainingControl().loadAuthority(gameDir)?.annotationQueue ?? {}).length;
  const setup = await waiverWithOwedRow(t, ({ publisher, logs }) => ({
    monotonicNs: () => {
      if (held) onQueued(queued(), { stop, expire, gameDir });
      return process.hrtime.bigint() + skewNs;
    },
    onPublishInvoke: (args) => { if (held) onPublish(queued(), { expire, args }); },
    log: (record) => {
      logs.push(record);
      if (record.event === 'training-annotation-held' && !held) { publisher.release(); held = true; }
    },
  }), publisherOptions);
  gameDir = setup.gameDir;
  stop = () => { setup.loop.requestStop().catch(() => {}); };
  const { tc } = setup;
  const state = readJson(path.join(gameDir, 'loop-state.json'));
  const { gameEpoch } = tc.loadAuthority(gameDir);
  const second = cannedEvaluation('d-1-preflop-90', gameEpoch);
  await tc.acceptEvaluations(gameDir, { gameEpoch, owner: state.ownerSessionId, handNo: 1, evaluations: [second] });
  assert.equal((await tc.sealAnnotation(gameDir, second.evaluationId, 'explanation', VALID_EXPLAIN)).ok, true);
  const file = path.join(gameDir, 'training', '.training-authority.json');
  const auth = readJson(file);
  for (const fields of Object.values(auth.annotationQueue)) fields.explanation.solo = true;
  fs.writeFileSync(file, JSON.stringify(auth));
  assert.equal(queued(), 2);
  const sent = () => setup.publisher.entries().filter((row) => row.kind === 'annotation').map((row) => [row.ids.length, row.answer]);
  const notices = () => (readJson(path.join(gameDir, 'loop-state.json')).notices ?? []).filter((text) => text.includes('publish held'));
  return { ...setup, queued, sent, notices, stop };
}

test('#504 a stop requested while the final flush is sending starts no publisher for the next envelope, and what is left is said', { timeout: 120_000 }, async (t) => {
  let stopped = false;
  let startedAfterStop = 0;
  const { loop, logs, sent, queued, notices } = await waiverWithTwoEnvelopes(t, {
    onQueued: (left, { stop }) => { if (left === 1 && !stopped) { stopped = true; stop(); } },
    onPublish: () => { if (stopped) startedAfterStop += 1; },
  });
  await loop.run().catch(() => {});
  assert.equal(stopped, true, 'the stop came once the first envelope was marked');
  assert.equal(startedAfterStop, 0, 'whether or not it would have lived to record an answer');
  assert.deepEqual(logs.filter((record) => record.event === 'training-annotation-publish-error'), [], 'it ended between two envelopes, not in one');
  assert.deepEqual(sent(), [[1, 'ok']]);
  assert.equal(queued(), 1);
  assert.deepEqual(notices(), ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)']);
});

test('#504 a stop requested as the final flush hears that another publisher holds the lock starts no second try of that envelope', { timeout: 120_000 }, async (t) => {
  // The loop parses the answer of a publisher that has exited: the stop comes there, before anything is decided on it.
  let annotating = false;
  let stopped = false;
  let startedAfterStop = 0;
  const { loop, sent, queued, notices, stop } = await waiverWithTwoEnvelopes(t, {
    onPublish: (left, { args }) => {
      if (stopped) startedAfterStop += 1;
      annotating = args.some((arg) => path.basename(arg).startsWith('.publish-envelope-annotation.'));
    },
  }, { failAnnotationTimes: 1 });
  const parse = JSON.parse;
  t.mock.method(JSON, 'parse', (...args) => {
    const value = parse(...args);
    if (!stopped && annotating && value?.ok === false && value.code === 'LOCK_TIMEOUT') { stopped = true; stop(); }
    return value;
  });
  await loop.run().catch(() => {});
  assert.equal(stopped, true, 'the stop came with the refusal');
  assert.equal(startedAfterStop, 0);
  assert.deepEqual(sent(), [[1, 'LOCK_TIMEOUT']]);
  assert.equal(queued(), 2);
  assert.deepEqual(notices(), ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (2)']);
});

test('#504 a final flush whose time runs out just after its last envelope was marked says nothing stayed behind', { timeout: 120_000 }, async (t) => {
  let expired = false;
  const { gameDir, loop, sent, queued, notices } = await waiverWithTwoEnvelopes(t, {
    onQueued: (left, { expire }) => { if (left === 0 && !expired) { expired = true; expire(); } },
  });
  await loop.run();
  assert.equal(expired, true, 'the time was gone before the flush asked again');
  assert.deepEqual(sent(), [[1, 'ok'], [1, 'ok']]);
  assert.equal(queued(), 0);
  assert.deepEqual(notices(), []);
  const waiver = readJson(path.join(gameDir, 'loop-state.json')).reviewWaiver;
  assert.equal(waiver.failedSteps.some((step) => step.startsWith('annotations:')), false, JSON.stringify(waiver));
});

test('#504 a final flush whose time runs out as it publishes the last envelope says that one stayed behind, though its row had arrived', { timeout: 120_000 }, async (t) => {
  let expired = false;
  const { gameDir, loop, sent, queued, notices } = await waiverWithTwoEnvelopes(t, {
    onPublish: (left, { expire }) => { if (left === 1 && !expired) { expired = true; expire(); } },
  });
  await loop.run();
  assert.equal(expired, true, 'the time ran out after the flush had asked, before the publisher was started');
  assert.deepEqual(sent(), [[1, 'ok']]);
  assert.equal(queued(), 1);
  assert.deepEqual(notices(), ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (1)']);
  const waiver = readJson(path.join(gameDir, 'loop-state.json')).reviewWaiver;
  assert.ok(waiver.failedSteps.includes('annotations:FINALIZATION_DEADLINE_EXCEEDED'), JSON.stringify(waiver));
});

test('#504 a final flush cut short whose queue is gone does not take that for an empty one', { timeout: 120_000 }, async (t) => {
  let removed = false;
  const { loop, sent, notices } = await waiverWithTwoEnvelopes(t, {
    onQueued: (left, { expire, gameDir }) => {
      if (left !== 1 || removed) return;
      removed = true;
      fs.rmSync(path.join(gameDir, 'training', '.training-authority.json'));
      expire();
    },
  });
  await loop.run().catch(() => {});
  assert.equal(removed, true, 'the queue went once the first envelope was marked');
  assert.deepEqual(sent(), [[1, 'ok']]);
  assert.deepEqual(notices(), ['training annotation publish held: MACHINE_ROW_UNPUBLISHED (2)'], 'the first look\'s count stands');
});

test('#478 when the finalization\'s time is already gone at the final flush\'s first look, the flush looks at nothing, holds nothing and sends nothing', { timeout: 120_000 }, async (t) => {
  // The waiver's 'training' step publishes the row (refused); the clock then jumps past the finalization's deadline, so
  // the 'annotations' step starts with no time left. The flush's stop test asks the deadline first: it ends the flush
  // before the authority is read, a hold is looked for or an envelope is built. The annotation stays queued, unsaid.
  let skewNs = 0n;
  const { gameDir, publisher, logs, loop } = await waiverWithOwedRow(t, ({ logs }) => ({
    monotonicNs: () => process.hrtime.bigint() + skewNs,
    log: (record) => {
      logs.push(record);
      if (skewNs === 0n && record.event === 'review-waived-step-error' && record.step === 'training') skewNs = 3_600_000_000_000n;
    },
  }));

  await loop.run();

  assert.ok(skewNs > 0n, 'the clock jumped once the \'training\' step had failed');
  const final = readJson(path.join(gameDir, 'loop-state.json'));
  assert.deepEqual(logs.filter((row) => row.event === 'training-annotation-held'), [], 'no look was taken: the time was gone before it');
  assert.equal(final.reviewWaiver.failedSteps.some((step) => step.startsWith('annotations:')), false, JSON.stringify(final.reviewWaiver));
  assert.equal(final.notices.some((text) => text.includes('training annotation publish held')), false, JSON.stringify(final.notices));
  assert.deepEqual(publisher.entries().filter((row) => row.kind === 'annotation'), [], 'and no annotation went');
  assert.ok(final.reviewWaiver.leftovers.includes('annotation-queue:1'), JSON.stringify(final.reviewWaiver));
});

test('#478 an authority that cannot be read when the final flush asks holds the annotation, as the loop is wired to', { timeout: 120_000 }, async (t) => {
  // The pass's one read of the authority fails (a file another process has just replaced); a read a moment later would
  // succeed. Nothing may go on that read's account: the flush holds, and the game says why.
  const { gameDir, publisher, logs, loop } = await waiverWithOwedRow(t);
  const failure = failPassAuthorityReadOnce(t, gameDir);

  await loop.run();

  const final = readJson(path.join(gameDir, 'loop-state.json'));
  assert.equal(failure.injected, 1, 'the pass\'s read of the authority failed once');
  assert.deepEqual(logs.filter((row) => row.event === 'training-annotation-held').map(({ reason, rows }) => ({ reason, rows })),
    [{ reason: 'AUTHORITY_UNREADABLE', rows: 0 }], 'one look, held for what it could not read');
  assert.ok(final.reviewWaiver.failedSteps.includes('annotations:AUTHORITY_UNREADABLE'), JSON.stringify(final.reviewWaiver));
  assert.ok(final.notices.includes('training annotation publish held: AUTHORITY_UNREADABLE'), JSON.stringify(final.notices));
  assert.deepEqual(publisher.entries().filter((row) => row.kind === 'annotation'), [], 'no annotation went ahead of its row');
});

test('coach settle and training settle share result-wait cutoff without REVIEW_GATE_CLOSED', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const logs = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      finalizeBudgetMs: process.platform === 'win32' ? 25_000 : 8_000,
      finalizeCutoffLeadMs: process.platform === 'win32' ? 8_000 : 3_000,
      log: (record) => logs.push(record),
      training: {
        evaluate: makeEvaluate({ delayMs: 200 }),
        explain: makeExplain({ delayMs: 200 }),
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 1,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(loop, gameDir, {
    until: (state) => state.phase === 'done' || Boolean(state.halt),
  });
  const finished = await running;
  assert.equal(finished.phase, 'done');
  assert.notEqual(finished.halt?.code, 'REVIEW_GATE_CLOSED');
  const settleEvents = logs.filter((row) => row.event === 'training-settle-start' || row.event === 'finalize-coach-settled');
  assert.ok(settleEvents.length >= 1);
});

test('evaluator fail records pending; resume retries to evaluated', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      training: {
        evaluate: makeEvaluate({ failTimes: 99 }),
        explain: makeExplain(),
      },
    },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 2,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(first, gameDir, {
    until: (state) => state.handNo >= 1 && readJson(path.join(gameDir, 'state.json')).lastHand?.handNo === 1,
  });
  await waitFor(() => {
    const auth = createTrainingControl().loadAuthority(gameDir);
    return auth && Object.keys(auth.pending ?? {}).length > 0;
  }, 'pending was not recorded', 40_000);
  await first.requestStop().catch(() => {});
  await running.catch(() => {});

  const resumeLogs = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      log: (record) => resumeLogs.push(record),
      training: {
        evaluate: makeEvaluate(),
        explain: makeExplain(),
      },
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  const resumedState = await resumed.resume();
  const resumedAuthority = createTrainingControl().loadAuthority(gameDir);
  assert.equal(resumedAuthority.ownerSessionId, resumedState.ownerSessionId);
  const ownerTransferAt = resumeLogs.findIndex((row) => row.event === 'training-owner-transferred');
  const reconcileAt = resumeLogs.findIndex((row) => row.event === 'training-reconcile-registered');
  assert.notEqual(ownerTransferAt, -1, 'no-store resume did not transfer training owner');
  assert.equal(ownerTransferAt < reconcileAt, true, 'no-store reconcile started before owner transfer');
  startRun(resumed);
  await waitFor(() => {
    const auth = createTrainingControl().loadAuthority(gameDir);
    const item = Object.values(auth?.items ?? {})[0];
    return item?.status === 'evaluated' || item?.status === 'published' ? item : null;
  }, 'resume did not promote pending to evaluated', 15_000);
  await resumed.requestStop().catch(() => {});
});

test('server respawn restores training and republish is a no-op', { timeout: 20_000 }, async () => {
  const dir = tmpGame();
  const token = 'tok-restore';
  const gameEpoch = gameEpochOf(token);
  const evaluation = cannedEvaluation('d-1-preflop-0', gameEpoch);
  // #292: a game directory always has its roster. Without one, an engine state the relay cannot
  // read (this one is partial) is no evidence of a session without participants.
  fs.writeFileSync(path.join(dir, 'players.json'), JSON.stringify([
    { playerId: 'user', kind: 'human' }, { playerId: 'p1', kind: 'ai' },
  ]));
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({
    sessionToken: token,
    lastHand: {
      handNo: 1,
      decisions: [{
        schemaVersion: 1,
        decisionId: 'd-1-preflop-0',
        actorId: 'user',
        street: 'preflop',
        position: 'BTN',
        holeCards: ['Ah', 'Ad'],
        blinds: [50, 100],
        effectiveStack: 10000,
        publicSeats: [],
        priorActions: [],
        chosenAction: { action: 'fold' },
        forced: false,
      }],
    },
  }));
  const started = await startServer({ gameDir: dir, port: 0, token });
  try {
    let publishes = 0;
    const publish = async () => {
      publishes += 1;
      const envelope = pipeline.unpublishedEnvelope(dir, { gameEpoch });
      if (!envelope) return;
      const file = pipeline.writeTrainingEnvelope(dir, envelope);
      const { execFile } = await import('node:child_process');
      const { promisify } = await import('node:util');
      const execFileAsync = promisify(execFile);
      await execFileAsync(process.execPath, [
        path.join(ROOT, 'tools/publish.js'),
        '--from', file,
        '--game-dir', dir,
      ], { encoding: 'utf8', timeout: 10_000 });
      const tc = createTrainingControl();
      for (const item of envelope.training) {
        await tc.markPublished(dir, item.evaluationId, item.payloadSha256);
      }
    };
    await pipeline.runHandPipeline({
      sessionDir: dir,
      handNo: 1,
      gameEpoch,
      owner: 'owner-1',
      evaluate: () => handleOf({ ok: true, evaluations: [evaluation] }),
      publish,
    });
    assert.equal(publishes >= 1, true);
    const firstSnap = await (await fetch(`http://127.0.0.1:${started.port}/api/snapshot?token=${token}`)).json();
    assert.equal(firstSnap.training.length, 1);
  } finally {
    await started.close();
  }
  const restarted = await startServer({ gameDir: dir, port: 0, token });
  try {
    const snap = await (await fetch(`http://127.0.0.1:${restarted.port}/api/snapshot?token=${token}`)).json();
    assert.equal(snap.training.length, 1);
    const envelope = pipeline.unpublishedEnvelope(dir, { gameEpoch });
    assert.equal(envelope, null);
  } finally {
    await restarted.close();
  }
});

test('unfinished explanation is sealed unavailable and published after cutoff', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const publishes = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      finalizeBudgetMs: 6_000,
      finalizeCutoffLeadMs: 2_000,
      onPublishInvoke: (args) => publishes.push({ envelope: envelopeFromPublishArgs(args) }),
      training: {
        evaluate: makeEvaluate(),
        explain: makeExplain({ delayMs: 30_000 }),
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 1,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(loop, gameDir, {
    until: (state) => state.phase === 'done' || Boolean(state.halt),
  });
  const finished = await running;
  assert.equal(finished.phase, 'done');
  const item = await waitFor(() => {
    const auth = createTrainingControl().loadAuthority(gameDir);
    return Object.values(auth?.items ?? {})[0] ?? null;
  }, 'unfinished explanation had no training item');
  assert.equal(item.annotations.explanation.status, 'unavailable');
  // #303: the explainer the cutoff ended is not a finished failure: the cutoff seal, not explain-failed.
  assert.equal(item.annotations.explanation.sealReason, 'cutoff');
  // exploit annotation(P1-5)이 같은 봉투에 먼저 실릴 수 있으므로 인덱스가 아니라
  // field로 찾는다. 단언 대상은 그대로 "미완 해설이 unavailable로 게시된다"이다.
  const annPub = publishes.find((row) => row.envelope?.trainingAnnotations
    ?.some((entry) => entry.field === 'explanation' && entry.status === 'unavailable'));
  assert.ok(annPub);
  const review = fs.readFileSync(path.join(gameDir, 'review.md'), 'utf8');
  assert.match(review, /pending|미완|0/);
});

test('cutoff-marker write failure stops finalization before late ready seal', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const coachCalls = [];
  let releaseExplain;
  const explainGate = new Promise((resolve) => { releaseExplain = resolve; });
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      finalizeBudgetMs: 6_000,
      finalizeCutoffLeadMs: 2_000,
      onCoachInvoke: (args) => coachCalls.push(args[0]),
      training: {
        evaluate: makeEvaluate(),
        explain: () => ({
          promise: explainGate.then(() => VALID_EXPLAIN),
          async terminate() {
            return { confirmed: false };
          },
        }),
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 1,
    opponentRuntime: 'policy',
  });
  fs.mkdirSync(path.join(gameDir, 'training', '.cutoff'), { recursive: true });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(loop, gameDir, {
    until: (state) => Boolean(state.halt) || state.phase === 'done',
  });
  const finished = await running.catch((error) => error);
  const loopState = readJson(path.join(gameDir, 'loop-state.json'));
  const haltCode = finished?.code ?? loopState.halt?.code;
  assert.equal(haltCode, 'FINALIZATION_ABORTED');
  assert.notEqual(haltCode, 'REVIEW_GATE_CLOSED');
  assert.equal(coachCalls.includes('finalize-cutoff'), false, 'finalize-cutoff ran after marker write failure');
  assert.notEqual(loopState.phase, 'done');
  releaseExplain();
  const item = await waitFor(() => {
    const auth = createTrainingControl().loadAuthority(gameDir);
    return Object.values(auth?.items ?? {})[0] ?? null;
  }, 'training item missing after marker write failure');
  await new Promise((resolve) => setTimeout(resolve, 200));
  const sealed = createTrainingControl().loadAuthority(gameDir)?.items?.[item.evaluationId];
  const explanationStatus = sealed?.annotations?.explanation?.status;
  assert.equal(explanationStatus === undefined || explanationStatus === 'ready', true);
  assert.notEqual(explanationStatus, 'unavailable');
  const cutoff = path.join(gameDir, 'training', '.cutoff');
  assert.equal(fs.existsSync(cutoff) && fs.lstatSync(cutoff).isFile(), false);
});

test('cutoff-marker write failure still fail-closed when terminate throws', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const coachCalls = [];
  let releaseExplain;
  const explainGate = new Promise((resolve) => { releaseExplain = resolve; });
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      finalizeBudgetMs: 6_000,
      finalizeCutoffLeadMs: 2_000,
      onCoachInvoke: (args) => coachCalls.push(args[0]),
      training: {
        evaluate: makeEvaluate(),
        explain: () => ({
          promise: explainGate.then(() => VALID_EXPLAIN),
          async terminate() {
            const error = new Error('terminate failed');
            error.code = 'TERMINATE_FAILED';
            throw error;
          },
        }),
      },
    },
  });
  t.after(() => {
    releaseExplain();
    return loop.requestStop().catch(() => {});
  });
  await loop.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 1,
    opponentRuntime: 'policy',
  });
  fs.mkdirSync(path.join(gameDir, 'training', '.cutoff'), { recursive: true });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(loop, gameDir, {
    until: (state) => Boolean(state.halt) || state.phase === 'done',
  });
  const finished = await running.catch((error) => error);
  const loopState = readJson(path.join(gameDir, 'loop-state.json'));
  const haltCode = finished?.code ?? loopState.halt?.code;
  assert.equal(haltCode, 'FINALIZATION_ABORTED');
  assert.equal(coachCalls.includes('finalize-cutoff'), false, 'finalize-cutoff ran after terminate throw');
  assert.notEqual(loopState.phase, 'done');
  releaseExplain();
  await new Promise((resolve) => setTimeout(resolve, 200));
  const auth = createTrainingControl().loadAuthority(gameDir);
  const item = Object.values(auth?.items ?? {})[0];
  const explanationStatus = item?.annotations?.explanation?.status;
  assert.equal(explanationStatus === undefined || explanationStatus === 'ready', true);
  assert.notEqual(explanationStatus, 'unavailable');
  const cutoff = path.join(gameDir, 'training', '.cutoff');
  assert.equal(fs.existsSync(cutoff) && fs.lstatSync(cutoff).isFile(), false);
});

test('unconfirmed training child terminate fails closed', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      finalizeBudgetMs: 6_000,
      finalizeCutoffLeadMs: 2_000,
      training: {
        evaluate: makeEvaluate(),
        explain: makeExplain({ delayMs: 30_000, terminateResult: { confirmed: false } }),
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 1,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(loop, gameDir, {
    until: (state) => Boolean(state.halt) || state.phase === 'done',
  });
  const finished = await running.catch((error) => error);
  const loopState = readJson(path.join(gameDir, 'loop-state.json'));
  const haltCode = finished?.code ?? loopState.halt?.code;
  assert.equal(haltCode, 'FINALIZATION_ABORTED');
  assert.notEqual(loopState.phase, 'done');
  assert.equal(loopState.finalization?.cutoff?.terminationConfirmed, false);
});

test('resume of a published last hand does not re-evaluate', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      training: {
        evaluate: makeEvaluate(),
        explain: makeExplain(),
      },
    },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({
    ai: 1,
    mode: 'cash-training',
    stackBb: 100,
    blinds: '50/100',
    hands: 2,
    opponentRuntime: 'policy',
  });
  putUserOnTheButton(gameDir);
  const { running } = await playUntil(first, gameDir, {
    until: () => {
      const auth = createTrainingControl().loadAuthority(gameDir);
      const items = Object.values(auth?.items ?? {});
      if (!items.length) return false;
      const handNo = items[0].handNo;
      const handItems = items.filter((item) => item.handNo === handNo);
      let snaps = [];
      try { snaps = userDecisions(gameDir, handNo); } catch { /* archive may lag */ }
      if (snaps.length && handItems.length < snaps.length) return false;
      return handItems.every((item) => (
        (item.status === 'published' || item.status === 'evaluated')
        && (item.annotations?.explanation?.status === 'ready'
          || item.annotations?.explanation?.status === 'unavailable')
      ));
    },
  });
  await first.requestStop().catch(() => {});
  await running.catch(() => {});
  const publishedHandNo = Object.values(createTrainingControl().loadAuthority(gameDir)?.items ?? {})[0]?.handNo;
  const resumeCalls = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0,
      waitMs: 40,
      opponentRuntime: 'policy',
      trainingEnabled: true,
      training: {
        evaluate: makeEvaluate({ calls: resumeCalls }),
        explain: makeExplain(),
      },
    },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  await new Promise((resolve) => setTimeout(resolve, 800));
  const reevals = resumeCalls.filter((row) => row.handNo === publishedHandNo);
  assert.equal(
    reevals.length,
    0,
    `published last hand ${publishedHandNo} was re-evaluated (${JSON.stringify(resumeCalls)})`,
  );
  await resumed.requestStop().catch(() => {});
});


test('async scheduling fixture uses verified reference while unverified source remains rejected', () => {
  const value = cannedEvaluation('d-1-preflop-0', 'ab'.repeat(32));
  assert.equal(validateExplanation(value, VALID_EXPLAIN).ok, true);
  const { contentSha256, ...legacySource } = value.source;
  assert.match(contentSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(validateExplanation({ ...value, source: legacySource }, VALID_EXPLAIN),
    { ok: false, code: 'REFERENCE_SOURCE_UNVERIFIED' });
});

// R1 (design §11.2): a pause closes the training gate before its control write.
// Work already running finishes; nothing new starts until play resumes or the
// game finalizes, and the held-back hands are registered again then.
const explanationOf = (gameDir, item) => createTrainingControl().loadAuthority(gameDir)
  ?.items?.[item.evaluationId]?.annotations?.explanation ?? null;
const authorityItems = (gameDir) => Object.values(createTrainingControl().loadAuthority(gameDir)?.items ?? {});

// #648: what a solve that never became an item leaves behind, for the failure's message.
// Codes and counts only: loop.log and loop-state.json hold the session token.
function solveDiagnostics(gameDir, solveCalls, runError = null) {
  const attempt = (read) => { try { return read(); } catch (error) { return `unreadable: ${error.code ?? error.message}`; } };
  return JSON.stringify({
    solveCalls,
    runError,
    pending: attempt(() => createTrainingControl().loadAuthority(gameDir)?.pending ?? null),
    solveTasks: attempt(() => Object.keys(createTrainingControl().loadAuthority(gameDir)?.solveTasks ?? {})),
    halt: attempt(() => readJson(path.join(gameDir, 'loop-state.json')).halt?.code ?? null),
    deferred: attempt(() => readJson(path.join(gameDir, 'loop-state.json')).trainingDeferredHands ?? null),
    log: attempt(() => fs.readFileSync(path.join(gameDir, 'loop.log'), 'utf8').trim().split('\n').slice(-12)
      .map((line) => attempt(() => { const { event, code, causeCode } = JSON.parse(line); return [event, code, causeCode].filter(Boolean).join(':'); }))),
  });
}

test('R1: a pause lets only the running explanation finish; hands waiting on the lock explain after resume', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1,
      training: {
        evaluate: makeEvaluate(),
        explain: (evaluation) => {
          explainCalls.push(evaluation.handNo);
          return handleOf(VALID_EXPLAIN, { gate: explainCalls.length === 1 ? gate : null });
        },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 5, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  // Hand 1's explanation holds the lock; hand 2's pipeline is accepted and queued behind it.
  await playUntil(loop, gameDir, {
    until: () => new Set(authorityItems(gameDir).map((item) => item.handNo)).size >= 2,
    timeoutMs: 40_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(explainCalls.length, 1, 'only the first explanation is running');
  const pausing = loop.pause();
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  assert.deepEqual(await pausing, { state: 'paused' });
  assert.equal(explainCalls.length, 1, 'no explanation started after the pause request');
  const first = authorityItems(gameDir).find((item) => item.handNo === explainCalls[0]);
  assert.equal(explanationOf(gameDir, first)?.status, 'ready', 'the running explanation completed');
  const held = authorityItems(gameDir).filter((item) => item.handNo !== explainCalls[0]);
  assert.ok(held.length > 0 && held.every((item) => explanationOf(gameDir, item) === null));
  assert.ok(readJson(path.join(gameDir, 'loop-state.json')).trainingDeferredHands?.length > 0,
    'held-back hands are recorded for a restart');
  const frozen = ['loop-state.json', path.join('.training', 'authority.json')]
    .filter((file) => fs.existsSync(path.join(gameDir, file)))
    .map((file) => [file, fs.readFileSync(path.join(gameDir, file), 'utf8')]);
  await new Promise((resolve) => setTimeout(resolve, 500));
  for (const [file, bytes] of frozen) assert.equal(fs.readFileSync(path.join(gameDir, file), 'utf8'), bytes, `${file} changed while paused`);
  assert.equal(explainCalls.length, 1);

  await loop.resumePlay();
  await waitFor(() => held.every((item) => explanationOf(gameDir, item)?.status === 'ready'),
    'held-back explanations did not run after resume', 20_000);
  await waitFor(() => readJson(path.join(gameDir, 'loop-state.json')).trainingDeferredHands === undefined,
    'the deferred record was not cleared once the hands ran through');
  await loop.requestStop().catch(() => {});
});

test('R1: a solve found while the pause write is in flight waits for resume and runs once', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const evaluateCalls = [];
  const solveCalls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1,
      solverAdapterId: 'fixture-solver',
      training: {
        // Every decision is deferred to a solve; the first evaluation is held.
        evaluate: (sessionDir, handNo) => {
          evaluateCalls.push(handNo);
          return handleOf(() => ({ ok: true, evaluations: [], pendingSolve: userDecisions(sessionDir, handNo).map((snap) => snap.decisionId) }),
            { gate: evaluateCalls.length === 1 ? gate : null, delayMs: 20 });
        },
        solve: (task) => { solveCalls.push(task.decisionId); return handleOf({ ok: false, code: 'SOLVE_FAILED' }); },
        explain: makeExplain(),
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 5, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  await playUntil(loop, gameDir, { until: () => evaluateCalls.length >= 1, timeoutMs: 40_000 });
  const pausing = loop.pause();
  await new Promise((resolve) => setTimeout(resolve, 150));
  release();
  assert.deepEqual(await pausing, { state: 'paused' });
  const pending = Object.keys(createTrainingControl().loadAuthority(gameDir)?.pending ?? {});
  assert.ok(pending.length > 0, 'the evaluation that was running recorded its solve as pending');
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(solveCalls, [], 'no solve starts after the pause request');

  await loop.resumePlay();
  await waitFor(() => pending.every((id) => solveCalls.includes(id)), 'the held solve did not run after resume', 20_000);
  await new Promise((resolve) => setTimeout(resolve, 400));
  for (const id of pending) assert.equal(solveCalls.filter((call) => call === id).length, 1, `solve ${id} ran more than once`);
  await loop.requestStop().catch(() => {});
});

test('R1: a restart registers the hands a pause held back, and nothing else', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: { evaluate: makeEvaluate(), explain: makeExplain({ gate }) } },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 8, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  // Every explanation is held until the stop ends it, so nothing is sealed (#303: a
  // failure would be). Wait for two hands with a decision that are both before the
  // last completed hand.
  const itemHands = () => [...new Set(authorityItems(gameDir).map((item) => item.handNo))].sort((a, b) => a - b);
  const lastHandNo = () => readJson(path.join(gameDir, 'state.json')).lastHand?.handNo ?? 0;
  await playUntil(first, gameDir, {
    until: () => { const hands = itemHands(); return hands.length >= 2 && lastHandNo() > hands[1]; },
    timeoutMs: 60_000,
  });
  await first.requestStop();
  // The first is recorded as held back by a pause; the second is neither held
  // back nor the last hand (which reconcile re-registers on its own).
  const [heldHand, otherHand] = itemHands();
  const items = authorityItems(gameDir);
  const held = items.filter((item) => item.handNo === heldHand);
  const other = items.filter((item) => item.handNo === otherHand);
  assert.ok(lastHandNo() > otherHand, JSON.stringify({ heldHand, otherHand, last: lastHandNo() }));
  assert.ok(held.length > 0 && other.length > 0, JSON.stringify({ held: held.length, other: other.length }));
  assert.ok([...held, ...other].every((item) => explanationOf(gameDir, item) === null), 'nothing was sealed before the restart');
  const loopPath = path.join(gameDir, 'loop-state.json');
  fs.writeFileSync(loopPath, JSON.stringify({ ...readJson(loopPath), trainingDeferredHands: [heldHand] }));
  const explained = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: { evaluate: makeEvaluate(), explain: (evaluation) => { explained.push(evaluation); return handleOf(VALID_EXPLAIN, { delayMs: 30 }); } } },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  await waitFor(() => held.every((item) => explanationOf(gameDir, item)?.status === 'ready'),
    'the held-back hand was not registered on restart', 20_000);
  const ids = explained.map((row) => row.evaluationId);
  assert.ok(other.every((item) => !ids.includes(item.evaluationId)), 'an unrecorded hand that is not the last is not registered by the restart');
  // The record is cleared only once the held-back hand's pipeline has run through.
  await waitFor(() => readJson(loopPath).trainingDeferredHands === undefined, 'the deferred record was not cleared after completion');
  await resumed.requestStop().catch(() => {});
});

test('R1: a paused recovery keeps what it finds queued until play resumes', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    // Held until the stop ends them: the explanations stay unsealed for the restart.
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1,
      training: { evaluate: makeEvaluate(), explain: makeExplain({ gate }) } },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 5, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  await playUntil(first, gameDir, {
    until: () => new Set(authorityItems(gameDir).map((item) => item.handNo)).size >= 2,
    timeoutMs: 40_000,
  });
  await first.requestStop();
  const hands = [...new Set(authorityItems(gameDir).map((item) => item.handNo))].sort((a, b) => a - b);
  const held = authorityItems(gameDir).filter((item) => item.handNo === hands[0]);
  assert.ok(held.length > 0 && held.every((item) => explanationOf(gameDir, item) === null), 'the held-back items are there and unsealed');
  const loopPath = path.join(gameDir, 'loop-state.json');
  fs.writeFileSync(loopPath, JSON.stringify({ ...readJson(loopPath), trainingDeferredHands: [hands[0]] }));
  const explained = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1, startPaused: true,
      training: { evaluate: makeEvaluate(), explain: (evaluation) => { explained.push(evaluation.handNo); return handleOf(VALID_EXPLAIN); } } },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  const running = resumed.run();
  running.catch(() => {});
  await waitFor(() => readJson(path.join(gameDir, '.session-control.json')).playState === 'paused', 'the recovered game did not park', 20_000);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.deepEqual(explained, [], 'nothing starts while the recovered game is paused');
  assert.ok(readJson(loopPath).trainingDeferredHands?.includes(hands[0]), 'the held-back hand stays recorded');
  await resumed.resumePlay();
  await waitFor(() => held.every((item) => explanationOf(gameDir, item)?.status === 'ready'),
    'the held-back hand did not run after resume', 20_000);
  await resumed.requestStop().catch(() => {});
});

test('R1: a held-back hand stays recorded until its re-registered pipeline finishes', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  let releaseFirst, releaseSecond;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  const second = new Promise((resolve) => { releaseSecond = resolve; });
  // #300: a timeout here left no trace of the stage it stopped in. Each stage is
  // stamped (monotonic ms, loop phase, play state, record, explain calls) and the
  // trail is printed when the test ends anywhere but its last line. Registered
  // before the gate release so the final stamp sees the state the test stopped in.
  const startedNs = process.hrtime.bigint();
  const checkpoints = [];
  const checkpoint = (stage) => {
    const optional = (file) => { try { return readJson(path.join(gameDir, file)); } catch { return null; } };
    const loopState = optional('loop-state.json');
    checkpoints.push({ stage, atMs: Number((process.hrtime.bigint() - startedNs) / 1_000_000n),
      phase: loopState?.phase ?? null, playState: optional('.session-control.json')?.playState ?? null,
      deferred: loopState?.trainingDeferredHands ?? null, explainCalls: [...explainCalls] });
  };
  t.after(() => {
    if (checkpoints.at(-1)?.stage === 'done') return;
    checkpoint('ended-early');
    console.log(`R1_HELD_BACK_DIAGNOSTIC ${JSON.stringify(checkpoints)}`);
  });
  t.after(() => { releaseFirst(); releaseSecond(); });
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1,
      training: {
        evaluate: makeEvaluate(),
        explain: (evaluation) => {
          explainCalls.push(evaluation.handNo);
          return handleOf(VALID_EXPLAIN, { gate: explainCalls.length === 1 ? first : second });
        },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  checkpoint('bootstrap');
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 5, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  checkpoint('play');
  await playUntil(loop, gameDir, {
    until: () => new Set(authorityItems(gameDir).map((item) => item.handNo)).size >= 2,
    timeoutMs: 40_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  checkpoint('pause');
  const pausing = loop.pause();
  await new Promise((resolve) => setTimeout(resolve, 150));
  releaseFirst();
  assert.deepEqual(await pausing, { state: 'paused' });
  checkpoint('paused');
  const loopPath = path.join(gameDir, 'loop-state.json');
  const recorded = readJson(loopPath).trainingDeferredHands;
  assert.ok(recorded?.length > 0);
  await loop.resumePlay();
  checkpoint('resumed');
  // The held-back explanation is now running (held on its gate) — a crash here
  // must still find the hand on restart.
  await waitFor(() => explainCalls.length >= 2, 'the held-back explanation did not start');
  assert.deepEqual(readJson(loopPath).trainingDeferredHands, recorded, 'the record outlives re-registration');
  checkpoint('stop');
  await loop.requestStop().catch(() => {});
  checkpoint('stopped');
  assert.ok(recorded.every((handNo) => readJson(loopPath).trainingDeferredHands?.includes(handNo)), 'stop leaves the record for the next start');
  checkpoint('done');
});

// #300: the test above hung in requestStop whenever a re-registered hand still had
// an explanation to start (a second item, or a second held-back hand at the explain
// lock): stop terminated the running explainer, the next one then started past the
// sweep, and stop waited on it. Two held-back hands make that state certain here.
test('R1: a stop starts no explanation for a re-registered hand still waiting at the explain lock', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  let releaseFirst, releaseLater;
  const first = new Promise((resolve) => { releaseFirst = resolve; });
  const later = new Promise((resolve) => { releaseLater = resolve; });
  t.after(() => { releaseFirst(); releaseLater(); });
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1,
      training: {
        evaluate: makeEvaluate(),
        explain: (evaluation) => {
          explainCalls.push(evaluation.handNo);
          return handleOf(VALID_EXPLAIN, { gate: explainCalls.length === 1 ? first : later });
        },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 8, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  // The first explanation holds the lock; two later hands queue behind it.
  await playUntil(loop, gameDir, {
    until: () => new Set(authorityItems(gameDir).map((item) => item.handNo)).size >= 3,
    timeoutMs: 60_000,
  });
  const pausing = loop.pause();
  await new Promise((resolve) => setTimeout(resolve, 150));
  releaseFirst();
  assert.deepEqual(await pausing, { state: 'paused' });
  const loopPath = path.join(gameDir, 'loop-state.json');
  const recorded = readJson(loopPath).trainingDeferredHands ?? [];
  assert.ok(recorded.length >= 2, `two held-back hands: ${JSON.stringify(recorded)}`);
  await loop.resumePlay();
  // One re-registered explanation runs (held on its gate); the other hand waits.
  await waitFor(() => explainCalls.length >= 2, 'a held-back explanation did not start');
  const atStop = [...explainCalls];
  const stopped = loop.requestStop().then(() => 'stopped', (error) => `rejected:${error.code ?? 'ERROR'}`);
  const outcome = await Promise.race([stopped, new Promise((resolve) => setTimeout(() => resolve('pending'), 10_000))]);
  assert.equal(outcome, 'stopped', `stop settles without waiting on a new explanation: ${JSON.stringify({ atStop, explainCalls })}`);
  assert.deepEqual(explainCalls, atStop, 'no explanation starts after the stop request');
  assert.ok(recorded.every((handNo) => readJson(loopPath).trainingDeferredHands?.includes(handNo)), 'stop leaves the record for the next start');
});

// #300: with no pause first, nothing has recorded the hands a stop keeps from
// explaining. They are already evaluated, so a restart's reconcile finds them only
// through the record (or as the last hand); the stop records them itself.
test('R1: a stop records the hands it keeps from explaining, and a restart explains them', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: {
        evaluate: makeEvaluate(),
        // Every explanation is held: the first holds the lock, later hands queue behind it.
        explain: (evaluation) => { explainCalls.push(evaluation.handNo); return handleOf(VALID_EXPLAIN, { gate }); },
      } },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 8, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  const itemHands = () => [...new Set(authorityItems(gameDir).map((item) => item.handNo))].sort((a, b) => a - b);
  await playUntil(first, gameDir, { until: () => itemHands().length >= 3, timeoutMs: 60_000 });
  const stopped = first.requestStop().then(() => 'stopped', (error) => `rejected:${error.code ?? 'ERROR'}`);
  const outcome = await Promise.race([stopped, new Promise((resolve) => setTimeout(() => resolve('pending'), 10_000))]);
  assert.equal(outcome, 'stopped', JSON.stringify({ explainCalls }));
  assert.ok(explainCalls.length <= 1, `no explanation but the first ever started: ${JSON.stringify(explainCalls)}`);
  // The last finished hand is registered on restart anyway; every other evaluated
  // hand (the one whose explanation the stop ended, and those queued behind it)
  // must be on the record.
  const lastHandNo = readJson(path.join(gameDir, 'state.json')).lastHand?.handNo ?? 0;
  const kept = itemHands().filter((handNo) => handNo !== lastHandNo);
  const loopPath = path.join(gameDir, 'loop-state.json');
  const recorded = readJson(loopPath).trainingDeferredHands ?? [];
  assert.ok(kept.length >= 2 && kept.every((handNo) => recorded.includes(handNo)), JSON.stringify({ kept, recorded, lastHandNo, explainCalls }));

  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: { evaluate: makeEvaluate(), explain: () => handleOf(VALID_EXPLAIN, { delayMs: 30 }) } },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  await waitFor(() => authorityItems(gameDir).filter((item) => kept.includes(item.handNo))
    .every((item) => explanationOf(gameDir, item)?.status === 'ready'), 'a hand the stop kept from explaining was not explained after restart', 20_000);
  await waitFor(() => readJson(loopPath).trainingDeferredHands === undefined, 'the record was not cleared once the hands ran through');
  await resumed.requestStop().catch(() => {});
});

// #303: a recorded hand re-runs only what no attempt finished for. The explanation that
// failed is sealed explain-failed and never called again; the one the stop ended is not a
// failure, stays unsealed, and the restart explains it.
test('#303 a restart of recorded hands explains what the stop ended and never repeats a failed explanation', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: {
        evaluate: makeEvaluate(),
        // The first explanation comes back empty; every later one is held until the stop ends it.
        explain: (evaluation) => {
          explainCalls.push(evaluation.evaluationId);
          return explainCalls.length === 1 ? handleOf('') : handleOf(VALID_EXPLAIN, { gate });
        },
      } },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 8, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  const itemHands = () => [...new Set(authorityItems(gameDir).map((item) => item.handNo))];
  await playUntil(first, gameDir, { until: () => explainCalls.length >= 2 && itemHands().length >= 3, timeoutMs: 60_000 });
  await first.requestStop();
  const [failedId, endedId] = explainCalls;
  const items = authorityItems(gameDir);
  const failed = items.find((item) => item.evaluationId === failedId);
  const ended = items.find((item) => item.evaluationId === endedId);
  assert.deepEqual([explanationOf(gameDir, failed)?.status, explanationOf(gameDir, failed)?.sealReason], ['unavailable', 'explain-failed']);
  assert.equal(explanationOf(gameDir, ended), null, 'an attempt the stop ended is not a failure');
  const loopPath = path.join(gameDir, 'loop-state.json');
  const recorded = readJson(loopPath).trainingDeferredHands ?? [];
  assert.ok(recorded.includes(ended.handNo), JSON.stringify({ recorded, ended: ended.handNo }));
  // The failed item's hand is on the record too, as when a pause held back a later item of it.
  fs.writeFileSync(loopPath, JSON.stringify({
    ...readJson(loopPath), trainingDeferredHands: [...new Set([...recorded, failed.handNo])].sort((a, b) => a - b),
  }));
  const explained = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: { evaluate: makeEvaluate(), explain: (evaluation) => { explained.push(evaluation.evaluationId); return handleOf(VALID_EXPLAIN, { delayMs: 30 }); } } },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  await waitFor(() => explanationOf(gameDir, ended)?.status === 'ready', 'the explanation the stop ended was not made after the restart', 20_000);
  await waitFor(() => readJson(loopPath).trainingDeferredHands === undefined, 'the record was not cleared once the hands ran through', 20_000);
  assert.equal(explained.includes(failedId), false, `a failed explanation was attempted again: ${JSON.stringify({ failedId, explained })}`);
  assert.equal(explanationOf(gameDir, failed)?.sealReason, 'explain-failed');
  await resumed.requestStop().catch(() => {});
});

// #303, the issue's own case: in one hand H, A's explanation failed and B was still to be explained
// (running, or queued at the explain lock) when the stop came. The stop records H itself; the
// restart explains B only.
test('#303 one hand: A failed, B was still to explain at the stop; the restart explains B only', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const first = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: {
        evaluate: makeEvaluate(),
        // A comes back empty; every later explanation is held until the stop ends it.
        explain: (evaluation) => {
          explainCalls.push(evaluation);
          return explainCalls.length === 1 ? handleOf('') : handleOf(VALID_EXPLAIN, { gate });
        },
      } },
  });
  t.after(() => first.requestStop().catch(() => {}));
  await first.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 8, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  // The user calls (or checks) the first decision instead of folding, so that hand has a second
  // decision of the user's own: two real items, A and B.
  let decided = 0;
  const choose = (legal) => (decided++ === 0 && !legal.canCheck && legal.callAmount > 0 ? 'call' : null);
  const lastHandNo = () => readJson(path.join(gameDir, 'state.json')).lastHand?.handNo ?? 0;
  await playUntil(first, gameDir, {
    choose,
    until: () => explainCalls.length >= 1 && lastHandNo() > explainCalls[0].handNo,
    timeoutMs: 60_000,
  });
  await first.requestStop();
  const a = explainCalls[0];
  const handItems = authorityItems(gameDir).filter((item) => item.handNo === a.handNo);
  const rest = handItems.filter((item) => item.evaluationId !== a.evaluationId);
  assert.ok(rest.length >= 1 && new Set(handItems.map((item) => item.decisionId)).size === handItems.length,
    `H has items of distinct decisions besides A: ${JSON.stringify(handItems.map((item) => item.decisionId))}`);
  assert.notEqual(a.handNo, lastHandNo(), 'H is not the last hand (which a restart registers anyway)');
  assert.deepEqual([explanationOf(gameDir, a)?.status, explanationOf(gameDir, a)?.sealReason], ['unavailable', 'explain-failed']);
  assert.ok(rest.every((item) => explanationOf(gameDir, item) === null), 'what the stop kept from finishing is not a failure');
  const loopPath = path.join(gameDir, 'loop-state.json');
  assert.ok((readJson(loopPath).trainingDeferredHands ?? []).includes(a.handNo), 'the stop recorded H itself');
  const explained = [];
  const resumed = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: { evaluate: makeEvaluate(), explain: (evaluation) => { explained.push(evaluation.evaluationId); return handleOf(VALID_EXPLAIN, { delayMs: 30 }); } } },
  });
  t.after(() => resumed.requestStop().catch(() => {}));
  await resumed.resume();
  await waitFor(() => rest.every((item) => explanationOf(gameDir, item)?.status === 'ready'), 'B was not explained after the restart', 20_000);
  await waitFor(() => readJson(loopPath).trainingDeferredHands === undefined, 'the record was not cleared once the hands ran through', 20_000);
  assert.equal(explained.includes(a.evaluationId), false, `A was attempted again: ${JSON.stringify(explained)}`);
  await resumed.requestStop().catch(() => {});
});

// #303: the real explainer, waiting on the background upper-model resolution (R2). A start that
// throws once the model is known makes no attempt (the item stays unsealed); the next explanation
// still goes out, and its started call's failure is final (explain-failed).
test('#303 an explainer that cannot start after the upper model resolves makes no attempt; a started call that fails is final', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  let releaseUpper;
  const upperGate = new Promise((resolve) => { releaseUpper = resolve; });
  t.after(() => releaseUpper());
  const explanationIdOf = (prompt) => [...String(prompt).matchAll(/"evaluationId":\s*"([^"]+)"/g)].map((m) => m[1]).find((id) => id !== '...');
  const starts = [];
  const upper = {
    kind: 'fake-upper',
    runtimeHomeId: null,
    disposeConfirmsChildren: true,
    async dispose() {},
    oneshotStart(call) {
      const done = (raw) => ({ done: Promise.resolve({ raw }), terminate: async () => ({ confirmed: true }) });
      if (!String(call?.prompt ?? '').startsWith('역할: 학습 해설')) return done('');
      starts.push(explanationIdOf(call.prompt));
      if (starts.length === 1) throw Object.assign(new Error('RUNTIME_NOT_VERIFIED'), { code: 'RUNTIME_NOT_VERIFIED' });
      if (starts.length === 2) return { done: Promise.reject(new Error('child failed')), terminate: async () => ({ confirmed: true }) };
      return done(JSON.stringify({ evaluationId: starts.at(-1), explanation: VALID_EXPLAIN }));
    },
  };
  const loop = createGameLoop({
    gameDir,
    resolver: async ({ need }) => {
      if (need === 'upper-only') await upperGate;
      return { player: null, upper, notices: [] };
    },
    opts: { port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, training: { evaluate: makeEvaluate() } },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 8, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  await playUntil(loop, gameDir, {
    until: () => new Set(authorityItems(gameDir).map((item) => item.handNo)).size >= 2,
    timeoutMs: 60_000,
  });
  // An explanation is waiting on the upper resolution (the R2 branch), not yet started.
  await waitFor(() => loop.pauseProgress.resolver === true && loop.pauseProgress.explain > 0,
    'no explanation was waiting on the upper resolution', 20_000);
  assert.deepEqual(starts, [], 'explanations wait on the upper resolution');
  releaseUpper();
  await waitFor(() => starts.length >= 2 && authorityItems(gameDir).some((item) => item.evaluationId === starts[1]
    && explanationOf(gameDir, item)?.status === 'unavailable'), 'the explanation after the failed start was not made', 20_000);
  const items = authorityItems(gameDir);
  const notStarted = items.find((item) => item.evaluationId === starts[0]);
  const rejected = items.find((item) => item.evaluationId === starts[1]);
  assert.ok(notStarted && rejected, JSON.stringify(starts));
  assert.equal(explanationOf(gameDir, notStarted), null, 'a start that threw is not a finished failure');
  assert.equal(explanationOf(gameDir, rejected).sealReason, 'explain-failed', 'a started call that failed is final');
  await loop.requestStop().catch(() => {});
});

test('R1: closing the gate records running hands at once; only held-back ones stay recorded', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explainCalls = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1,
      training: {
        evaluate: makeEvaluate(),
        explain: (evaluation) => {
          explainCalls.push(evaluation.handNo);
          return handleOf(VALID_EXPLAIN, { gate: explainCalls.length === 1 ? gate : null });
        },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 5, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  await playUntil(loop, gameDir, {
    until: () => new Set(authorityItems(gameDir).map((item) => item.handNo)).size >= 2,
    timeoutMs: 40_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  const loopPath = path.join(gameDir, 'loop-state.json');
  const running = [...new Set(authorityItems(gameDir).map((item) => item.handNo))];
  const pausing = loop.pause();
  // Written by the close itself, before any pipeline reports (a stop or crash
  // now would still find these hands).
  const atClose = readJson(loopPath).trainingDeferredHands ?? [];
  assert.ok(running.every((handNo) => atClose.includes(handNo)), JSON.stringify({ running, atClose }));
  release();
  assert.deepEqual(await pausing, { state: 'paused' });
  const after = readJson(loopPath).trainingDeferredHands ?? [];
  assert.ok(!after.includes(explainCalls[0]), 'the hand whose explanation finished left the record');
  assert.ok(after.length > 0 && after.every((handNo) => handNo !== explainCalls[0]), JSON.stringify({ after, first: explainCalls[0] }));
  await loop.requestStop().catch(() => {});
});

test('R1: a pause that meets the end of the game registers held-back hands after the last hand', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explained = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const LAST = 5;
  const passing = makeEvaluate();
  const slow = makeEvaluate({ delayMs: 800 });
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1,
      training: {
        // The last hand must evaluate first, slowly; held-back hands skip
        // evaluation and would reach the explain lock first if registered early.
        evaluate: (dir, handNo) => (handNo === LAST ? slow : passing)(dir, handNo),
        explain: (evaluation) => {
          explained.push(evaluation.handNo);
          return handleOf(VALID_EXPLAIN, { gate: explained.length === 1 ? gate : null });
        },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: LAST, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  const earlier = () => [...new Set(authorityItems(gameDir).map((item) => item.handNo))].filter((handNo) => handNo < LAST);
  const { running } = await playUntil(loop, gameDir, {
    until: (state) => state.handNo >= LAST && earlier().length >= 2,
    timeoutMs: 60_000,
  });
  running.catch(() => {});
  // The first explanation holds the lock and later hands wait behind it. The
  // user folds the last hand; the pause lands while that fold ends the game.
  const { lock, snapshot } = await waitForUserSnapshot(gameDir, 10_000);
  assert.equal(snapshot.view.handNo, LAST);
  const folded = await postUserAction(lock, { decisionId: snapshot.view.legal.decisionId, action: 'fold' });
  assert.notEqual(folded?.code, 'ACTION_REJECTED');
  const waiting = earlier().filter((handNo) => handNo !== explained[0]);
  const pausing = loop.pause().catch((error) => ({ error: error.code }));
  const recorded = readJson(path.join(gameDir, 'loop-state.json')).trainingDeferredHands ?? [];
  assert.ok(waiting.every((handNo) => recorded.includes(handNo)), `hands waiting at the lock are recorded as the gate closes: ${JSON.stringify({ waiting, recorded })}`);
  release();
  const settled = await pausing;
  assert.equal(settled.state, 'finalizing', JSON.stringify(settled));
  await waitFor(() => [...waiting, LAST].every((handNo) => authorityItems(gameDir).filter((item) => item.handNo === handNo)
    .every((item) => explanationOf(gameDir, item)?.status === 'ready')), 'explanations did not finish', 30_000);
  const lastAt = explained.indexOf(LAST);
  assert.ok(lastAt !== -1 && waiting.every((handNo) => explained.indexOf(handNo) > lastAt),
    `the last hand explains before held-back hands: ${JSON.stringify({ explained, waiting })}`);
  await loop.requestStop().catch(() => {});
});

test('an accepted solve runs its hand once more so the solved decision gets explained', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const solveCalls = [];
  const explained = [];
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, solverAdapterId: 'fixture-solver',
      training: {
        evaluate: (sessionDir, handNo) => handleOf(() => ({ ok: true, evaluations: [], pendingSolve: userDecisions(sessionDir, handNo).map((snap) => snap.decisionId) }), { delayMs: 20 }),
        solve: (task) => {
          solveCalls.push(task.decisionId);
          const state = readJson(path.join(task.sessionDir, 'state.json'));
          return handleOf({ ok: true, evaluations: [cannedEvaluation(task.decisionId, gameEpochOf(state.sessionToken))] });
        },
        explain: (evaluation) => { explained.push(evaluation.decisionId ?? evaluation.evaluationId); return handleOf(VALID_EXPLAIN); },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 5, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  let runError = null;
  const { running } = await playUntil(loop, gameDir, { until: () => solveCalls.length >= 1, timeoutMs: 40_000, observeRun: true })
    .catch((error) => assert.fail(`${error.message}: ${solveDiagnostics(gameDir, solveCalls)}`));
  running.catch((error) => { runError = error.code ?? error.message; });
  await new Promise((resolve) => setImmediate(resolve));
  // playUntil also returns on a halted or ended run: say so before waiting for the solve.
  assert.deepEqual([readJson(path.join(gameDir, 'loop-state.json')).halt?.code ?? null, runError], [null, null],
    `the game halted or its run ended: ${solveDiagnostics(gameDir, solveCalls, runError)}`);
  assert.ok(solveCalls.length >= 1, `no solve was called: ${solveDiagnostics(gameDir, solveCalls)}`);
  const decisionId = solveCalls[0];
  const solved = await waitFor(() => authorityItems(gameDir).find((item) => item.decisionId === decisionId), 'the solve was not accepted', 15_000)
    .catch((error) => assert.fail(`${error.message}: ${solveDiagnostics(gameDir, solveCalls, runError)}`));
  await waitFor(() => explanationOf(gameDir, solved)?.status === 'ready', 'the solved decision was never explained', 15_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(solveCalls.filter((id) => id === decisionId).length, 1, 'the rerun does not solve again');
  await loop.requestStop().catch(() => {});
});

test('#648 an evaluation refused for a proof file it cannot read says which code in the loop log', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const logs = [];
  const open = fs.openSync;
  t.mock.method(fs, 'openSync', (file, ...rest) => {
    if (path.basename(String(file)) === 'state.json' && new Error().stack.includes('verifyEvaluationAssistance')) {
      throw Object.assign(new Error('held by another program'), { code: 'EBUSY' });
    }
    return open(file, ...rest);
  });
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true,
      training: { evaluate: makeEvaluate(), explain: makeExplain() },
      log: (record) => logs.push(record),
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: 5, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  const refused = () => logs.find((record) => record.event === 'training-error');
  await playUntil(loop, gameDir, { until: () => refused() !== undefined, timeoutMs: 40_000 });
  assert.deepEqual([refused()?.code, refused()?.causeCode], ['ASSISTANCE_INVALID', 'EBUSY']);
  await loop.requestStop().catch(() => {});
});


test('explanations are requested only for sources an explanation could be accepted for', async () => {
  const { explanationEligible } = await import('../training/explain.js');
  const value = cannedEvaluation('d-1-preflop-0', 'ab'.repeat(32));
  assert.equal(explanationEligible(value), true);
  assert.equal(explanationEligible({ ...value, source: { id: 'fake-solver', version: '1.0.0' } }), false, 'a synthetic source is never accepted');
  assert.equal(explanationEligible({ ...value, status: 'unsupported', source: { id: 'fake-solver', version: '1.0.0' } }), true);
});

test('R1: the finalization priority holds through the last hand\'s solve and its explaining re-run', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explained = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  t.after(() => release());
  const LAST = 5;
  const passing = makeEvaluate();
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1, solverAdapterId: 'fixture-solver',
      training: {
        // The last hand's decision goes to a (slow) solve; its first pipeline
        // explains nothing, and the solve's re-run explains it later.
        evaluate: (dir, handNo) => handNo === LAST
          ? handleOf(() => ({ ok: true, evaluations: [], pendingSolve: userDecisions(dir, handNo).map((snap) => snap.decisionId) }), { delayMs: 20 })
          : passing(dir, handNo),
        solve: (task) => {
          const state = readJson(path.join(task.sessionDir, 'state.json'));
          return handleOf({ ok: true, evaluations: [cannedEvaluation(task.decisionId, gameEpochOf(state.sessionToken))] }, { delayMs: 700 });
        },
        explain: (evaluation) => {
          explained.push(evaluation.handNo);
          return handleOf(VALID_EXPLAIN, { gate: explained.length === 1 ? gate : null });
        },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: LAST, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  const earlier = () => [...new Set(authorityItems(gameDir).map((item) => item.handNo))].filter((handNo) => handNo < LAST);
  const { running } = await playUntil(loop, gameDir, { until: (state) => state.handNo >= LAST && earlier().length >= 2, timeoutMs: 60_000 });
  running.catch(() => {});
  const { lock, snapshot } = await waitForUserSnapshot(gameDir, 10_000);
  assert.equal(snapshot.view.handNo, LAST);
  await postUserAction(lock, { decisionId: snapshot.view.legal.decisionId, action: 'fold' });
  const waiting = earlier().filter((handNo) => handNo !== explained[0]);
  const pausing = loop.pause().catch((error) => ({ error: error.code }));
  release();
  await pausing;
  await waitFor(() => [...waiting, LAST].every((handNo) => authorityItems(gameDir).some((item) => item.handNo === handNo)
    && authorityItems(gameDir).filter((item) => item.handNo === handNo).every((item) => explanationOf(gameDir, item)?.status === 'ready')),
  'explanations did not finish', 30_000);
  const lastAt = explained.indexOf(LAST);
  assert.ok(lastAt !== -1 && waiting.every((handNo) => explained.indexOf(handNo) > lastAt),
    `the last hand's solved decision explains before held-back hands: ${JSON.stringify({ explained, waiting })}`);
  await loop.requestStop().catch(() => {});
});

test('R1: past the result-wait time no new training work starts, not even for the last hand', { timeout: 120_000 }, async (t) => {
  const gameDir = tmpGame();
  const explained = [];
  const logs = [];
  let skewNs = 0n;
  let solveAsked = false;
  let releaseSolve, releaseEarlier;
  const solveGate = new Promise((resolve) => { releaseSolve = resolve; });
  const earlierGate = new Promise((resolve) => { releaseEarlier = resolve; });
  t.after(() => { releaseSolve(); releaseEarlier(); });
  const LAST = 3;
  const RESULT_WAIT_MS = 4_000;
  const held = makeEvaluate({ gate: earlierGate });
  const passing = makeEvaluate();
  const loop = createGameLoop({
    gameDir,
    resolver: async () => ({ player: null, upper: null, notices: [] }),
    opts: {
      port: 0, waitMs: 40, opponentRuntime: 'policy', trainingEnabled: true, controlProtocolVersion: 1, solverAdapterId: 'fixture-solver',
      finalizeBudgetMs: 2 * RESULT_WAIT_MS, finalizeCutoffLeadMs: RESULT_WAIT_MS,
      // The test moves the monotonic clock past the result-wait time while the
      // finalization settle still waits on the wall clock (hand 1 holds it), so
      // the window before the cutoff flag stays open long enough to observe.
      monotonicNs: () => process.hrtime.bigint() + skewNs,
      log: (record) => logs.push({ event: record.event, at: process.hrtime.bigint() }),
      training: {
        evaluate: (dir, handNo) => {
          if (handNo === 1) return held(dir, handNo);
          if (handNo === LAST) return handleOf(() => ({ ok: true, evaluations: [], pendingSolve: userDecisions(dir, handNo).map((snap) => snap.decisionId) }), { delayMs: 20 });
          return passing(dir, handNo);
        },
        solve: (task) => {
          solveAsked = true;
          const state = readJson(path.join(task.sessionDir, 'state.json'));
          return handleOf({ ok: true, evaluations: [cannedEvaluation(task.decisionId, gameEpochOf(state.sessionToken))] }, { gate: solveGate });
        },
        explain: (evaluation) => { explained.push(evaluation.handNo); return handleOf(VALID_EXPLAIN); },
      },
    },
  });
  t.after(() => loop.requestStop().catch(() => {}));
  await loop.bootstrap({ ai: 1, mode: 'cash-training', stackBb: 100, blinds: '50/100', hands: LAST, opponentRuntime: 'policy' });
  putUserOnTheButton(gameDir);
  const finalizeStart = () => logs.find((entry) => entry.event === 'finalize-start');
  const settling = () => finalizeStart() && logs.some((entry) => entry.event === 'training-settle-start' && entry.at >= finalizeStart().at);
  const { running } = await playUntil(loop, gameDir, { until: () => solveAsked && settling(), timeoutMs: 60_000 });
  running.catch(() => {});
  // The result-wait time is at most RESULT_WAIT_MS after finalize-start.
  const target = finalizeStart().at + BigInt(RESULT_WAIT_MS + 200) * 1_000_000n;
  const now = process.hrtime.bigint();
  if (target > now) skewNs = target - now;
  await new Promise((resolve) => setTimeout(resolve, 150));
  releaseSolve();
  const decisionId = userDecisions(gameDir, LAST)[0].decisionId;
  await waitFor(() => authorityItems(gameDir).some((item) => item.decisionId === decisionId), 'the last hand\'s solve was not accepted', 10_000);
  await waitFor(() => readJson(path.join(gameDir, 'loop-state.json')).trainingDeferredHands?.includes(LAST),
    'the solved hand was not kept for the cutoff seal', 3_000);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(logs.some((entry) => entry.event === 'training-settle-return' && entry.at >= finalizeStart().at), false,
    'the settle was still waiting (the window was open)');
  assert.equal(explained.includes(LAST), false, `no explanation child starts past the result-wait time: ${JSON.stringify(explained)}`);
  await loop.requestStop().catch(() => {});
});
