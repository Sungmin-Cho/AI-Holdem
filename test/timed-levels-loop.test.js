import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {isDeepStrictEqual} from 'node:util';
import {createHash, randomUUID} from 'node:crypto';
import {createGameLoop, parseGameLoopArgs} from '../tools/game-loop.js';
import {cliModeDefaults} from '../shared/game-setup.js';
import {blindsForLevel} from '../engine/hand.js';
import {createOwnedTempDir} from './helpers/owned-fixtures.mjs';
import {relayRenameFault} from './helpers/relay-rename-fault.mjs';

const MINUTE = 60_000;
const readJson = (root, name) => JSON.parse(fs.readFileSync(path.join(root, name), 'utf8'));
// For waits that may start before the loop wrote the file.
const peekJson = (root, name) => { try { return readJson(root, name); } catch { return null; } };
const handLevels = (root) => fs.readdirSync(path.join(root, 'hands')).filter((name) => /^hand-\d+\.json$/.test(name)).sort()
  .map((name) => readJson(path.join(root, 'hands'), name)).map((record) => ({handNo: record.handNo, level: record.level}));
const parseClock = (value) => {
  const [levelMs, remainingMs, at, running, blinds] = value.split('|');
  return {levelMs: Number(levelMs), remainingMs: Number(remainingMs), at, running, blinds};
};
const argAfter = (args, flag) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null);
// The body field publish.js builds from a --level-clock value.
const publishedClock = (value) => {
  const [levelMs, remainingMs, at, running, blinds] = value.split('|');
  return {levelMs: Number(levelMs), remainingMs: Number(remainingMs), at, running: running === '1', nextBlinds: blinds.split('/').map(Number)};
};
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
// #347: the relay's own closed-field record (relay-diagnostics.json): a publish it answered
// PERSIST_FAILED (stage, code, syscall, attempts) and a rename it had to retry (file name, code,
// attempts), each with its time. Failure messages carry it, so a refusal names its reason without
// a rerun; every timed test also prints it as a TAP diagnostic, so a Windows run that passes still
// shows whether the relay met a rename collision. Only these closed keys are ever printed.
const RELAY_DIAGNOSTIC_KEYS = ['event', 'stage', 'target', 'code', 'syscall', 'attempts', 'causeCode', 'causeSyscall', 'at'];
const relayDiagnostics = (root) => (peekJson(root, 'relay-diagnostics.json')?.entries ?? [])
  .map((entry) => Object.fromEntries(RELAY_DIAGNOSTIC_KEYS.filter((key) => key in entry).map((key) => [key, entry[key]])));

// A resend carries the recorded body only, never a fresh clock (#319). The drain after
// ATTEMPT_PENDING names no body, so it carries no clock at all. The automatic resend after a
// failed POST (#274) is spawned right after the invocation that failed, repeats its arguments
// and is bound to the record that invocation left: publish.js sends that record and builds
// nothing from the body flags. So the record on disk when the resend runs must be the bound one
// and must carry the very clock its arguments name.
const RESEND_ONLY = new Set(['--expect-attempt-sha256', '--expect-game-epoch', '--deadline-monotonic-ns']);
const withoutResendFlags = (args) => args.filter((arg, i) => arg !== '--retry' && !RESEND_ONLY.has(arg) && !RESEND_ONLY.has(args[i - 1]));
function assertResendsCarryNoFreshClock({publishes, attempts, recovery}) {
  publishes.forEach((args, index) => {
    if (!args.includes('--retry') || !args.includes('--level-clock')) return;
    // Which recovery ran: a refusal logs publish-refused before the relay check; a transport
    // failure logs only the relay check (server-recovery-verified or server-recovered).
    const detail = () => JSON.stringify({index, flags: args.filter((arg) => arg.startsWith('--')), recovery});
    const bound = argAfter(args, '--expect-attempt-sha256');
    assert.ok(bound, `a clock-carrying resend is bound to the record it resends: ${detail()}`);
    const failed = publishes[index - 1];
    assert.ok(failed && !failed.includes('--retry') && isDeepStrictEqual(withoutResendFlags(failed), withoutResendFlags(args)),
      `a clock-carrying resend repeats the invocation that failed just before it: ${detail()}`);
    const record = attempts[index];
    assert.equal(record ? sha256(JSON.stringify(record.body)) : null, bound, `the bound record is the one on disk when the resend ran: ${detail()}`);
    assert.deepEqual(record.body.levelClock, publishedClock(argAfter(args, '--level-clock')), `the record it sends carries that same clock: ${detail()}`);
  });
}
const RECOVERY_EVENTS = new Set(['publish-refused', 'publish-recovery', 'server-recovery-verified', 'server-recovered']);
const RECOVERY_FIELDS = ['event', 'code', 'mode', 'httpStatus', 'serverCode', 'retry', 'bound', 'retire'];

