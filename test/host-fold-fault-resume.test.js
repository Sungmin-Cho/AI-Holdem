// #383: the lobby journey's engine-fault step (test/browser/lobby-session-journey.mjs) on the real
// app service, game loop, relay and engine, without a browser. The host's fold meets a loop that
// fails on damaged engine state; after the bytes are restored and the game resumed, these tests
// pin what the relay and the resumed loop do with that fold. The table's side of the same paths is
// in test/table-ux.test.js (the action controller) and test/lobby-engine-fault.test.js (the
// journey's resume poll).
//
// Orders not supported. Each needs a transient fault on top of #383's paths, so these tests do not
// handle it; one showing up on CI is a known signature, not a defect of the product or of these paths:
//   - a body the app ends partway, not empty, when the relay's binding changes between two of its
//     chunks (tools/app-server.js, the forwarding loop). The answers here fit in one chunk; an empty
//     one is handled (see api). What the app does then (the chunks it passed on, as the relay wrote them,
//     and a clean end) is pinned by test/relay-proxy.test.js (#397); here such a body still fails the
//     test, with nothing of the app's own to tell it from a relay that wrote a broken answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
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
// What the budgets guarantee: they are upper bounds that catch a stalled loop or a deterministic
// regression. One wait covers the allowance of two engine children (the next decision, four),
// and a test's whole timeout stays within the CI job's limit. They do not cover the worst chain
// in which every child runs close to its own 60 s allowance in series: on such a runner the
// job's limit cuts before the test does.
const COMMAND_MS = WINDOWS ? 300000 : 180000;
const WAIT_MS = WINDOWS ? 300000 : 120000;
// How long a killed relay may take to exit (the hold on the loop's failed poll).
const GATE_MS = WINDOWS ? 30000 : 10000;
// One request to the app service. A game request the app passes to the relay first proves the
// relay (tools/relay-access.js): a listener check of up to 3 s and a process-identity read of up
// to 15 s on Windows, 10 s elsewhere (engine/process-identity.js), then the round trip.
const HTTP_MS = WINDOWS ? 60000 : 30000;
// One engine call of the loop (tools/game-loop.js childTimeoutMs, 60 s; the app's loop passes no
// --wait). From an applied host fold to the host's next open decision the loop may need four in
// a row: deal the next hand, and with the AI first to act its decision-peek and its action, and
// if the AI folds, deal once more, when the host acts first. Then the publication: WAIT_MS.
const ENGINE_CALL_MS = 60000;
const NEXT_DECISION_MS = 4 * ENGINE_CALL_MS + WAIT_MS;
const TIMEOUT = 3 * COMMAND_MS + 5 * WAIT_MS + NEXT_DECISION_MS;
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
// fetch). Once the test has killed the relay, a failure of that poll is held until the relay no
// longer answers kill(pid, 0), so the loop's recovery meets a relay that is gone and not one
// still exiting (on Windows an exiting process answers for a moment after its start time can no
// longer be read, #319 F3·F5, and the loop's identity checks would then fail on that instead of
// the damage). The loop also ends the poll at its own deadline, no earlier than `timeoutMs`
// after it started (tools/game-loop.js waitOnlyForUser, boundedRelayCall): the hold ends
// GATE_MARGIN_MS before that, gone or not, so the deadline never decides the poll's outcome.
// The first released failure records whether the relay had gone, and `onRelease()` at that moment.
const GATE_MARGIN_MS = 2000;
// How long the poll the damage goes in under must still run, within the loop's 60 s poll
// (tools/game-loop.js waitMs; the poll leaves at most 58 s of room). Path 1 kills the relay under it a
// few steps later: the exit gate and 5 s. Path 3 sends the fold, which the app forwards once it has
// proved the relay (a listener check of up to 3 s and an identity read of up to 15 s on Windows, 10 s
// elsewhere): room for two proofs, when a slow one refuses the first fold with 503 RELAY_UNAVAILABLE.
const PARK_ROOM_MS = { killed: GATE_MS + 5000, folded: WINDOWS ? 45000 : 30000 };
function relayWaits(t, { alive = (pid) => !gone(pid), base = null, now = Date.now, wait = sleep } = {}) {
  const previous = globalThis.fetch, original = base ?? previous;
  const waits = { calls: [], killed: null, released: null, onRelease: () => null };
  const wrapper = function (url, init) {
    if (!String(url).includes('/api/wait-action?')) return original.call(this, url, init);
    const start = now();
    const query = new URL(String(url)).searchParams;
    const call = { start, deadline: start + Number(query.get('timeoutMs')), decisionId: query.get('expectDecisionId'), pending: true };
    waits.calls.push(call);
    // The relay's answer, read from a copy of the body the loop reads: the action it delivered, or
    // `{ timeout: true }` at the poll's deadline (server/server.js attachWait). A poll that ends without
    // one records how it failed (the error's name).
    return original.call(this, url, init).then((response) => {
      call.read = response.clone().json().then((answer) => { call.answer = answer; }, (error) => { call.failure ??= error?.name ?? 'Error'; });
      return response;
    }).finally(() => { call.pending = false; }).catch(async (error) => {
      call.failure = error?.name ?? 'Error';
      if (waits.killed !== null) {
        while (alive(waits.killed) && now() < call.deadline - GATE_MARGIN_MS) await wait(20);
        waits.released ??= { relayGone: !alive(waits.killed), at: now(), mark: waits.onRelease() };
      }
      throw error;
    });
  };
  globalThis.fetch = wrapper;
  waits.restore = () => { if (globalThis.fetch === wrapper) globalThis.fetch = previous; };
  t.after(waits.restore);
  return waits;
}
// The pending poll the test may kill the relay under: one whose own deadline leaves room for the
// exit gate. An older poll is let run out; the loop then starts a fresh one.
const armablePoll = (calls, gateMs, now = Date.now()) =>
  calls.findLast((call) => call.pending && call.deadline - GATE_MARGIN_MS - now >= gateMs) ?? null;
