import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createGameLoop } from '../tools/game-loop.js';
import {
  WIN32_SCALE, HU_BUST_DECK, cliJson, coachInvocations, decisionIdOfMessage, makeAdapter, makeCoachAdapter, postUserAction,
  putUserOnTheButton, readJson, resolverForCoach, startRun, tmpGame, waitForUserSnapshot, writeLoopStateFixture,
} from './helpers/game-loop-fixtures.mjs';

// Design D10/G8: the last hand's coach starts before the result-wait cutoff and
// gets a bounded wait. A generation inside the wait is published before the
// cutoff; a longer one is neither cancelled by the wait nor re-reserved — the
// existing cutoff path takes it from there.
//
// #462: when the generation ends is decided by an event, not by a real-time gate that races the runner. `releaseOn`
// 'reserve': it ends as soon as the coach is reserved — inside any bounded wait. 'clock': it stays held until the
// result-wait clock has started, so the wait that ended first cannot have been waiting for it (a wait that did wait
// for it never ends: the test fails by timeout).
async function lastHand(t, { releaseOn, waitMs }) {
  const gameDir = tmpGame();
  const init = await cliJson(gameDir, ['init', '--ai', '1', '--stack', '100']);
  putUserOnTheButton(gameDir);
  const started = await cliJson(gameDir, ['step', '--new-hand', '--deck', HU_BUST_DECK]);
  assert.equal(started.next.toAct, 'user');
  writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'playing', handNo: 1 });
  const events = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const finish = () => { events.push({ at: Date.now(), what: 'coach-done' }); release(); };
  const upper = makeCoachAdapter({
    rounds: [{ gate, raw: JSON.stringify({ handNo: 1, text: '마지막 핸드 결정을 평가했습니다.' }) }],
  });
  const player = makeAdapter({ onDecide: (input) => ({ raw: JSON.stringify({ decisionId: decisionIdOfMessage(input.message), action: 'call' }) }) });
  const calls = [];
  const loop = createGameLoop({
    gameDir,
    resolver: resolverForCoach(player, upper),
    opts: {
      port: 0, waitMs: 40, lastHandCoachWaitMs: waitMs,
      // The result-wait clock starts when the bounded wait ends.
      onFinalizationDeadline: () => {
        events.push({ at: Date.now(), what: 'clock', terminations: upper.terminations.length, starts: upper.starts.length });
        if (releaseOn === 'clock') finish();
      },
      onCoachInvoke: (args) => {
        calls.push({ kind: 'coach', args });
        if (args[0] === 'reserve') events.push({ at: Date.now(), what: 'reserve' });
        if (args[0] === 'reserve' && releaseOn === 'reserve') finish();
        if (args[0] === 'finalize-cutoff') events.push({ at: Date.now(), what: 'cutoff', terminations: upper.terminations.length });
      },
    },
  });
  t.after(() => { release(); return loop.requestStop().catch(() => {}); });
  await loop.resume();
  const running = startRun(loop);
  const { lock, snapshot } = await waitForUserSnapshot(gameDir);
  const startedAt = Date.now();
  await postUserAction(lock, { decisionId: snapshot.view.legal.decisionId, action: 'raise', amount: snapshot.view.legal.maxRaiseTo });
  assert.equal((await running).phase, 'done');
  return { gameDir, upper, calls, events, startedAt };
}

test('a last-hand coach that finishes inside the wait is published before the cutoff', { timeout: 60_000 * WIN32_SCALE }, async (t) => {
  // The wait is only an upper bound here: the generation ends as soon as it is reserved.
  const { gameDir, calls, events, upper } = await lastHand(t, { releaseOn: 'reserve', waitMs: 5_000 * WIN32_SCALE });
  const done = events.find((row) => row.what === 'coach-done');
  const clock = events.find((row) => row.what === 'clock');
  assert.ok(done && clock && done.at <= clock.at, `the clock started after the coach finished: ${JSON.stringify(events)}`);
  const note = readJson(path.join(gameDir, 'ui-snapshot.json')).coach.find((row) => row.handNo === 1);
  assert.equal(note.unavailable, undefined);
  assert.equal(note.text, '마지막 핸드 결정을 평가했습니다.');
  assert.equal(upper.starts.length, 1);
  assert.equal(coachInvocations(calls, 'reserve').length, 1);
});

const WAIT_SLACK_MS = 3_000 * WIN32_SCALE;

test('a longer last-hand coach is not cancelled by the wait and not reserved again', { timeout: 60_000 * WIN32_SCALE }, async (t) => {
  const { calls, events, upper, startedAt } = await lastHand(t, { releaseOn: 'clock', waitMs: 400 });
  const clock = events.find((row) => row.what === 'clock');
  assert.ok(clock, JSON.stringify(events));
  assert.ok(clock.at - startedAt >= 400, 'the clock started only after the bounded wait');
  assert.equal(clock.starts, 1, 'the generation was running when the wait ended');
  // The wait is the configured 400 ms, not a longer one: the clock starts within WAIT_SLACK_MS of the wait's own
  // 400 ms after the coach was reserved. A one-sided margin (a slow runner only adds to it); it is 3 s on the POSIX
  // runners that carry it, where a wait of 5 s or the generation's end (never, here) would exceed it.
  const reserved = events.find((row) => row.what === 'reserve');
  assert.ok(reserved && clock.at - reserved.at <= 400 + WAIT_SLACK_MS, `the wait outlasted its 400 ms: ${JSON.stringify(events)}`);
  const done = events.find((row) => row.what === 'coach-done');
  assert.ok(done && clock.at <= done.at, 'the bounded wait ended before the slow generation did');
  assert.equal(clock.terminations, 0, 'the wait itself cancelled nothing');
  assert.equal(upper.starts.length, 1, 'one generation for the last hand');
  assert.equal(coachInvocations(calls, 'reserve').length, 1);
});