const PUBLISH_CLI = fileURLToPath(new URL('../tools/publish.js', import.meta.url));

// #319: one real transport failure. Armed, the next publish runs the real publisher against a
// relay port that reads the whole request and drops the connection without an answer: it
// records its attempt, its POST fails (PUBLISH_FAILED with the record's identity) and the live
// lock is restored before the shim exits. Every other invocation is the real publisher. The
// shim, its plan and its report live in their own owned directory, never inside the game
// directory. By default the drop waits for the whole request; one dropped mid-body fails as
// EPIPE or ECONNRESET instead. `beforeRequest` (#339) answers the connection with FIN before
// reading anything, half-open so the request written next is taken without a reset: on Node 20
// (and on Node 22 on Windows) fetch then never settles, and the publisher must still end its
// POST at the budget with the same PUBLISH_FAILED.
async function transportFailingPublisher(t, {beforeRequest = false} = {}) {
  const dir = createOwnedTempDir('holdem-timed-shim');
  const plan = path.join(dir, 'plan.json');
  const report = path.join(dir, 'report.json');
  const shim = path.join(dir, 'publish-shim.cjs');
  const sockets = new Set();
  const drop = beforeRequest
    ? net.createServer({allowHalfOpen: true}, (socket) => {
      sockets.add(socket);
      socket.on('error', () => {});
      socket.on('close', () => sockets.delete(socket));
      socket.end();
    })
    : http.createServer((req) => { req.resume(); req.on('end', () => req.socket.destroy()); });
  await new Promise((resolve) => drop.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    if (beforeRequest) for (const socket of sockets) socket.destroy();
    else drop.closeAllConnections();
    drop.close(() => resolve());
  }));
  fs.writeFileSync(shim, [
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { spawnSync } = require('node:child_process');",
    `const REAL = ${JSON.stringify(PUBLISH_CLI)};`,
    `const PLAN = ${JSON.stringify(plan)};`,
    `const REPORT = ${JSON.stringify(report)};`,
    'const args = process.argv.slice(2);',
    "let armed = null; try { armed = JSON.parse(fs.readFileSync(PLAN, 'utf8')); } catch {}",
    'if (armed) {',
    '  fs.unlinkSync(PLAN);',
    "  const gameDir = args[args.indexOf('--game-dir') + 1];",
    "  const lockPath = path.join(gameDir, 'lock.json');",
    "  const live = fs.readFileSync(lockPath, 'utf8');",
    '  fs.writeFileSync(lockPath, JSON.stringify({ ...JSON.parse(live), port: armed.port }));',
    '  let run;',
    "  try { run = spawnSync(process.execPath, [REAL, ...args], { encoding: 'utf8' }); } finally { fs.writeFileSync(lockPath, live); }",
    "  let attempt = null; try { attempt = JSON.parse(fs.readFileSync(path.join(gameDir, '.publish-attempt.json'), 'utf8')); } catch {}",
    "  const lines = (run.stdout ?? '').trim().split('\\n');",
    '  let reply = null; try { reply = JSON.parse(lines.at(-1)); } catch {}',
    '  fs.writeFileSync(REPORT, JSON.stringify({ status: run.status, reply, attemptBody: attempt?.body ?? null }));',
    "  process.stdout.write(run.stdout ?? ''); process.stderr.write(run.stderr ?? '');",
    '  process.exitCode = run.status ?? 1;',
    '} else {',
    "  const run = spawnSync(process.execPath, [REAL, ...args], { stdio: 'inherit' });",
    '  process.exitCode = run.status ?? 1;',
    '}',
    '',
  ].join('\n'));
  return {
    shim,
    armed: false, failedIndex: null, resendIndex: null, shownAfterResend: undefined,
    arm(index) {
      fs.writeFileSync(plan, JSON.stringify({port: drop.address().port}));
      this.armed = true;
      this.failedIndex = index;
    },
    report: () => JSON.parse(fs.readFileSync(report, 'utf8')),
  };
}