const loopRows = (sessionDir) => fs.readFileSync(path.join(sessionDir, 'loop.log'), 'utf8')
  .split('\n').filter(Boolean).map((line) => JSON.parse(line));

// A heads-up cash game in which the host's decision is open, with the engine damaged under the
// engine's mutex while the loop waits on the host (as the journey does). The damage goes in only once
// the loop is parked on its relay for that decision, in a poll whose own deadline leaves `room`
// (PARK_ROOM_MS): before each poll the loop proves the relay (tools/game-loop.js waitOnlyForUser), and
// a proof that fails on a slow runner is recovered with an engine read (handleUserTurn,
// recoverServerForPublish), which would find the damage before the relay is killed (path 1) or the
// fold admitted (path 3). Until that poll ends, the loop proves nothing and reads no engine state.
async function damagedHostTurn(t, room) {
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
  const local = (url, init = {}) => fetch(url, { ...init, signal: AbortSignal.timeout(HTTP_MS) });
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
  // The app ends an answer without its body when the relay's binding changes while the answer passes
  // through it (tools/app-server.js, the forwarding loop: !access.stillBound()). The loop records a new
  // binding each time it proves the relay again, as its recovery from a failed wait does
  // (tools/game-loop.js handleUserTurn, :8353; the binding, :2365), and a transient failure of the
  // poll's proof can come at any host turn. Such an answer is `body: null`; a body that is not JSON
  // fails the test.
  const api = async (endpoint, init = {}) => {
    const response = await local(`${app.origin}/api/game/${game.gameId}/${endpoint}`,
      { ...init, headers: { ...headers, 'x-game-epoch': game.gameEpoch } });
    const text = await response.text();
    return { status: response.status, body: text === '' ? null : JSON.parse(text) };
  };
  const hostDecision = async () => (await waitFor('the host\'s open decision', async () => {
    const snapshot = await api('snapshot');
    // A dropped body (see api), like any snapshot without the decision, is read again.
    const decisionId = snapshot.body?.view?.legal?.decisionId ?? null;
    const state = app.manager.snapshot().state;
    return { done: snapshot.status === 200 && decisionId !== null && state === 'playing', value: { decisionId, status: snapshot.status, state } };
  })).decisionId;
  const fold = (decisionId, requestId) => api('action', { method: 'POST', body: JSON.stringify({ decisionId, requestId, action: 'fold' }) });
  // A game request the app refuses before it passes it to the relay, 503 RELAY_UNAVAILABLE: on a slow
  // runner the relay's proof can fail, its listener check (up to 3 s) or its identity read
  // (tools/relay-access.js:157-167; tools/app-server.js:785). The relay never saw that request: the same
  // request is sent again, and that refusal, and only it, is waited out. With `again`, an answer whose
  // body the app dropped (see api) is sent again too: a read, or a request the relay answers the same
  // way each time it meets it.
  const forwarded = (what, send, { again = false } = {}) => waitFor(what, async () => {
    const answer = await send();
    const refused = isDeepStrictEqual(answer, { status: 503, body: { code: 'RELAY_UNAVAILABLE' } });
    return { done: !refused && !(again && answer.body === null), value: answer };
  });
  // A fold whose answer may be lost, kept as it came back without judging it: the status and the
  // parsed body, or `cut` with the error name when the app ended the connection (its hostError
  // destroys a response it has begun). A timeout of this test's own budget is not caught.
  const sendFold = async (decisionId, requestId) => {
    let response;
    try {
      response = await local(`${app.origin}/api/game/${game.gameId}/action`, { method: 'POST',
        headers: { ...headers, 'x-game-epoch': game.gameEpoch }, body: JSON.stringify({ decisionId, requestId, action: 'fold' }) });
    } catch (error) { if (error.name === 'TimeoutError') throw error; return { cut: error.name }; }
    let text;
    try { text = await response.text(); } catch (error) { if (error.name === 'TimeoutError') throw error; return { status: response.status, cut: error.name }; }
    if (text === '') return { status: response.status, body: null };
    try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, text }; }
  };
  // The host's next open decision once `previous` has closed. While the loop moves on it replaces
  // state.json, and a request whose pinned read meets that replacement is refused 503
  // RELAY_UNAVAILABLE (tools/relay-access.js): that refusal, and only it, is waited out, besides an
  // answer whose body the app dropped (see api).
  const nextHostDecision = async (previous) => (await waitFor('the host\'s next open decision', async () => {
    const snapshot = await api('snapshot');
    if (snapshot.body === null) return { done: false, value: snapshot };
    if (snapshot.status !== 200) {
      assert.deepEqual(snapshot, { status: 503, body: { code: 'RELAY_UNAVAILABLE' } }, 'only a refused pinned read is waited out');
      return { done: false, value: snapshot };
    }
    const decisionId = snapshot.body?.view?.legal?.decisionId ?? null;
    const state = app.manager.snapshot().state;
    return { done: decisionId !== null && decisionId !== previous && state === 'playing', value: { decisionId, state } };
  }, NEXT_DECISION_MS)).decisionId;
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
  const status = await forwarded('the action status', () => api('action-status'), { again: true });
  assert.deepEqual({ decisionId: status.body.decisionId, requestId: status.body.requestId }, { decisionId, requestId: null });
  // #397: a game with no participants has no turn deadline (tools/session-manager.js actionTimeoutMsFor): the
  // relay's history, at rest on the host's open decision, holds that decision's frame and no frame with one.
  // The lobby engine-fault harness records the same solo store, and its frames carry none either.
  // #397 b2: and the host's snapshot of that open decision names none. #397 b5: nor does the resumed session, whose
  // loop the manager gives the limit it works out again (tools/session-manager.js recoverPaused).
  const noDeadline = async (open) => {
    const { history, turnDeadline } = JSON.parse(fs.readFileSync(path.join(sessionDir, 'ui-snapshot.json'), 'utf8'));
    assert.ok(history.some(({ payload }) => payload.view?.legal?.decisionId === open), 'the relay holds the frame of the host\'s decision');
    assert.deepEqual({ held: turnDeadline, framed: history.filter(({ payload }) => Object.hasOwn(payload, 'turnDeadline')).length }, { held: null, framed: 0 },
      'a solo game\'s loop publishes no turn deadline');
    const { body } = await forwarded('the host\'s snapshot', () => api('snapshot'), { again: true });
    assert.deepEqual({ decisionId: body.view.legal?.decisionId, turnDeadline: body.turnDeadline }, { decisionId: open, turnDeadline: null },
      'the host\'s snapshot of the open decision has no turn deadline');
  };
  await noDeadline(decisionId);
  // An older poll is let run out; the loop then proves the relay again and starts a fresh one.
  const parked = await waitFor('the loop parked on its relay for the host\'s decision', async () => {
    const call = armablePoll(waits.calls, room);
    return { done: call !== null && call.decisionId === decisionId, value: call ?? waits.calls.at(-1) ?? null };
  }, 2 * WAIT_MS);
  let damaged = null, damagedAt = null;
  damageEngineState(sessionDir, { beforeWrite: (bytes) => {
    assert.equal(app.manager.snapshot().state, 'playing');
    assert.equal(parked.pending, true, 'the loop is still parked on the poll');
    damaged = bytes;
    // The loop's log as the damage goes in: what the loop logs from here on met the damage.
    damagedAt = loopRows(sessionDir).length;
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
  return { app, sessionDir, decisionId, api, fold, forwarded, sendFold, hostDecision, nextHostDecision, noDeadline, failed, restoreAndResume, receipt, archivedAction, waits, parked, damagedAt };
}

// Path 3: how the loop met the fold the relay admitted (`admitted`, its durable receipt), from the
// relay's answers to every poll since the damage (`polled`: each read from a copy of its body, or UNREAD)
// and the loop's rows since the damage (`rows`).
//   - A poll took the fold: the one the damage went in under or, when slow proofs took the fold past
//     that poll's deadline, a later one, which the loop starts on the same decision after the timeout
//     (tools/game-loop.js handleUserTurn) without reading the engine. The relay delivered it, once: #397,
//     a poll's answer is its timeout (exactly `{ timeout: true }`, server/server.js attachWait) or carries
//     an action, and every answer that is not a timeout is counted before any is matched, so exactly one
//     poll's answer carries an action, and that one is the fold (its decision, its request and its action),
//     and no timeout beside it.
//   - No poll's answer carries it. The loop logged a wait timeout for each poll it read out, then one
//     wait error (handleUserTurn), after which it recovered and read the damage. Either every poll ran
//     out and the proof for the next one failed: the app admitted the fold between two polls, and the
//     relay keeps it accepted, for the resumed loop to drain. Or the last poll ended on the loop's own
//     deadline (boundedRelayCall, waitFor + 10 s: a TimeoutError, which handleUserTurn logs with its
//     code) before the loop read the relay's answer: an app blocked past both deadlines (a synchronous
//     identity check on Windows, engine/process-identity.js, up to 15 s) can admit the fold after the
//     relay's 60 s wait has ended (server/server.js attachWait) and then meet the loop's deadline first.
//     The relay's answer to that poll, read from the copy or lost with it, was then its timeout, and the
//     fold is accepted; or, the fold having reached that poll in time, the relay delivered it and the
//     loop lost the answer, which the copy then did not read either.
const LOOP_DEADLINE_CODE = new DOMException('', 'TimeoutError').code;
// #397 b2: a poll whose answer was never read, lost with the poll: not an answer, as a body of `null` is.
const UNREAD = Symbol('no answer read');
// The relay's answer to a wait that ran out (server/server.js attachWait): this and nothing else.
const isWaitTimeout = (answer) => answer !== null && typeof answer === 'object' && answer.timeout === true && Object.keys(answer).length === 1;
function assertLoopMetFold({ admitted, polled, rows, requestId, decisionId }) {
  const carrying = polled.filter((answer) => answer !== UNREAD && !isWaitTimeout(answer));
  if (carrying.length > 0) {
    assert.equal(carrying.length, 1, `exactly one poll's answer carries an action: ${JSON.stringify(polled)}`);
    const taker = polled.indexOf(carrying[0]);
    assert.equal(admitted.phase, 'delivered', 'the relay delivered the fold it handed to a poll');
    const { requestId: request, decisionId: decision, action, timeout } = carrying[0] ?? {};
    assert.deepEqual({ request, decision, action, timeout }, { request: requestId, decision: decisionId, action: 'fold', timeout: undefined },
      'the answer that carries an action carries the host\'s fold, and no timeout');
    assert.ok(polled.slice(0, taker).every(isWaitTimeout), `the polls before it ran out: ${JSON.stringify(polled)}`);
    return 'taken';
  }
  const waited = rows.filter((row) => row.decisionId === decisionId && (row.event === 'user-wait-timeout' || row.event === 'user-wait-error'));
  const ranOut = waited.length - 1;
  assert.ok(polled.length > 0, 'a poll was running when the damage went in');
  assert.deepEqual(waited.map((row) => row.event), [...Array(Math.max(ranOut, 0)).fill('user-wait-timeout'), 'user-wait-error'],
    `the loop timed out on each poll it read, then failed to wait: ${JSON.stringify(rows.map((row) => row.event))}`);
  assert.ok(polled.slice(0, ranOut).every(isWaitTimeout), `the polls the loop read ran out: ${JSON.stringify(polled)}`);
  if (ranOut === polled.length) {
    assert.equal(admitted.phase, 'accepted', 'no poll took the fold, so the relay never delivered it');
    return 'between polls';
  }
  assert.equal(ranOut, polled.length - 1, `one wait error, for the last poll or the next one's proof: ${JSON.stringify({ polled, waited })}`);
  assert.equal(waited.at(-1).message, LOOP_DEADLINE_CODE, 'the last poll ended on the loop\'s own deadline');
  const last = polled.at(-1);
  assert.ok(last === UNREAD || isWaitTimeout(last), `the relay's answer to the last poll was its timeout, or unread: ${JSON.stringify(polled)}`);
  assert.ok(admitted.phase === 'accepted' || (last === UNREAD && admitted.phase === 'delivered'),
    `accepted after that poll's wait ended, or delivered to it with its answer lost: ${JSON.stringify({ admitted, last })}`);
  return 'past the loop\'s deadline';
}
// The classification on recorded outcomes, among them the one only a slow Windows run reaches: the app
// blocked past the relay's wait and the loop's deadline, which then wins before the loop reads the
// relay's timeout.
test('#383 path 3 classification: how the loop met the admitted fold, from the polls\' answers and the loop\'s rows', () => {
  const decisionId = 'd-1-preflop-1', requestId = 'r-1', other = 'd-0-preflop-9';
  const row = (event, message) => ({ event, decisionId, ...(message === undefined ? {} : { message }) });
  const out = { timeout: true }, took = { requestId, decisionId, action: 'fold' };
  const meets = (phase, polled, rows) => assertLoopMetFold({ admitted: { phase, requestId, decisionId }, polled, rows, requestId, decisionId });
  assert.equal(meets('delivered', [took], []), 'taken');
  assert.equal(meets('delivered', [out, took], [row('user-wait-timeout')]), 'taken');
  assert.equal(meets('accepted', [out], [row('user-wait-timeout'), { event: 'user-wait-timeout', decisionId: other }, row('user-wait-error', 'WAIT_FAILED')]), 'between polls');
  assert.equal(meets('accepted', [UNREAD], [row('user-wait-error', LOOP_DEADLINE_CODE)]), 'past the loop\'s deadline');
  assert.equal(meets('accepted', [out, out], [row('user-wait-timeout'), row('user-wait-error', LOOP_DEADLINE_CODE)]), 'past the loop\'s deadline');
  assert.equal(meets('delivered', [out, UNREAD], [row('user-wait-timeout'), row('user-wait-error', LOOP_DEADLINE_CODE)]), 'past the loop\'s deadline');
  // And what none of the ways allows.
  // #397: a second answer that carries an action, whether the same fold again or another request's, and
  // an answer that carries another action of the same request.
  assert.throws(() => meets('delivered', [took, took], []), /exactly one poll's answer carries an action/);
  assert.throws(() => meets('delivered', [out, took, { ...took, requestId: 'r-2' }], [row('user-wait-timeout')]), /exactly one poll's answer carries an action/);
  assert.throws(() => meets('delivered', [{ ...took, action: 'call' }], []), /carries the host's fold/);
  assert.throws(() => meets('delivered', [{ ...took, requestId: 'r-2' }], []), /carries the host's fold/);
  // #397 b1: an answer that carries an action without its request, after the fold or alone, and a timeout
  // that carries an action, are each counted as carrying one.
  assert.throws(() => meets('delivered', [took, { decisionId, action: 'call' }], []), /exactly one poll's answer carries an action/);
  assert.throws(() => meets('delivered', [{ decisionId, action: 'fold' }], []), /carries the host's fold/);
  assert.throws(() => meets('delivered', [{ ...out, action: 'call' }, took], [row('user-wait-timeout')]), /exactly one poll's answer carries an action/);
  assert.throws(() => meets('accepted', [{ ...out, action: 'call' }], [row('user-wait-timeout'), row('user-wait-error', 'WAIT_FAILED')]), /delivered the fold/);
  // #397 b2: the host's own fold with a timeout beside it is no answer of the relay's, and neither is a body
  // of `null`, which is not a poll that was never read.
  assert.throws(() => meets('delivered', [{ ...took, timeout: true }], []), /and no timeout/);
  assert.throws(() => meets('delivered', [{ ...took, timeout: false }], []), /and no timeout/);
  assert.throws(() => meets('delivered', [null], []), /carries the host's fold/);
  assert.throws(() => meets('delivered', [took, null], []), /exactly one poll's answer carries an action/);
  assert.throws(() => meets('accepted', [null], [row('user-wait-error', LOOP_DEADLINE_CODE)]), /delivered the fold/);
  assert.throws(() => meets('delivered', [out], [row('user-wait-timeout'), row('user-wait-error', 'WAIT_FAILED')]), /never delivered/);
  assert.throws(() => meets('accepted', [UNREAD], [row('user-wait-error', 'WAIT_FAILED')]), /own deadline/);
  assert.throws(() => meets('accepted', [UNREAD], [row('user-wait-timeout'), row('user-wait-error', LOOP_DEADLINE_CODE)]), /ran out/);
  assert.throws(() => meets('accepted', [UNREAD, out], [row('user-wait-error', LOOP_DEADLINE_CODE)]), /one wait error/);
  assert.throws(() => meets('delivered', [out], [row('user-wait-error', LOOP_DEADLINE_CODE)]), /answer lost/);
  assert.throws(() => meets('accepted', [out], [row('user-wait-timeout')]), /failed to wait/);
  assert.throws(() => meets('accepted', [{ requestId: 'r-2', decisionId }], []), /delivered the fold/);
});

// The hold above, without the loop, on a controlled clock: a killed relay that has gone releases
// the poll's failure at once; one that stays alive releases it at the cutoff, GATE_MARGIN_MS
// before the poll's own deadline; and a poll is armable only while it leaves room for the gate.
test('#383 path 1 gate: a held poll failure is released when the relay has gone, or at the cutoff before the poll\'s deadline', { timeout: 30000 }, async (t) => {
  for (const exitsAfterMs of [null, 500]) {
    let at = 1_700_000_000_000, sleeps = 0, exitAt = null;
    const now = () => at;
    const wait = async (ms) => { if (++sleeps > 10000) throw new Error('the hold slept 10000 times'); at += ms; };
    const fails = [];
    const base = () => new Promise((_, reject) => { fails.push(reject); });
    const waits = relayWaits(t, { base, now, wait, alive: () => exitAt === null || at < exitAt });
    const timeoutMs = 60000, start = at, cutoff = start + timeoutMs - GATE_MARGIN_MS;
    const poll = fetch(`http://127.0.0.1:9/api/wait-action?expectDecisionId=d-1-preflop-1&timeoutMs=${timeoutMs}`);
    assert.equal(armablePoll(waits.calls, 10000, cutoff - 10000), waits.calls[0], 'room for a 10 s gate until 10 s before the cutoff');
    assert.equal(armablePoll(waits.calls, 10000, cutoff - 10000 + 1), null, 'and none after');
    at += 1000;
    waits.killed = 2 ** 22;
    if (exitsAfterMs !== null) exitAt = at + exitsAfterMs;
    fails[0](new TypeError('fetch failed'));
    await assert.rejects(poll, /fetch failed/);
    assert.deepEqual({ relayGone: waits.released.relayGone, at: waits.released.at - start },
      exitsAfterMs === null ? { relayGone: false, at: cutoff - start } : { relayGone: true, at: 1000 + exitsAfterMs });
    waits.restore();
  }
});

test('#383 path 1: a fold refused while the loop fails is received after resume, on the same open decision', { timeout: TIMEOUT }, async (t) => {
  const game = await damagedHostTurn(t, PARK_ROOM_MS.killed);
  // A relay fault while the host waits: the loop's recovery read finds the damage before any fold.
  // Kill the relay while the loop is parked on it, under the poll the damage went in under, whose
  // deadline still leaves room for the relay to exit, so the loop learns of the fault from that
  // poll's failure.
  const armed = game.parked;
  assert.equal(armablePoll([armed], GATE_MS), armed, 'the poll still leaves room for the exit gate');
  const lock = JSON.parse(fs.readFileSync(path.join(game.sessionDir, 'lock.json'), 'utf8'));
  assert.ok(Number.isSafeInteger(lock.serverPid) && lock.serverPid > 0 && lock.serverPid !== process.pid);
  game.waits.onRelease = () => loopRows(game.sessionDir).length;
  game.waits.killed = lock.serverPid;
  process.kill(lock.serverPid, 'SIGKILL');
  await game.failed();
  assert.ok(armed.pending === false && game.waits.released !== null, 'the killed poll failed and was released');
  assert.equal(game.waits.released.relayGone, true, `the relay had gone before the loop learnt of the fault: ${JSON.stringify(game.waits.released)}`);
  const rows = loopRows(game.sessionDir);
  // From the hold's release on: an earlier wait (a listener-ownership probe on a slow runner) may have
  // failed and been recovered before the loop parked on the poll this test kills.
  const { mark } = game.waits.released;
  const waitError = rows.findIndex((row, index) => index >= mark && row.event === 'user-wait-error');
  const recovered = rows.findIndex((row, index) => index > waitError && row.event === 'server-recovered');
  // The poll failed on the relay's socket, after the hold: a poll ended by its deadline would be
  // logged with the deadline's own code (a TimeoutError), and before the hold was released.
  assert.ok(waitError >= mark, `the loop logged a wait error after the hold: ${JSON.stringify(rows.slice(-12))}`);
  assert.equal(rows[waitError].message, 'WAIT_FAILED', 'the poll failed on the relay socket, not on its deadline');
  assert.ok(recovered > waitError, `the loop recovered the relay before it read the damage: ${JSON.stringify(rows.slice(-12).map((row) => row.event))}`);
  // The fold arrives while the loop is down: refused without cancellation proof, so the table
  // keeps the request and offers its retry.
  const requestId = randomUUID();
  const refused = await game.fold(game.decisionId, requestId);
  assert.deepEqual(refused, { status: 409, body: { code: 'GAME_PAUSED' } });
  await game.restoreAndResume();
  // The same decision is open again, and the relay never received the fold.
  assert.equal(await game.hostDecision(), game.decisionId);
  await game.noDeadline(game.decisionId);
  const status = await game.forwarded('the action status', () => game.api('action-status'), { again: true });
  assert.equal(status.status, 200);
  assert.deepEqual({ decisionId: status.body.decisionId, requestId: status.body.requestId, phase: status.body.phase ?? null },
    { decisionId: game.decisionId, requestId: null, phase: 'unreceived' });
  // The retry, with the original request, is accepted and the resumed loop applies it. Its answer is the
  // acceptance, or a 200 whose body the app dropped (see api; not sent again, as the loop may have
  // applied the fold meanwhile): the receipt below shows the relay took it.
  const retried = await game.forwarded('the retry\'s answer', () => game.fold(game.decisionId, requestId));
  assert.ok([{ status: 200, body: { ok: true } }, { status: 200, body: null }].some((form) => isDeepStrictEqual(retried, form)), JSON.stringify(retried));
  const applied = await waitFor('the retried fold to be applied', async () => {
    const row = game.receipt();
    return { done: row.requestId === requestId && row.phase === 'consumed', value: row };
  });
  assert.equal(applied.decisionId, game.decisionId);
  assert.equal((await game.archivedAction(game.decisionId)).action, 'fold');
});

test('#383 path 3: a fold accepted before the loop failed is applied after resume, and its retry is STALE_DECISION', { timeout: TIMEOUT }, async (t) => {
  const game = await damagedHostTurn(t, PARK_ROOM_MS.folded);
  // The relay accepts the fold; the loop's step reads the damage and fails. The table lost this
  // response: it holds the request with only a retry on offer.
  // The relay wakes the loop's wait before it answers the POST (server/server.js), so the loop
  // may fail and end the relay before that answer has passed through the app. The relay's
  // durable receipt, not the answer, is the proof of admission, and it is checked first.
  const requestId = randomUUID();
  // A refusal before the app passed the fold on (the relay's proof failed) is sent again, as the table's
  // retry would; the first answer that got past the proxy is the one classified below.
  const sent = await game.forwarded('the fold\'s first answer', () => game.sendFold(game.decisionId, requestId));
  await game.failed();
  const admitted = game.receipt();
  assert.deepEqual({ requestId: admitted.requestId, decisionId: admitted.decisionId }, { requestId, decisionId: game.decisionId });
  assert.ok(['accepted', 'delivered'].includes(admitted.phase), `the receipt holds the fold, not yet applied: ${JSON.stringify(admitted)}`);
  // Then how the loop met it (assertLoopMetFold). Every poll since the damage expected the host's
  // decision, and each has ended: with the relay's answer (read from a copy of its body), or failed.
  const since = game.waits.calls.slice(game.waits.calls.indexOf(game.parked));
  assert.ok(since.every((call) => call.decisionId === game.decisionId && !call.pending), `every poll since the damage expected the host's decision and ended: ${JSON.stringify(since)}`);
  await Promise.all(since.map((call) => call.read));
  assert.ok(since.every((call) => (call.answer === undefined) !== (call.failure === undefined)),
    `each poll ended with the relay's answer or failed: ${JSON.stringify(since.map(({ answer, failure }) => ({ answer, failure })))}`);
  const polled = since.map((call) => (call.answer === undefined ? UNREAD : call.answer));
  assertLoopMetFold({ admitted, polled, rows: loopRows(game.sessionDir).slice(game.damagedAt), requestId, decisionId: game.decisionId });
  // Only then the answer: the relay's acceptance, or one of the ways the app (tools/app-server.js)
  // loses it when the relay goes — a 200 whose body it withholds once the binding is gone, a
  // 409 APP_UNAVAILABLE when the relay connection fails before its answer, or a connection it ends.
  const answers = [{ status: 200, body: { ok: true } }, { status: 200, body: null },
    { status: 409, body: { code: 'APP_UNAVAILABLE' } }, { cut: 'TypeError' }, { status: 200, cut: 'TypeError' }];
  assert.ok(answers.some((form) => isDeepStrictEqual(sent, form)), `the first answer was the acceptance or lost on its way: ${JSON.stringify(sent)}`);
  await game.restoreAndResume();
  // The resumed loop applies the fold the relay had accepted: the decision closes on its own.
  const applied = await waitFor('the accepted fold to be applied', async () => {
    const row = game.receipt();
    return { done: row.requestId === requestId && row.phase === 'consumed', value: row };
  });
  assert.equal(applied.decisionId, game.decisionId);
  assert.equal((await game.archivedAction(game.decisionId)).action, 'fold', 'the engine applied the host\'s fold');
  // The decision has closed: the loop moves on to the host's next open decision and parks there,
  // so the retry below meets the relay at rest, not the next hand's state writes.
  const next = await game.nextHostDecision(game.decisionId);
  assert.notEqual(next, game.decisionId);
  await game.noDeadline(next);
  // The table's retry of that request now meets a closed decision.
  // (An answer whose body the app dropped is sent again: the relay answers a closed decision's request
  // the same way each time.)
  assert.deepEqual(await game.forwarded('the retry\'s answer', () => game.fold(game.decisionId, requestId), { again: true }), { status: 409, body: { ok: false, code: 'STALE_DECISION' } });
  assert.equal(game.receipt().phase, 'consumed');
});