// #319: plays the user's turns (check, else fold) and stops the loop only on the user's own open
// turn — a decision the driver has not answered — where the loop waits on the user. A stop that
// lands inside a loop step (a policy decision's engine call, a new hand) ends run() with STOPPING
// by design, and these tests await run() as a clean end. `stop()` ends the driver first, so the
// loop comes to that turn and waits there (a game that ended has none); without it within
// `waitMs` the loop is still stopped, for cleanup, and the stop fails as not clean. `onTick(snap)`
// sees each snapshot the driver reads, before it acts on it; `stoppedOn()` is the snapshot the
// auto-stop was requested on.
function userTurnDriver(root, loop, {stopAtHand = Infinity, control = {holdUser: false}, onTick = null} = {}) {
  const sent = new Set();
  const openUserTurn = (snap) => snap?.view?.toAct === 'user' && Boolean(snap.view.legal?.decisionId)
    && !sent.has(snap.view.legal.decisionId);
  let posting = false;
  let stopping = false;
  let stoppedOn = null;
  let heldOn = null; // the open user decision a tick last saw with `control.holdUser` on, and left unanswered
  const attempted = new Set(); // decisions a POST was started for whose delivery is not ruled out
  const timer = setInterval(async () => {
    if (posting || stopping) return;
    posting = true;
    try {
      const snap = readJson(root, 'ui-snapshot.json');
      onTick?.(snap);
      if (snap.view?.handNo >= stopAtHand && openUserTurn(snap)) { stopping = true; stoppedOn = snap; await loop.requestStop(); return; }
      const legal = snap.view?.legal;
      if (openUserTurn(snap) && loop.playState !== 'paused' && !control.holdUser) {
        const lock = readJson(root, 'lock.json');
        const earlier = attempted.has(legal.decisionId); // an earlier POST of this decision may still have been delivered
        attempted.add(legal.decisionId);
        const response = await fetch(`http://127.0.0.1:${lock.port}/api/action`, {method: 'POST', headers: {'content-type': 'application/json'},
          body: JSON.stringify({token: lock.sessionToken, decisionId: legal.decisionId, requestId: randomUUID(), action: legal.canCheck ? 'check' : 'fold'})});
        if (response.ok) sent.add(legal.decisionId);
        // A refusal (4xx, or the relay's 503 CONTROL_*) of the FIRST POST accepted nothing: the decision stays
        // open and is answered later, so it is no longer "attempted". A refusal of a later POST (409
        // ACTION_ALREADY_RECEIVED) proves nothing about an earlier one whose reply was lost, and a reply that
        // never came, or any other status, may still have been delivered: those stay attempted.
        else if (!earlier && ((response.status >= 400 && response.status < 500) || response.status === 503)) attempted.delete(legal.decisionId);
      } else if (openUserTurn(snap) && control.holdUser) heldOn = legal.decisionId;
    } catch { /* the relay may be between states */ } finally { posting = false; }
  }, 20);
  const clear = () => clearInterval(timer);
  const stop = async ({waitMs = 5_000} = {}) => {
    clear();
    stopping = true;
    const ready = () => {
      const snap = peekJson(root, 'ui-snapshot.json');
      return openUserTurn(snap) || snap?.view?.gameOver === true;
    };
    const deadline = Date.now() + waitMs;
    while (!ready() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
    if (ready()) return loop.requestStop();
    await loop.requestStop().catch(() => {});
    throw new Error(`the loop reached no open user turn to stop at within ${waitMs}ms`);
  };
  // What `holdUserTurn` waits on: no answer in flight, which decisions a POST was started for (one
  // whose reply was lost may still have been delivered), and the decision a tick saw held.
  return {clear, stop, stoppedOn: () => stoppedOn, answering: () => posting, heldOn: () => heldOn,
    forgetHeld: () => { heldOn = null; }, attempted: (decisionId) => attempted.has(decisionId)};
}

// Waits for `minHand`, turns `holdUser` on, then waits until the user's turn is really held: the driver
// has no answer in flight (an answer still on its way publishes after the hold, and the snapshot still
// shows the turn it answers), the snapshot's open user decision is one the driver has no POST of that may still
// have been delivered (a POST whose reply was lost, or any non-refusal answer, counts as maybe delivered), a driver tick after the hold saw that
// very decision and left it unanswered, and no coach or training task is still running for the hand
// before (it publishes on its own time: #436 logged a coach envelope publish). With today's driver (a
// tick sets `posting` before any await) the in-flight check and the tick check each cover an answer on
// its way; both stay so that an await added before the driver's fetch cannot reopen the window. The wait
// ends when the turn is held; at `waitMs` it fails with the state it saw, it never passes quietly.
async function holdUserTurn(f, {minHand = 1, minHandMs = 60_000, waitMs = 75_000} = {}) {
  const {driver, control, root} = f;
  const handNo = () => peekJson(root, 'state.json')?.handNo ?? 0;
  // The driver keeps playing until the hand the test needs: holding earlier would stop the game short of it.
  const handDeadline = Date.now() + minHandMs;
  while (handNo() < minHand && Date.now() < handDeadline) await new Promise((resolve) => setTimeout(resolve, 10));
  const reached = handNo();
  assert.ok(reached >= minHand, `hand ${minHand} did not start within ${minHandMs}ms: hand ${reached}`);
  // Its own budget, longer than the loop's 60s child timeout: a coach child of the hand before may run that long.
  const deadline = Date.now() + waitMs;
  driver.forgetHeld();
  control.holdUser = true;
  const state = () => {
    const snap = peekJson(root, 'ui-snapshot.json');
    const decisionId = snap?.view?.legal?.decisionId ?? null;
    return {
      handNo: handNo(),
      answering: driver.answering(),
      openUser: snap?.view?.toAct === 'user' && decisionId !== null,
      decisionId,
      attempted: decisionId !== null && driver.attempted(decisionId),
      seenHeld: decisionId !== null && driver.heldOn() === decisionId,
      background: f.loop.pauseProgress.coach + f.loop.pauseProgress.training + f.loop.pauseProgress.other,
      publishes: f.publishes.length,
    };
  };
  const held = (s) => !s.answering && s.openUser && !s.attempted && s.seenHeld && s.background === 0;
  let s = state();
  while (!held(s) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    s = state();
  }
  assert.ok(held(s), `the user's turn was not held within ${waitMs}ms: ${JSON.stringify(s)}`);
}

// A timed tournament against one policy AI. Each publish moves the play clock
// by `stepMs` (fractional on purpose: outside values must stay whole ms).
// `engineHook(args, root)` sees every engine CLI call first (a promise holds it); `userOnButton`
// deals hand 1 with the user on the button.
async function timedFixture(t, {managed = false, stepMs = 20_000.6, stopAtHand = 6, failOnce = null, transportFailOnce = false,
  engineHook = null, userOnButton = false, onDriverTick = null} = {}) {
  const root = createOwnedTempDir('holdem-timed-loop');
  const clock = {play: 1000.25};
  const control = {holdUser: false};
  const publishes = [];
  const attempts = []; // by invocation: the recorded attempt a --retry found on disk, else null
  const injected = {index: null};
  const recovery = [];
  const transport = transportFailOnce
    ? await transportFailingPublisher(t, {beforeRequest: transportFailOnce === 'before-request'}) : null;
  const loop = createGameLoop({gameDir: root, resolver: async () => ({player: null, upper: null, notices: []}), opts: {
    port: 0, waitMs: 0, opponentRuntime: 'policy', pace: 'instant', resultHoldSec: 0,
    ...(managed ? {controlProtocolVersion: 1, playClockCheckpointMs: 10} : {}),
    ...(transport ? {publishCliPath: transport.shim} : {}),
    ...(engineHook ? {onEngineInvoke: (args) => engineHook(args, root)} : {}),
    // Closed fields of the publish recovery records only, for failure messages.
    log: (record) => {
      if (RECOVERY_EVENTS.has(record.event)) recovery.push(Object.fromEntries(RECOVERY_FIELDS.filter((key) => key in record).map((key) => [key, record[key]])));
    },
    playClockNow: () => clock.play,
    onPublishInvoke: (args) => {
      publishes.push([...args]);
      // The publisher is spawned right after this: a resend will send the record on disk now.
      attempts.push(args.includes('--retry') ? peekJson(root, '.publish-attempt.json') : null);
      clock.play += stepMs;
      // One injected publisher failure on a clock-carrying publish makes the loop resend.
      if (failOnce && args.includes('--level-clock') && readJson(root, 'state.json').handNo >= 2) {
        const code = failOnce;
        failOnce = null;
        injected.index = publishes.length - 1;
        throw Object.assign(new Error('injected publish failure'), {code});
      }
      if (!transport) return;
      const index = publishes.length - 1;
      if (!transport.armed) {
        if (!args.includes('--retry') && args.includes('--level-clock') && readJson(root, 'state.json').handNo >= 2) transport.arm(index);
      } else if (transport.resendIndex === null) {
        if (args.includes('--retry')) transport.resendIndex = index;
      } else if (transport.shownAfterResend === undefined) {
        // The next publish has not run yet: the relay still shows what the resend sent.
        transport.shownAfterResend = peekJson(root, 'ui-snapshot.json')?.levelClock ?? null;
      }
    },
  }});
  await loop.bootstrap({ai: 1, mode: 'tournament', stack: 20000, levelMinutes: 1, opponentRuntime: 'policy'});
  if (userOnButton) {
    // The next deal moves the button one seat on: put it on the seat before the user's.
    const state = readJson(root, 'state.json');
    const userIdx = state.seats.findIndex((seat) => seat.playerId === 'user');
    state.button = (userIdx + state.seats.length - 1) % state.seats.length;
    fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(state));
  }
  const driver = userTurnDriver(root, loop, {stopAtHand, control, onTick: onDriverTick});
  t.after(async () => {
    driver.clear();
    await loop.requestStop().catch(() => {});
    const entries = relayDiagnostics(root);
    if (entries.length) t.diagnostic(`#347 relay diagnostics: ${JSON.stringify(entries)}`);
  });
  const stop = () => driver.stop();
  return {root, loop, clock, control, driver, publishes, attempts, injected, recovery, transport, stop, stoppedOn: driver.stoppedOn};
}

test('CLI and setup carry the level minutes to a tournament', () => {
  assert.equal(parseGameLoopArgs(['--level-minutes', '2']).levelMinutes, 2);
  assert.equal(Object.hasOwn(parseGameLoopArgs([]), 'levelMinutes'), false);
  for (const bad of ['0', '61', '1.5']) assert.throws(() => parseGameLoopArgs(['--level-minutes', bad]), {code: 'USAGE'});
  assert.throws(() => parseGameLoopArgs(['--level-minutes', '2', '--level-every', '8']), {code: 'USAGE'});
  // A fresh store request with only the minutes is a tournament, not cash training.
  assert.equal(cliModeDefaults({storeDir: '/s', levelMinutes: 2}).mode, undefined);
});

test('a timed tournament rises one level per hand after each level\'s play time', {timeout: 120000}, async (t) => {
  const f = await timedFixture(t, {failOnce: 'ATTEMPT_PENDING'});
  await f.loop.run();
  const engine = readJson(f.root, 'state.json');
  assert.equal(engine.config.levelMinutes, 1);
  assert.equal(engine.config.levelEvery, null);
  const levels = handLevels(f.root);
  assert.ok(levels.length >= 5, JSON.stringify(levels));
  for (let i = 1; i < levels.length; i++) {
    const step = levels[i].level - levels[i - 1].level;
    assert.ok(step === 0 || step === 1, JSON.stringify(levels));
  }
  assert.ok(levels.at(-1).level >= 1, JSON.stringify(levels));
  // Whole milliseconds everywhere the clock leaves the loop.
  assert.ok(Number.isSafeInteger(engine.levelClock.playMs) && Number.isSafeInteger(engine.levelClock.levelStartedMs));
  const loopState = readJson(f.root, 'loop-state.json');
  assert.ok(Number.isSafeInteger(loopState.playClockMs));
  assert.ok(loopState.playClockMs >= engine.levelClock.playMs);
  // Every live hand view carries the level clock; it never runs past the level.
  const clocks = f.publishes.filter((args) => args.includes('--level-clock')).map((args) => parseClock(args[args.indexOf('--level-clock') + 1]));
  assert.ok(clocks.length > 0);
  for (const clock of clocks) {
    assert.equal(clock.levelMs, MINUTE);
    assert.ok(Number.isSafeInteger(clock.remainingMs) && clock.remainingMs >= 0 && clock.remainingMs <= MINUTE);
    assert.equal(clock.running, '1');
    assert.ok(Number.isFinite(Date.parse(clock.at)));
  }
  // The injected ATTEMPT_PENDING is drained next, without a clock and without a binding.
  assert.ok(Number.isInteger(f.injected.index), 'the injected failure happened');
  const drain = f.publishes[f.injected.index + 1];
  assert.ok(drain?.includes('--retry'), 'the injected failure made the loop drain the recorded attempt');
  assert.equal(drain.includes('--level-clock') || drain.includes('--expect-attempt-sha256'), false, JSON.stringify(drain));
  assertResendsCarryNoFreshClock(f);
  const snap = readJson(f.root, 'ui-snapshot.json');
  if (snap.view && !snap.view.gameOver) {
    assert.deepEqual(snap.levelClock.nextBlinds, blindsForLevel(engine.level + 1, engine.config.blinds0));
  }
});

// #319: a stop inside an AI step ends run() with STOPPING by design, so the fixture must never
// stop there. Heads-up, the button acts first preflop: with the user on the button in hand 1 the
// AI opens hand 6, the stop hand. Each policy decision of that hand is held in its engine call
// until a driver tick has read the snapshot of that AI turn (a handshake, bounded at 5 s), so the
// driver always looks at the stop hand while the AI's step is open. A driver that stopped on the
// hand number alone stops on that tick, inside the step (run() rejects with STOPPING), or before
// the step began; this one lets it through and stops on the user's turn after it.
test('#319 the fixture stops on the user\'s open turn, never inside an AI step of the stop hand', {timeout: 120000}, async (t) => {
  const held = [];
  let seen = null;
  const f = await timedFixture(t, {
    userOnButton: true,
    onDriverTick: (snap) => {
      if (seen && snap?.view?.handNo >= 6 && snap.view.toAct && snap.view.toAct !== 'user') seen();
    },
    engineHook: (args, root) => {
      if (args[0] !== 'decision-peek') return undefined;
      const handNo = peekJson(root, 'state.json')?.handNo;
      if (!(handNo >= 6)) return undefined;
      return new Promise((resolve) => {
        const release = (observed) => { seen = null; held.push({handNo, observed}); resolve(); };
        const timer = setTimeout(() => release(false), 5_000);
        seen = () => { clearTimeout(timer); release(true); };
      });
    },
  });
  await f.loop.run();
  assert.ok(held.some((hold) => hold.handNo === 6 && hold.observed),
    `a driver tick read the AI's open turn in the stop hand while its step was held: ${JSON.stringify(held)}`);
  const stoppedOn = f.stoppedOn();
  assert.equal(stoppedOn?.view?.toAct, 'user', `the stop was requested on ${JSON.stringify(stoppedOn?.view?.toAct)}`);
  assert.ok(stoppedOn.view.handNo >= 6, JSON.stringify(stoppedOn.view.handNo));
  assert.ok(handLevels(f.root).length >= 5, JSON.stringify(handLevels(f.root)));
});

// #319: a real transport failure on a clock-carrying publish sends the loop down its automatic
// resend (#274), which repeats the failed invocation's arguments, bound to the record that
// invocation left. The publisher sends that record, so the relay shows the original clock.
function assertBoundResendAfterTransportFailure(f) {
  const {failedIndex, resendIndex, shownAfterResend} = f.transport;
  assert.ok(Number.isInteger(failedIndex), 'a clock-carrying publish met the dropped connection');
  const failed = f.transport.report();
  assert.equal(failed.status, 1, `the publisher replied instead of exiting unsettled: ${JSON.stringify(failed)}`);
  assert.equal(failed.reply?.code, 'PUBLISH_FAILED', JSON.stringify(failed.reply));
  const original = f.publishes[failedIndex];
  const recorded = failed.attemptBody;
  assert.deepEqual(recorded?.levelClock, publishedClock(argAfter(original, '--level-clock')), 'the record keeps the failed invocation\'s clock');
  assert.ok(Number.isInteger(resendIndex), 'the loop resent');
  const resend = f.publishes[resendIndex];
  assert.equal(argAfter(resend, '--expect-attempt-sha256'), sha256(JSON.stringify(recorded)), 'the resend is bound to that record');
  assert.equal(argAfter(resend, '--level-clock'), argAfter(original, '--level-clock'), 'the resend repeats the failed invocation\'s arguments, clock included');
  assert.deepEqual(shownAfterResend, recorded.levelClock, 'the relay shows the recorded clock');
  assert.ok(handLevels(f.root).length >= 3, 'the game went on after the resend');
  // The diagnostics tell a transport failure from a refusal: the relay check, no refusal. A refusal
  // brings the relay's own record of why it could not persist (#347).
  const detail = () => JSON.stringify({recovery: f.recovery, relayDiagnostics: relayDiagnostics(f.root)});
  assert.ok(f.recovery.some((row) => row.event === 'server-recovery-verified' || row.event === 'server-recovered'), detail());
  assert.equal(f.recovery.some((row) => row.event === 'publish-refused'), false, detail());
  assertResendsCarryNoFreshClock(f);
}

test('a resend after a failed POST shows the recorded clock, never a fresh one', {timeout: 120000}, async (t) => {
  const f = await timedFixture(t, {transportFailOnce: true});
  await f.loop.run();
  assertBoundResendAfterTransportFailure(f);
});

// #339: the same recovery when the relay drops the connection before it reads the request.
test('a POST dropped before the relay reads it still fails as PUBLISH_FAILED and is resent bound to its record', {timeout: 120000}, async (t) => {
  const f = await timedFixture(t, {transportFailOnce: 'before-request'});
  await f.loop.run();
  assertBoundResendAfterTransportFailure(f);
});

// #347: the refusal the two tests above met on Windows (11-09, 11-16) — a publish refused 500
// PERSIST_FAILED, then the relay check and the bound resend. Windows refuses a rename onto a file
// another process holds open (EPERM, EBUSY, EACCES), and ui-snapshot.json is read around every
// publish. The relay waits such a collision out a bounded number of times (as engine/state.js
// commitTmp does) and notes it; only a collision that outlasts the cap is still refused.
const RELAY_RENAME_ATTEMPTS = 21; // server/action-receipts.js: the first rename and RELAY_RENAME_RETRIES more

test('#347 one refused snapshot replacement in the relay is waited out: no refusal, and the relay notes the retry', {timeout: 120000}, async (t) => {
  const fault = relayRenameFault(t, {target: 'ui-snapshot.json', code: 'EPERM', after: 6, times: 1});
  const f = await timedFixture(t, {});
  await f.loop.run();
  const detail = () => JSON.stringify({refused: fault.refused(), recovery: f.recovery, relayDiagnostics: relayDiagnostics(f.root)});
  assert.equal(fault.refused().length, 1, `the relay met one refused replacement: ${detail()}`);
  assert.deepEqual(f.recovery, [], detail());
  // The injected refusal was waited out and noted. A real collision on Windows during the run is
  // waited out and noted too (a further entry, or more attempts on the same write): allowed here;
  // the exact counts are the in-process tests' (relay-persist-diagnostics).
  const entries = relayDiagnostics(f.root);
  assert.ok(entries.some((entry) => entry.event === 'rename-retried' && entry.target === 'ui-snapshot.json'
    && entry.code === 'EPERM' && entry.attempts >= 2), detail());
  assert.ok(entries.every((entry) => entry.event === 'rename-retried'), `nothing was refused: ${detail()}`);
  assert.ok(handLevels(f.root).length >= 5, 'the game went on');
});

test('#347 a snapshot replacement refused past the cap is the PERSIST_FAILED refusal the loop recovers from', {timeout: 120000}, async (t) => {
  const fault = relayRenameFault(t, {target: 'ui-snapshot.json', code: 'EPERM', after: 6, times: RELAY_RENAME_ATTEMPTS});
  const f = await timedFixture(t, {});
  await f.loop.run();
  const detail = () => JSON.stringify({refused: fault.refused().length, recovery: f.recovery, relayDiagnostics: relayDiagnostics(f.root)});
  assert.equal(fault.refused().length, RELAY_RENAME_ATTEMPTS, `every rename of that publish was refused: ${detail()}`);
  assert.deepEqual(f.recovery, [
    {event: 'publish-refused', code: 'PUBLISH_REJECTED', httpStatus: 500, serverCode: 'PERSIST_FAILED', retry: false, bound: false, retire: false},
    {event: 'server-recovery-verified'},
  ], detail());
  // Exactly that refusal; any other entry can only be a real collision the relay waited out.
  const entries = relayDiagnostics(f.root);
  assert.deepEqual(entries.filter((entry) => entry.event !== 'rename-retried').map(({at, ...rest}) => rest),
    [{event: 'persist-failed', stage: 'ui-commit', code: 'EPERM', syscall: 'rename', attempts: RELAY_RENAME_ATTEMPTS}], detail());
  assert.ok(handLevels(f.root).length >= 5, 'the game went on after the recovery');
  assertResendsCarryNoFreshClock(f);
});

test('paused time does not count toward the level and the clock resumes after the park', {timeout: 200000}, async (t) => {
  let pauseAt = null;
  const f = await timedFixture(t, {managed: true, stepMs: 1000, stopAtHand: 99});
  const running = f.loop.run();
  running.catch(() => {});
  // Hold the user's turn in hand 2, then pause and spend ten minutes parked.
  // While the clock runs, checkpoints follow it without any publish: hold the
  // user's turn so the loop only waits, then move the clock.
  await holdUserTurn(f, {minHand: 2});
  const quietPublishes = f.publishes.length;
  const beforeTick = readJson(f.root, 'loop-state.json').playClockMs;
  f.clock.play += 7_000;
  for (let i = 0; i < 200 && !(readJson(f.root, 'loop-state.json').playClockMs >= beforeTick + 7_000); i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.publishes.length, quietPublishes, `no publish happened while the user held the turn: ${JSON.stringify(f.publishes.slice(quietPublishes))}`);
  assert.ok(readJson(f.root, 'loop-state.json').playClockMs >= beforeTick + 7_000, 'the running clock is checkpointed by its timer');
  const paused = await f.loop.pause();
  assert.equal(paused.state, 'paused');
  pauseAt = readJson(f.root, 'loop-state.json').playClockMs;
  assert.ok(Number.isSafeInteger(pauseAt));
  const level = readJson(f.root, 'state.json').level;
  f.clock.play += 10 * MINUTE;
  // Many checkpoint intervals pass while parked: the timer is gone with the clock.
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(readJson(f.root, 'loop-state.json').playClockMs, pauseAt, 'a parked loop writes no play time');
  const handBefore = readJson(f.root, 'state.json').handNo;
  f.control.holdUser = false;
  await f.loop.resumePlay();
  for (let i = 0; i < 400 && !(readJson(f.root, 'state.json').handNo > handBefore); i++) await new Promise((r) => setTimeout(r, 25));
  const engine = readJson(f.root, 'state.json');
  assert.ok(engine.handNo > handBefore);
  // Only the publishes since the park (1 s each) count: far less than a level.
  assert.equal(engine.level, level);
  assert.ok(engine.levelClock.playMs - pauseAt < MINUTE, JSON.stringify({pauseAt, clock: engine.levelClock}));
  const snap = readJson(f.root, 'ui-snapshot.json');
  assert.equal(snap.levelClock.running, true);
  await f.stop();
  await running;
  // A stop records the clock it reached.
  assert.ok(readJson(f.root, 'loop-state.json').playClockMs >= engine.levelClock.playMs);
});

test('a loop whose lock was replaced writes no play time, by timer or by stop', {timeout: 200000}, async (t) => {
  const f = await timedFixture(t, {managed: true, stepMs: 1000, stopAtHand: 99});
  const running = f.loop.run();
  running.catch(() => {});
  // Hold the user's turn so nothing but the checkpoint timer could write.
  await holdUserTurn(f);
  const before = readJson(f.root, 'loop-state.json').playClockMs;
  assert.ok(Number.isSafeInteger(before));
  // Another owner takes the game: the lock directory is replaced.
  const lockDir = path.join(f.root, 'loop.lock.d');
  fs.renameSync(lockDir, `${lockDir}.replaced`);
  fs.mkdirSync(lockDir);
  f.clock.play += 30_000;
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(readJson(f.root, 'loop-state.json').playClockMs, before, 'no checkpoint after the lock was lost');
  await f.stop().catch(() => {});
  await running.catch(() => {});
  assert.equal(readJson(f.root, 'loop-state.json').playClockMs, before, 'the stop of a lock-less loop does not record it');
});

test('a resumed timed game restores its play time and never runs the clock back', {timeout: 120000}, async (t) => {
  const f = await timedFixture(t, {stopAtHand: 3});
  await f.loop.run();
  // run() returns on the stop request; the lock is released when the stop completes.
  await f.loop.requestStop();
  const recorded = readJson(f.root, 'loop-state.json').playClockMs;
  const savedEngine = readJson(f.root, 'state.json').levelClock;
  assert.ok(recorded >= savedEngine.playMs);
  // A checkpoint that got ahead of the engine's last hand start.
  const saved = recorded + 50_000;
  fs.writeFileSync(path.join(f.root, 'loop-state.json'), JSON.stringify({...readJson(f.root, 'loop-state.json'), playClockMs: saved}));
  // A loop that stops before it restores the clock writes no play time.
  const early = createGameLoop({gameDir: f.root, resolver: async () => ({player: null, upper: null, notices: []}), opts: {
    port: 0, waitMs: 0, opponentRuntime: 'policy', pace: 'instant', resultHoldSec: 0, playClockNow: () => 0}});
  await early.resume();
  await early.requestStop();
  assert.equal(readJson(f.root, 'loop-state.json').playClockMs, saved);
  // A new loop over the same game, its own clock starting from zero.
  const playStart = {now: 0};
  const resumed = createGameLoop({gameDir: f.root, resolver: async () => ({player: null, upper: null, notices: []}), opts: {
    port: 0, waitMs: 0, opponentRuntime: 'policy', pace: 'instant', resultHoldSec: 0, playClockNow: () => playStart.now,
    onPublishInvoke: () => { playStart.now += 500; },
  }});
  await resumed.resume();
  const driver = userTurnDriver(f.root, resumed, {stopAtHand: 5});
  t.after(() => driver.clear());
  await resumed.run();
  const after = readJson(f.root, 'state.json').levelClock;
  assert.ok(after.playMs >= saved, JSON.stringify({saved, after}));
  assert.ok(after.levelStartedMs >= savedEngine.levelStartedMs);
});
