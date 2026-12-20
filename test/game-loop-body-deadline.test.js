// #382: the game loop's five local relay reads — the request and the read of its body end at the
// site's own deadline (and, for the long poll, at its pause or stop), whatever the response does
// with the abort. PR 377 (#374) saw a body read that the abort did not end wait about 300 s.
//
// Each site is driven through the real loop, in this process, against its real relay child. A
// wrapper around globalThis.fetch picks requests and stalls one stage of each:
//   body       headers at once, then a body that never ends (the read is witnessed: the stream has
//              highWaterMark 0, so its pull runs only once the body is read)
//   request    a fetch that never settles
//   delivered  the real request (the relay answers it), then a body that never ends
//   held       a request that is pending until the test sends its headers, then a body that never ends (#392)
// and answers the request's abort in one of four ways:
//   ignores  not at all — the stall seen in CI. Before #382 the site never ended.
//   honours  fails with the signal's reason, as undici does — what the site saw before #382
//            whenever the abort reached it. The control: what follows a deadline is the same.
//   answers  fails with a TypeError of its own during the abort (wait-action only), and
//   next     the same one check phase later (an immediate queued during the abort): an answer before
//            the call's own end keeps its outcome, as before.
//   late     fails with a TypeError of its own two check phases later (wait-action only): the call
//            has ended by then, with its own reason. This is the bound #382 adds.
// A site is judged only after its stalled stage was reached, and every test joins the loop's own
// operation, within a bound, before it ends. Every stall is failed by the test itself when the test
// ends, so a run against the old code unwinds too.
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { ChildProcess, spawn } from 'node:child_process';
import { getEventListeners } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { processStartTime } from '../engine/state.js';
import { createGameLoop } from '../tools/game-loop.js';
import { resolveSessionReference } from '../tools/reference-source.js';
import {
  ROOT, SERVER, WIN32_SCALE, TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
  finalizingLoop, initGame, makeAdapter, makeCoachAdapter, readJson, resolverFor, seedFinishedGame, terminateIfAlive, tmpGame,
  waitFor, writeLoopStateFixture,
} from './helpers/game-loop-fixtures.mjs';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

// Room for the loop's own work around a deadline (a child spawn, a publish, an identity probe).
// A bound, not a latency claim: what it rules out is the minutes a stalled body used to take.
const SLACK_MS = 4_000 * WIN32_SCALE;
// How long a site may take to reach its stalled stage (a bootstrap, a resume, a first hand).
const REACH_MS = 20_000 * WIN32_SCALE;
// The local probe budget for ①–③: short enough to keep these tests quick, long enough that the loop's
// other, real probes (the ones not stalled) still answer within it on a slow runner.
const PROBE_MS = process.platform === 'win32' ? 3_000 : 1_000;
// How long the stop and the loop's own operation may take to end once every stall is released.
const UNWIND_MS = 60_000 * WIN32_SCALE;
// How much sooner than its delay, by performance.now(), a named timer may abort its request (#390). Node arms
// and fires timers on libuv's loop clock in whole milliseconds; rounding alone makes a timer less than 1 ms
// early. On Linux that clock is CLOCK_MONOTONIC_COARSE (when its resolution is 1 ms or finer): it stays at the
// last tick, so it trails the precise clock performance.now() reads by up to a tick, and by more when a VM runs
// that tick late, and a timer armed while it trails fires early by the difference. CI saw a 1 s deadline abort
// under 999 ms after it was armed, which rounding cannot explain. Work in this process delays a timer and does
// not make it early. 50 ms is a practical tolerance, not a proven maximum of that lag: far above a tick or a
// few, and far below what this bound is for — a timer at half the budget ends 500 ms early on the shortest
// budget here (1 s).
const TIMER_CLOCK_SLACK_MS = 50;

// The relay calls' named deadline timers (`expireRelayCall`), cancel listeners (`cancelRelayCall`) and
// fallbacks (`endRelayCall`, the immediate a deadline or a cancel queues right after its abort), seen through
// the globals the loop calls, so a test can tell which timer belongs to which request, with what budget,
// which timer ended it, whether the call ended at its fallback, and that each call left nothing behind. A call adds its cancel listener and
// then arms its timer, and sends its request in the same step: the timer records the listeners added just
// before it, and the next request claims the timer. The old code has neither name: there the tests that need
// them fail, and the controls check outcomes only.
const relayCalls = (() => {
  let timers = [];
  let byHandle = new WeakMap();
  let firing = null;
  let added = [];          // every named listener added since the last reset: { target, type, listener }
  let unclaimed = [];      // named listeners added since the last named timer
  let aborted = null;      // the stall whose request is being aborted in this step
  const handles = new Set(); // named timers not yet fired or cleared, whatever a test reset
  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realSetImmediate = globalThis.setImmediate;
  const realClearImmediate = globalThis.clearImmediate;
  const fallbacks = new WeakMap();
  globalThis.setTimeout = function setTimeout(callback, delay, ...rest) {
    if (callback?.name !== 'expireRelayCall') return realSetTimeout(callback, delay, ...rest);
    const timer = { armedAt: performance.now(), delay, state: 'started', claimed: false, claimable: true, cancels: unclaimed };
    unclaimed = [];
    // The call sends its request in the same step it arms the timer: past that step the timer is nobody's.
    queueMicrotask(() => { timer.claimable = false; });
    const handle = realSetTimeout((...args) => {
      timer.state = 'fired';
      handles.delete(handle);
      firing = timer;
      try { return callback(...args); } finally { firing = null; }
    }, delay, ...rest);
    byHandle.set(handle, timer);
    handles.add(handle);
    timers.push(timer);
    return handle;
  };
  globalThis.clearTimeout = function clearTimeout(handle) {
    const timer = handle && typeof handle === 'object' ? byHandle.get(handle) : undefined;
    if (timer?.state === 'started') timer.state = 'cleared';
    handles.delete(handle);
    return realClearTimeout(handle);
  };
  // A call queues its fallback in the same step as the abort of its request: the stall that saw that abort
  // owns it.
  globalThis.setImmediate = function setImmediate(callback, ...rest) {
    if (callback?.name !== 'endRelayCall') return realSetImmediate(callback, ...rest);
    const fallback = { state: 'queued' };
    if (aborted) { aborted.fallback = fallback; aborted = null; }
    const handle = realSetImmediate((...args) => { fallback.state = 'ran'; return callback(...args); }, ...rest);
    fallbacks.set(handle, fallback);
    return handle;
  };
  globalThis.clearImmediate = function clearImmediate(handle) {
    const fallback = handle && typeof handle === 'object' ? fallbacks.get(handle) : undefined;
    if (fallback?.state === 'queued') fallback.state = 'cleared';
    return realClearImmediate(handle);
  };
  const realAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function addEventListener(type, listener, ...rest) {
    if (listener?.name === 'cancelRelayCall') {
      const entry = { target: this, type, listener };
      added.push(entry);
      unclaimed.push(entry);
    }
    return realAdd.call(this, type, listener, ...rest);
  };
  // What is still attached is read from the targets themselves, not from a model of add and remove.
  const stillAttached = ({ target, type, listener }) => getEventListeners(target, type).includes(listener);
  return {
    reset() { timers = []; byHandle = new WeakMap(); added = []; unclaimed = []; aborted = null; },
    // Called by a stall as its request is aborted; the claim lapses at the end of this step.
    aborting(stall) {
      aborted = stall;
      queueMicrotask(() => { if (aborted === stall) aborted = null; });
    },
    // After each test (its assertions have run): a deadline timer or a cancel listener a broken call left
    // behind is not left to keep the process alive or to hold its signal.
    dispose() {
      for (const handle of handles) realClearTimeout(handle);
      handles.clear();
      for (const entry of added) if (stillAttached(entry)) entry.target.removeEventListener(entry.type, entry.listener);
      added = [];
      unclaimed = [];
    },
    // The named timer armed for the request being sent now: armed in this same step, still running, and not
    // claimed by an earlier request.
    claim() {
      const timer = timers.at(-1);
      if (!timer || timer.claimed || !timer.claimable || timer.state !== 'started') return null;
      timer.claimed = true;
      return timer;
    },
    firing: () => firing,
    stillAttached,
    leftover: () => ({
      armed: timers.length,
      pending: timers.filter((timer) => timer.state === 'started').length,
      attached: added.filter(stillAttached).length,
    }),
  };
})();

afterEach(() => relayCalls.dispose());

// Wraps globalThis.fetch until the test ends. `match({ url, headers }, index)` picks the requests to
// stall (`index` counts the requests it was asked about). Returns the stalls, in call order.
function stallRequests(t, match, { stage = 'body', answer, status = 200 } = {}) {
  const realFetch = globalThis.fetch;
  const stalls = [];
  let asked = 0;
  let closing = false;
  globalThis.fetch = (url, init = {}) => {
    // Every request claims the named timer armed for it, if any, so no request can borrow another's.
    const armed = relayCalls.claim();
    const request = { url: new URL(String(url)), headers: new Headers(init.headers) };
    if (!match(request, asked++)) return realFetch(url, init);
    // A request that would stall after the test began to unwind fails at once instead.
    if (closing) return Promise.reject(new TypeError('the test is unwinding'));
    const stall = { url: request.url, calledAt: performance.now(), armed, answer, enteredAt: null, bodyReadAt: null,
      abortedAt: null, abortedBy: null, reason: undefined, reply: null, fallback: null };
    let fail;
    const released = new Promise((_, reject) => { fail = reject; });
    released.catch(() => {});
    stall.release = (reason = new TypeError('stalled by the test')) => fail(reason);
    const onAbort = () => {
      relayCalls.aborting(stall);
      stall.abortedAt ??= performance.now();
      stall.abortedBy = relayCalls.firing();
      stall.reason = init.signal.reason;
      if (answer === 'honours') stall.release(init.signal.reason);
      if (answer === 'answers') stall.release(new TypeError('terminated'));
      if (answer === 'next') setImmediate(() => stall.release(new TypeError('terminated')));
      if (answer === 'late') setImmediate(() => setImmediate(() => stall.release(new TypeError('terminated'))));
    };
    init.signal?.addEventListener('abort', onAbort, { once: true });
    // A request that is never aborted (the old code drops an unread one) would keep the observer.
    stall.detach = () => init.signal?.removeEventListener('abort', onAbort);
    stalls.push(stall);
    if (stage === 'request') {
      stall.enteredAt = stall.calledAt;
      return released;
    }
    const stalledBody = (code) => new Response(new ReadableStream({
      pull() {
        stall.bodyReadAt ??= performance.now();
        stall.enteredAt ??= stall.bodyReadAt;
        return released;
      },
    }, { highWaterMark: 0 }), { status: code, headers: { 'content-type': 'application/json' } });
    if (stage === 'held') {
      // #392: the request is pending until the test sends the headers (`sendHeaders`), then its body never ends.
      stall.enteredAt = stall.calledAt;
      return new Promise((resolve, reject) => {
        stall.sendHeaders = () => resolve(stalledBody(status));
        released.catch(reject);
      });
    }
    if (stage === 'body-held') {
      // #392: the headers arrive at once; the body read waits until the test sends the body (`sendBody(text)`), which
      // then completes.
      let send;
      const sent = new Promise((resolve) => { send = resolve; });
      stall.sendBody = (text) => send(text);
      let done = false;
      return Promise.resolve(new Response(new ReadableStream({
        async pull(controller) {
          stall.bodyReadAt ??= performance.now();
          stall.enteredAt ??= stall.bodyReadAt;
          if (done) { controller.close(); return; }
          const text = await Promise.race([sent, released]);
          controller.enqueue(new TextEncoder().encode(text));
          done = true;
        },
      }, { highWaterMark: 0 }), { status, headers: { 'content-type': 'application/json' } }));
    }
    if (stage === 'delivered') {
      // The relay's real reply is read whole (it is small and complete), kept for the test, and replaced by a
      // body that never ends.
      // Raced against the test's own release, so unwinding frees the loop even while the real request or its
      // read is still pending.
      return Promise.race([realFetch(url, init).then(async (real) => {
        stall.reply = { status: real.status, body: JSON.parse(await real.text()), at: performance.now() };
        return stalledBody(real.status);
      }), released]);
    }
    return Promise.resolve(stalledBody(status));
  };
  stalls.close = () => {
    closing = true;
    for (const stall of stalls) stall.release();
  };
  t.after(() => {
    stalls.close();
    for (const stall of stalls) stall.detach();
    globalThis.fetch = realFetch;
  });
  return stalls;
}

// Settles `pending` or gives up at `ms`; leaves no timer behind.
async function settledWithin(pending, ms) {
  let timer;
  const late = new Promise((resolve) => { timer = setTimeout(resolve, ms, { late: true }); });
  try {
    return await Promise.race([
      pending.then((value) => ({ value, at: performance.now() }), (error) => ({ error, at: performance.now() })),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

const describe = (outcome, from) => (outcome.late ? 'still pending'
  : `${outcome.error ? `${outcome.error.code ?? outcome.error.name}` : 'resolved'} after ${Math.round(outcome.at - from)} ms`);

function eventLog() {
  const events = [];
  return { events, log: (record) => events.push({ ...record, seenAt: performance.now() }) };
}

// The stalled stage was reached within REACH_MS, or the test fails here (it still unwinds).
const reached = (stalls, what, ms = REACH_MS) => waitFor(() => stalls[0]?.enteredAt != null, `${what} was never reached`, ms);

// Stop first, then let every stall go, then join the stop and the loop's own operation: a run against
// the old code is still inside its stalled read and ends only once the stall does. The join is bounded, so
// a request the test does not own cannot hold the test past it, and a failed stop fails the test.
async function unwind(loop, operation, stalls) {
  const stopping = loop.requestStop();
  stopping.catch(() => {});
  stalls.close();
  const joined = await settledWithin(Promise.allSettled([stopping, operation ?? Promise.resolve()]), UNWIND_MS);
  assert.ok(!joined.late, 'the stop and the loop\'s operation ended once every stall was released');
  const [stop] = joined.value;
  if (stop.status === 'rejected') throw stop.reason;
}

// The test's own cleanup of a loop (a hook, so it also runs when the setup fails): bounded like `unwind`, so a
// stop that never settles cannot hold the file. A failed or late stop has already failed the test in `unwind`
// when the test got that far.
const stopWithin = (loop) => settledWithin(Promise.resolve().then(() => loop.requestStop()), UNWIND_MS);

// Once the loop has its named fallback: a stall that ignored the abort, or answered after the fallback, was
// ended by the call's fallback; one that answered first had its fallback cleared when the call ended.
function assertFallback(stall) {
  const endsAtFallback = stall.answer === 'ignores' || stall.answer === 'late';
  assert.ok(stall.fallback, 'the abort queued the call\'s fallback');
  assert.equal(stall.fallback.state, endsAtFallback ? 'ran' : 'cleared',
    endsAtFallback ? 'the call ended at its fallback' : 'the stage answered first, and the call cleared its fallback');
}

// The stalled request was ended by the abort of its own deadline: the site's reason, and — once the loop
// has its named timer — the timer armed for this very call, with exactly the site's budget, did it, and not
// much sooner than that budget after it was armed. `helper` requires the named timer (the tests that fail
// on the old code); the controls check it only when it is there.
function assertDeadlineAbort(stall, { budgetMs, reasonName, helper = true }) {
  assert.ok(stall.abortedAt != null, 'the stalled request was aborted');
  assert.equal(stall.reason?.name, reasonName, `the abort carries the site's own reason (${stall.reason?.name})`);
  if (helper || stall.armed) {
    assert.ok(stall.armed, 'the request\'s own call armed its named deadline timer');
    assert.equal(stall.armed.delay, budgetMs, 'with the site\'s budget');
    assert.equal(stall.abortedBy, stall.armed, 'and that timer aborted the request');
    assert.ok(stall.abortedAt - stall.armed.armedAt >= budgetMs - TIMER_CLOCK_SLACK_MS,
      `no sooner than the budget, within the timer clock's slack (${(stall.abortedAt - stall.armed.armedAt).toFixed(1)} ms)`);
    assertFallback(stall);
  }
  assert.ok(stall.abortedAt - stall.calledAt < budgetMs + SLACK_MS,
    `at the deadline (${Math.round(stall.abortedAt - stall.calledAt)} ms after the request)`);
}

// Every named timer was cleared or fired, and every named listener was removed from the target it was
// added to. `helper` requires that the calls were seen at all.
function assertNothingLeft({ helper = true } = {}) {
  const left = relayCalls.leftover();
  if (helper) assert.ok(left.armed >= 1, 'the relay calls armed their named deadline timers');
  assert.equal(left.pending, 0, 'every relay call\'s deadline timer was cleared or fired');
  assert.equal(left.attached, 0, 'no relay call\'s cancel listener is still attached to its cancel signal');
}

const ended = (outcome, from, budgetMs, what) => {
  assert.ok(!outcome.late, `${what} ended (${describe(outcome, from)})`);
  assert.ok(outcome.at - from < budgetMs + SLACK_MS, `${what} ended at the deadline (${describe(outcome, from)})`);
};

// ① serverHealthy — the startup loop's health probe (the only health request without the token).
for (const stage of ['body', 'request']) {
  for (const answer of ['ignores', 'honours']) {
    test(`#382 ① serverHealthy: a stalled health ${stage} ends at the probe deadline and startup asks again and succeeds (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
      relayCalls.reset();
      const helper = answer === 'ignores';
      const gameDir = tmpGame();
      const probeMs = PROBE_MS;
      // A startup window with room for the stalled probe's deadline and the retry on a slow runner.
      const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
        port: 0, waitMs: 0, localHttpProbeMs: probeMs, serverStartMs: 60_000 * WIN32_SCALE,
        scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      } });
      t.after(() => stopWithin(loop));
      const health = [];
      const stalls = stallRequests(t, ({ url, headers }) => {
        if (url.pathname !== '/api/health' || headers.has('x-session-token')) return false;
        health.push(performance.now());
        return health.length === 1;
      }, { answer, stage });
      const booting = loop.bootstrap({ ai: 1, stack: 100 });
      booting.catch(() => {});
      let outcome;
      try {
        await reached(stalls, `the first health probe's ${stage}`);
        outcome = await settledWithin(booting, probeMs + REACH_MS);
      } finally {
        await unwind(loop, booting, stalls);
      }
      assert.ok(!outcome.late, `the startup ended (${describe(outcome, stalls[0].calledAt)})`);
      assert.equal(outcome.error, undefined, describe(outcome, stalls[0].calledAt));
      assert.ok(health.length >= 2, 'the startup loop asked again');
      assert.ok(health[1] - stalls[0].calledAt < probeMs + SLACK_MS, 'the next probe followed the stalled one\'s deadline');
      assertDeadlineAbort(stalls[0], { budgetMs: probeMs, reasonName: 'AbortError', helper });
      assertNothingLeft({ helper });
    });
  }
}

// ② requestSnapshot — the wrong-token challenge (401) and the real token (200), each stalled at its
// body or at its request. Probes are told apart by the token they send.
for (const answer of ['ignores', 'honours']) {
  for (const probe of ['challenge', 'token']) {
    for (const stage of ['body', 'request']) {
      const expected = stage === 'body' ? 'SERVER_AUTH_FAILED' : 'SERVER_AUTH_UNAVAILABLE';
      test(`#382 ② requestSnapshot: a stalled ${probe} ${stage} ends at the probe deadline with ${expected} as before (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
        relayCalls.reset();
        const helper = answer === 'ignores';
        const gameDir = tmpGame();
        const probeMs = PROBE_MS;
        const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
          port: 0, waitMs: 0, localHttpProbeMs: probeMs, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
        } });
        t.after(() => stopWithin(loop));
        const challenge = (url) => (url.searchParams.get('token') ?? '').startsWith('SIDECAR_AUTH_CHALLENGE_');
        const stalls = stallRequests(t, ({ url, headers }) => url.pathname === '/api/snapshot' && headers.get('x-loop-probe') === '1'
          && (probe === 'challenge') === challenge(url), { answer, stage, status: probe === 'challenge' ? 401 : 200 });
        const booting = loop.bootstrap({ ai: 1, stack: 100 });
        booting.catch(() => {});
        let outcome;
        try {
          await reached(stalls, `the ${probe} probe's ${stage}`);
          outcome = await settledWithin(booting, probeMs + SLACK_MS);
        } finally {
          await unwind(loop, booting, stalls);
        }
        ended(outcome, stalls[0].calledAt, probeMs, 'the startup');
        assert.equal(outcome.error?.code, expected, describe(outcome, stalls[0].calledAt));
        if (stage === 'request') {
          // The probe's own deadline is `controller.abort()`'s AbortError, kept as the cause.
          assert.equal(outcome.error.cause?.name, 'AbortError');
          assert.equal(outcome.error.cause?.code, 20);
          assert.equal(outcome.error.cause?.message, 'This operation was aborted');
        }
        assert.equal(stalls.length, 1, 'one probe, no retry');
        assertDeadlineAbort(stalls[0], { budgetMs: probeMs, reasonName: 'AbortError', helper });
        assertNothingLeft({ helper });
      });
    }
  }
}

// ③ matchesStoreRelay — a managed loop resumes over the managed relay a previous loop left running.
// Without hints, the capability read is the loop's only health request with the session token.
for (const answer of ['ignores', 'honours']) {
  for (const stage of ['body', 'request']) {
    test(`#382 ③ matchesStoreRelay: a stalled capability ${stage} ends at the probe deadline and the resume goes on as before (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
      relayCalls.reset();
      const helper = answer === 'ignores';
      const gameDir = tmpGame();
      const init = await initGame(gameDir);
      writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
      const relay = await startManagedRelay(t, gameDir, init.sessionToken);
      const probeMs = PROBE_MS;
      const { events, log } = eventLog();
      const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
        port: 0, waitMs: 40, localHttpProbeMs: probeMs, controlProtocolVersion: 1, log,
        scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      } });
      t.after(() => stopWithin(loop));
      const stalls = stallRequests(t, ({ url, headers }) => url.pathname === '/api/health' && headers.has('x-session-token'), { answer, stage });
      const resuming = loop.resume();
      resuming.catch(() => {});
      let outcome;
      let servedBy = null;
      try {
        await reached(stalls, `the capability probe's ${stage}`);
        outcome = await settledWithin(resuming, probeMs + 3 * SLACK_MS);
        servedBy = loop.serverPid;
      } finally {
        await unwind(loop, resuming, stalls);
      }
      ended(outcome, stalls[0].calledAt, probeMs + 2 * SLACK_MS, 'the resume');
      assert.equal(stalls.length, 1, 'one capability probe');
      if (stage === 'body') {
        assert.equal(outcome.error, undefined, describe(outcome, stalls[0].calledAt));
        const replaced = events.find((event) => event.event === 'server-capability-replaced');
        assert.equal(replaced?.pid, relay.child.pid, 'the reused relay was found incompatible and replaced');
        assert.ok(Number.isInteger(servedBy) && servedBy !== relay.child.pid, `a new relay serves the game (${servedBy})`);
        assert.ok(replaced.seenAt - stalls[0].calledAt < probeMs + SLACK_MS, 'the replacement followed the probe\'s deadline');
      } else {
        // The request's own failure is not caught by the probe: the deadline's TimeoutError leaves the resume.
        assert.equal(outcome.error?.name, 'TimeoutError', describe(outcome, stalls[0].calledAt));
        assert.equal(outcome.error?.code, 23);
      }
      assertDeadlineAbort(stalls[0], { budgetMs: probeMs, reasonName: 'TimeoutError', helper });
      assertNothingLeft({ helper });
    });
  }
}

// ④ the pre-action hint ready probe — a hint game whose relay was started over a fixed hint source
// (the policy-loop recipe). Neither managed nor with study, so its health request with the token is
// the only one.
for (const [stage, answer] of [['body', 'ignores'], ['body', 'honours'], ['request', 'ignores']]) {
  test(`#382 ④ hint ready probe: a stalled health ${stage} ends at its 1 s deadline and the decision's hint is unavailable as before (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const helper = answer === 'ignores';
    const gameDir = tmpGame();
    const options = { gameDir, resolver: async () => ({ player: null, upper: null, notices: [] }),
      opts: { port: 0, waitMs: 10_000, opponentRuntime: 'policy', hints: 'on' } };
    const first = createGameLoop(options);
    t.after(() => stopWithin(first));
    await first.bootstrap({ ai: 5, mode: 'cash-training', stackBb: 100, hands: 1, opponentRuntime: 'policy', hints: 'on' });
    // Button 3, blinds 4 and 5: the host acts first, so the first decision the loop prepares is the host's.
    const stateFile = path.join(gameDir, 'state.json');
    const initialized = readJson(stateFile);
    assert.equal(initialized.handNo, 0);
    assert.equal(initialized.seats[0].playerId, 'user');
    initialized.button = 2;
    fs.writeFileSync(stateFile, JSON.stringify(initialized));
    resolveSessionReference(gameDir, { createNew: true });
    const firstStopped = await stopWithin(first);
    assert.ok(!firstStopped.late && !firstStopped.error, `the first loop stopped (${describe(firstStopped, 0)})`);
    const loop = createGameLoop(options);
    t.after(() => stopWithin(loop));
    await loop.resume();
    const stalls = stallRequests(t, ({ url, headers }) => url.pathname === '/api/health' && headers.has('x-session-token'), { answer, stage });
    relayCalls.reset();
    const running = loop.run();
    running.catch(() => {});
    let published = null;
    try {
      await reached(stalls, `the hint probe's ${stage}`);
      published = await publishedHostDecision(gameDir, 1_000 + SLACK_MS);
    } finally {
      await unwind(loop, running, stalls);
    }
    assert.equal(stalls.length, 1, 'one hint probe for the one decision');
    assert.equal(published.snapshot.hint?.status, 'unavailable');
    assert.equal(published.snapshot.hint?.code, 'HINT_RELAY_UNAVAILABLE');
    assert.equal(published.snapshot.hint?.decisionId, published.snapshot.view.legal.decisionId);
    assert.ok(published.at - stalls[0].calledAt < 1_000 + SLACK_MS, 'the decision was published after the probe\'s deadline');
    assertDeadlineAbort(stalls[0], { budgetMs: 1_000, reasonName: 'TimeoutError', helper });
    assertNothingLeft({ helper });
  });
}

// ⑤ wait-action — the managed loop's long poll for the host's action: waitFor + 10 s, ended early by a
// pause or a stop. `pick` chooses the long poll to stall.
async function stalledWait(t, { answer, waitMs, pick, status = 200, stage = 'body', actionTimeoutMs }) {
  const gameDir = tmpGame();
  const { events, log } = eventLog();
  const loop = createGameLoop({ gameDir, resolver: async () => ({ player: null, upper: null, notices: [] }), opts: {
    port: 0, waitMs, opponentRuntime: 'policy', controlProtocolVersion: 1, log, ...(actionTimeoutMs ? { actionTimeoutMs } : {}),
  } });
  t.after(() => stopWithin(loop));
  await loop.bootstrap({ ai: 1, stack: 5_000, opponentRuntime: 'policy' });
  const polls = [];
  const stalls = stallRequests(t, ({ url }) => {
    if (url.pathname !== '/api/wait-action') return false;
    polls.push({ at: performance.now(), timeoutMs: url.searchParams.get('timeoutMs') });
    return pick(url, polls.length - 1, gameDir);
  }, { answer, status, stage });
  relayCalls.reset();
  const running = loop.run();
  running.catch(() => {});
  return { gameDir, events, loop, running, stalls, polls };
}

const waitErrors = (events) => events.filter((event) => event.event === 'user-wait-error');

for (const [stage, answer] of [['body', 'ignores'], ['body', 'honours'], ['body', 'answers'], ['body', 'next'], ['body', 'late'], ['request', 'ignores']]) {
  // ignores, honours, late: the deadline's own TimeoutError (DOMException code 23). answers, next: the body's
  // own error, which has no code — it answered before the call ended. late answers after the call ended
  // (before #382 the loop saw its TypeError: WAIT_FAILED).
  const expected = answer === 'answers' || answer === 'next' ? 'WAIT_FAILED' : 23;
  test(`#382 ⑤a wait-action: a stalled ${stage} ends at waitFor + 10 s and the wait error is ${expected} (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const helper = answer === 'ignores' || answer === 'late';
    const budgetMs = 40 + 10_000;
    // The poll after the recovery is stalled too, so the test, not the relay, decides when it ends.
    const { events, loop, running, stalls, polls } = await stalledWait(t, { answer, stage, waitMs: 40, pick: (url, index) => index <= 1 });
    let failed = null;
    try {
      await reached(stalls, `the long poll's ${stage}`);
      failed = await waitFor(() => waitErrors(events)[0], 'the long poll never ended', budgetMs + SLACK_MS);
      await waitFor(() => events.some((event) => event.event === 'user-view-republished') && polls.length >= 2,
        'the wait error was not recovered', 3 * SLACK_MS);
    } finally {
      await unwind(loop, running, stalls);
    }
    assert.equal(failed.message, expected);
    assert.ok(failed.seenAt - stalls[0].calledAt < budgetMs + SLACK_MS, 'the long poll ended at its deadline');
    assertDeadlineAbort(stalls[0], { budgetMs, reasonName: 'TimeoutError', helper });
    assert.equal(stalls.length, 2, 'the stalled poll and the one after the recovery');
    assertNothingLeft({ helper });
  });
}

// A pause or a stop while the body is stalled: a 70 s deadline, so nothing but the cancel can end this long
// poll within the bound. These prove the cancel ends the read at once (its AbortError, no timer); which
// branch of the wait's catch follows is the loop's own, unchanged code.
for (const answer of ['ignores', 'honours']) {
  test(`#382 ⑤b wait-action: a pause while the body is stalled ends the long poll at once and the loop pauses (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const helper = answer === 'ignores';
    const { events, loop, running, stalls } = await stalledWait(t, { answer, waitMs: 60_000, pick: (url, index) => index === 0 });
    let paused = null;
    let pausedAt = null;
    try {
      await reached(stalls, 'the long poll\'s body');
      pausedAt = performance.now();
      paused = await settledWithin(loop.pause(), SLACK_MS);
    } finally {
      await unwind(loop, running, stalls);
    }
    assert.ok(!paused.late, `the pause completed (${describe(paused, pausedAt)})`);
    assert.deepEqual(paused.value, { state: 'paused' }, describe(paused, pausedAt));
    assertCancelled(stalls[0], pausedAt, helper, 60_000 + 10_000);
    assert.equal(waitErrors(events).length, 0, 'a pause is not a wait error');
    assertNothingLeft({ helper });
  });

  test(`#382 ⑤c wait-action: a stop while the body is stalled ends the long poll at once and the run stops as before (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const helper = answer === 'ignores';
    const { events, loop, running, stalls } = await stalledWait(t, { answer, waitMs: 60_000, pick: (url, index) => index === 0 });
    let ran = null;
    let stoppedAt = null;
    let stopping = null;
    try {
      await reached(stalls, 'the long poll\'s body');
      stoppedAt = performance.now();
      stopping = loop.requestStop();
      stopping.catch(() => {});
      ran = await settledWithin(running, SLACK_MS);
    } finally {
      await unwind(loop, running, stalls);
    }
    assert.ok(!ran.late, `the run ended (${describe(ran, stoppedAt)})`);
    // An interrupted long poll under a stop ends the run without an error, as before.
    assert.equal(ran.error, undefined, describe(ran, stoppedAt));
    assertCancelled(stalls[0], stoppedAt, helper, 60_000 + 10_000);
    assert.equal(waitErrors(events).length, 0, 'a stop is not a wait error');
    await stopping;
    assertNothingLeft({ helper });
  });

  test(`#382 ⑤d wait-action: a stalled drain at a pause ends at its own 10 s deadline and the pause completes as before (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const helper = answer === 'ignores';
    // The first long poll is real (60 s); the pause interrupts it and its barrier drains with timeoutMs=0.
    const drains = [];
    const { loop, running, stalls, polls } = await stalledWait(t, { answer, waitMs: 60_000, pick: (url) => {
      if (url.searchParams.get('timeoutMs') !== '0') return false;
      drains.push(performance.now());
      return drains.length === 1;
    } });
    let paused = null;
    try {
      await waitFor(() => polls.length >= 1, 'the first long poll never started', REACH_MS);
      const pausing = loop.pause();
      pausing.catch(() => {});
      await reached(stalls, 'the drain\'s body', SLACK_MS);
      paused = await settledWithin(pausing, 10_000 + 2 * SLACK_MS);
    } finally {
      await unwind(loop, running, stalls);
    }
    assert.ok(!paused.late, `the pause completed (${describe(paused, stalls[0].calledAt)})`);
    assert.deepEqual(paused.value, { state: 'paused' });
    assert.ok(drains.length >= 2, 'the barrier drained again after its recovery');
    assert.ok(drains[1] - stalls[0].calledAt < 10_000 + SLACK_MS, 'the second drain followed the stalled one\'s deadline');
    assertDeadlineAbort(stalls[0], { budgetMs: 10_000, reasonName: 'TimeoutError', helper });
    assertNothingLeft({ helper });
  });

  // The relay has delivered the host's action, and the loop is reading the reply when the pause comes: the
  // pause ends the read, and its barrier's drain reads the delivered action again and applies it, once.
  test(`#382 ⑤f wait-action: a pause while a delivered action's reply is stalled applies that action once at the pause (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const helper = answer === 'ignores';
    const { gameDir, events, loop, running, stalls } = await stalledWait(t, { answer, stage: 'delivered', waitMs: 60_000,
      pick: (url, index) => index === 0 });
    let paused = null;
    let before = null;
    let pausedAt = null;
    let decisionId = null;
    let atPause = null;
    let afterPause = null;
    try {
      await waitFor(() => stalls.length >= 1, 'the long poll was never sent', REACH_MS);
      const host = await publishedHostDecision(gameDir, REACH_MS);
      decisionId = host.snapshot.view.legal.decisionId;
      before = readJson(path.join(gameDir, 'state.json')).stateVersion;
      const sent = await settledWithin(relayRequest(`http://127.0.0.1:${host.lock.port}/api/action?token=${host.lock.sessionToken}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ decisionId, requestId: 'delivered-then-paused', action: host.snapshot.view.legal.canCheck ? 'check' : 'fold' }),
      }, SLACK_MS), SLACK_MS + 1_000);
      assert.equal(sent.value?.status, 200, 'the relay accepted the host action');
      await reached(stalls, 'the delivered reply\'s body', SLACK_MS);
      // The relay delivered this very action to this long poll: its receipt is `delivered`, not merely accepted.
      atPause = receiptOf(gameDir);
      pausedAt = performance.now();
      paused = await settledWithin(loop.pause(), 2 * SLACK_MS);
      if (!paused.late) {
        afterPause = { receipt: receiptOf(gameDir), stateVersion: readJson(path.join(gameDir, 'state.json')).stateVersion };
      }
    } finally {
      await unwind(loop, running, stalls);
    }
    assert.ok(!paused.late, `the pause completed (${describe(paused, pausedAt)})`);
    assert.deepEqual(paused.value, { state: 'paused' });
    assert.equal(stalls[0].reply?.status, 200, 'the relay answered the long poll');
    assert.equal(stalls[0].reply.body.decisionId, decisionId, 'with the host action');
    assert.equal(stalls[0].reply.body.requestId, 'delivered-then-paused');
    assert.deepEqual([atPause?.decisionId, atPause?.requestId, atPause?.phase], [decisionId, 'delivered-then-paused', 'delivered']);
    assertCancelled(stalls[0], pausedAt, helper, 60_000 + 10_000);
    assert.deepEqual([afterPause.receipt?.requestId, afterPause.receipt?.phase], ['delivered-then-paused', 'consumed'],
      'the pause barrier\'s drain read the delivered action again and applied it');
    assert.equal(afterPause.stateVersion, before + 1, 'once');
    assert.equal(events.filter((event) => event.event === 'user-action-rejected').length, 0);
    assert.equal(waitErrors(events).length, 0);
    assertNothingLeft({ helper });
  });
}

// #392: what a stop cancels is a long poll; a drain is never cancelled. A stop while a pause's drain is stalled leaves
// that drain to its own 10 s deadline (TimeoutError), not the stop's cancel (an AbortError at once).
test('#392 wait-action: a stop while a pause\'s drain is stalled leaves the drain to its own deadline', { timeout: 120_000 * WIN32_SCALE }, async (t) => {
  relayCalls.reset();
  const drains = [];
  const { loop, running, stalls, polls } = await stalledWait(t, { answer: 'honours', waitMs: 60_000, pick: (url) => {
    if (url.searchParams.get('timeoutMs') !== '0') return false;
    drains.push(performance.now());
    return drains.length === 1;
  } });
  try {
    await waitFor(() => polls.length >= 1, 'the first long poll never started', REACH_MS);
    const pausing = loop.pause();
    pausing.catch(() => {});
    await reached(stalls, 'the drain\'s body', SLACK_MS);
    // #409: the drain is still pending when the stop arrives, so one that had expired first cannot pass for a stop during the stall.
    assert.equal(stalls[0].abortedAt, null, 'the drain was still pending when the stop was requested');
    loop.requestStop().catch(() => {});
    await waitFor(() => stalls[0].abortedAt != null, 'the drain never ended', 10_000 + 2 * SLACK_MS);
  } finally {
    await unwind(loop, running, stalls);
  }
  // Ended by its own deadline timer, with its exact delay and a TimeoutError: the stop's cancel is an AbortError at once.
  assertDeadlineAbort(stalls[0], { budgetMs: 10_000, reasonName: 'TimeoutError', helper: false });
  assertNothingLeft({ helper: false });
});

test('#382 ⑤e wait-action: a refused long poll is a wait failure at once, its body is never read and its request is dropped', { timeout: 120_000 * WIN32_SCALE }, async (t) => {
  relayCalls.reset();
  const { events, loop, running, stalls } = await stalledWait(t, { answer: 'ignores', waitMs: 60_000, status: 503, pick: (url, index) => index === 0 });
  let failed = null;
  try {
    await waitFor(() => stalls.length >= 1, 'the long poll was never sent', REACH_MS);
    failed = await waitFor(() => waitErrors(events)[0], 'the refused long poll was not a wait error', SLACK_MS);
  } finally {
    await unwind(loop, running, stalls);
  }
  assert.equal(failed.message, 'WAIT_FAILED');
  assert.equal(stalls[0].enteredAt, null, 'the refused body was never read');
  assert.ok(stalls[0].abortedAt !== null && stalls[0].abortedAt <= failed.seenAt, 'the request was dropped when the call ended');
  assert.equal(stalls[0].abortedBy, null, 'by the call\'s end, not by its deadline');
  assert.equal(stalls[0].reason?.name, 'AbortError', 'with the release\'s AbortError');
  assert.ok(stalls[0].armed, 'the request\'s own call armed its named deadline timer');
  assert.equal(stalls[0].armed.delay, 60_000 + 10_000, 'with the long poll\'s budget');
  assert.equal(stalls[0].armed.state, 'cleared', 'and cleared it when it ended');
  assertNothingLeft();
});

// The human turn's own deadline: once it has passed, the loop closes the decision and drains it with
// timeoutMs=0 (`drain: true`). A drain that fails leaves the run with its error, as before.
for (const answer of ['ignores', 'honours']) {
  test(`#382 ⑤g wait-action: a stalled drain at the human deadline ends at its own 10 s deadline and the run fails with it as before (${answer})`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const helper = answer === 'ignores';
    // The drain is the first poll for the decision the loop has closed. An ordinary poll can also carry
    // timeoutMs=0 (the deadline passing while the relay is checked), so that alone does not pick it.
    const closed = [];
    const { loop, running, stalls } = await stalledWait(t, { answer, waitMs: 60_000, actionTimeoutMs: 2_000,
      pick: (url, index, gameDir) => {
        if (url.searchParams.get('timeoutMs') !== '0' || closed.length) return false;
        const control = readJson(path.join(gameDir, '.session-control.json'));
        if (control.closedDecisionId == null || control.closedDecisionId !== url.searchParams.get('expectDecisionId')) return false;
        closed.push(control.closedDecisionId);
        return true;
      } });
    let ran = null;
    try {
      await reached(stalls, 'the drain\'s body');
      ran = await settledWithin(running, 10_000 + 2 * SLACK_MS);
    } finally {
      await unwind(loop, running, stalls);
    }
    assert.ok(!ran.late, `the run ended (${describe(ran, stalls[0].calledAt)})`);
    assert.equal(ran.error?.name, 'TimeoutError', describe(ran, stalls[0].calledAt));
    assert.equal(ran.error?.code, 23);
    assert.equal(closed.length, 1, 'the stalled poll drained a closed decision');
    assert.ok(ran.at - stalls[0].calledAt < 10_000 + SLACK_MS, 'at the drain\'s deadline');
    assertDeadlineAbort(stalls[0], { budgetMs: 10_000, reasonName: 'TimeoutError', helper });
    assertNothingLeft({ helper });
  });
}

// The stall was ended by the cancel — its AbortError, no deadline timer — soon after it was asked for. Once
// the loop has its named timer and listener: the request's own call armed its timer with the long poll's
// budget and cleared it, added one cancel listener to the signal the cancel aborted, and removed it.
function assertCancelled(stall, askedAt, helper, budgetMs) {
  assert.ok(stall.abortedAt != null && stall.abortedAt >= askedAt, 'the cancel aborted the long poll');
  assert.ok(stall.abortedAt - askedAt < SLACK_MS, 'at once');
  assert.equal(stall.reason?.name, 'AbortError', `with the cancel's reason (${stall.reason?.name})`);
  assert.equal(stall.abortedBy, null, 'not by a deadline timer');
  if (helper || stall.armed) {
    assert.ok(stall.armed, 'the request\'s own call armed its named deadline timer');
    assert.equal(stall.armed.delay, budgetMs, 'with the long poll\'s budget');
    assert.equal(stall.armed.state, 'cleared', 'and cleared it when the cancel ended the call');
    assert.equal(stall.armed.cancels.length, 1, 'the call added one named cancel listener');
    const [cancel] = stall.armed.cancels;
    assert.ok(cancel.target.aborted && cancel.target.reason === stall.reason, 'to the signal whose abort ended the request');
    assert.equal(relayCalls.stillAttached(cancel), false, 'and removed it');
    assertFallback(stall);
  }
}

// The relay's action receipt for this game, as the relay wrote it.
function receiptOf(gameDir) {
  try { return readJson(path.join(gameDir, 'ui-action-receipt.json')); } catch { return null; }
}

// The host decision as the relay serves it, polled with a bounded request each time.
async function publishedHostDecision(gameDir, timeoutMs) {
  return waitFor(async () => {
    const lock = readJson(path.join(gameDir, 'lock.json'));
    const read = await settledWithin(readRelayJson(`http://127.0.0.1:${lock.port}/api/snapshot?token=${lock.sessionToken}`), 2_000);
    const snapshot = read.value;
    return snapshot?.view?.legal?.toAct === 'user' ? { lock, snapshot, at: performance.now() } : null;
  }, 'the host decision was not published', timeoutMs);
}

// One of the test's own requests to the relay: its status and its JSON body (null when it is not ok or not
// JSON). Its deadline is cleared, and an unread body dropped, when it returns, so nothing of it outlives the
// call. Its callers also bound it with settledWithin.
async function relayRequest(url, { method = 'GET', headers = {}, body } = {}, deadlineMs = 1_000) {
  const request = new AbortController();
  const timer = setTimeout(() => request.abort(new DOMException('the test\'s request timed out', 'TimeoutError')), deadlineMs);
  try {
    const response = await fetch(url, { method, headers, body, signal: request.signal });
    const text = await response.text();
    let parsed = null;
    try { parsed = response.ok ? JSON.parse(text) : null; } catch { /* not JSON */ }
    return { status: response.status, body: parsed };
  } finally {
    clearTimeout(timer);
    request.abort();
  }
}

const readRelayJson = async (url) => (await relayRequest(url)).body;

// A relay of the managed protocol, as a loop before this one left it running.
async function startManagedRelay(t, gameDir, token) {
  const child = spawn(process.execPath, [SERVER, '--game-dir', gameDir, '--port', '0', '--token', token, '--control-protocol', '1'], { stdio: 'ignore' });
  t.after(() => terminateIfAlive(child));
  const lock = await waitFor(async () => {
    const current = readJson(path.join(gameDir, 'lock.json'));
    if (current.serverPid !== child.pid) return null;
    const read = await settledWithin(readRelayJson(`http://127.0.0.1:${current.port}/api/health`), 2_000);
    return read.value?.ok === true ? current : null;
  }, 'the managed relay did not become healthy', 5_000 * WIN32_SCALE);
  return { child, lock };
}

// #392 — the stop path's follow-ups to #382.

// The call ended without reading the body: the request was dropped by the call's own end (its AbortError), not by
// its deadline, and the call cleared the deadline timer it armed with the site's budget.
function assertDroppedAtEnd(stall, budgetMs) {
  assert.equal(stall.bodyReadAt, null, 'the body was never read');
  assert.ok(stall.abortedAt != null, 'the request was dropped when the call ended');
  assert.equal(stall.abortedBy, null, 'by the call\'s end, not by its deadline');
  assert.equal(stall.reason?.name, 'AbortError', `with the call's own AbortError (${stall.reason?.name})`);
  assert.ok(stall.armed, 'the request\'s own call armed its named deadline timer');
  assert.equal(stall.armed.delay, budgetMs, 'with the site\'s budget');
  assert.equal(stall.armed.state, 'cleared', 'and cleared it when it ended');
}

// The startup's retry interval in ①'s test: a value no other timer of the loop has.
const STARTUP_POLL_MS = 37;

// #392 item 2: ① and ③ look for a stop once the headers are in, before they read the body (#382). A stop that comes
// while the request is pending ends the operation with STOPPING as soon as the headers arrive. The probe budget is
// a minute, so nothing but the stop can end the call within the bound.
for (const site of ['① serverHealthy', '③ matchesStoreRelay']) {
  test(`#392 ${site}: a stop while the request is pending ends the operation with STOPPING once the headers arrive, without reading the body`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const gameDir = tmpGame();
    const probeMs = 60_000;
    const health = site.startsWith('①');
    let operation;
    let loop;
    let stalls;
    if (health) {
      loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
        port: 0, waitMs: 0, localHttpProbeMs: probeMs, serverStartMs: 120_000 * WIN32_SCALE, pollMs: STARTUP_POLL_MS,
        scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      } });
      t.after(() => stopWithin(loop));
      // The startup loop's first health probe (the only health request without the token).
      stalls = stallRequests(t, ({ url, headers }) => url.pathname === '/api/health' && !headers.has('x-session-token'),
        { answer: 'ignores', stage: 'held' });
      operation = loop.bootstrap({ ai: 1, stack: 100 });
    } else {
      // A managed loop resumes over the managed relay a previous loop left running; the capability read is its only
      // health request with the session token.
      const init = await initGame(gameDir);
      writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
      await startManagedRelay(t, gameDir, init.sessionToken);
      loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
        port: 0, waitMs: 40, localHttpProbeMs: probeMs, controlProtocolVersion: 1,
        scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      } });
      t.after(() => stopWithin(loop));
      stalls = stallRequests(t, ({ url, headers }) => url.pathname === '/api/health' && headers.has('x-session-token'),
        { answer: 'ignores', stage: 'held' });
      operation = loop.resume();
    }
    operation.catch(() => {});
    let outcome = null;
    let stoppedAt = null;
    let timers = null;
    try {
      await reached(stalls, `${site}'s request`);
      stoppedAt = performance.now();
      const stopping = loop.requestStop();
      stopping.catch(() => {});
      timers = loopTimers(t);
      stalls[0].sendHeaders();
      outcome = await settledWithin(operation, SLACK_MS);
    } finally {
      timers?.restore();
      await unwind(loop, operation, stalls);
    }
    // ①'s STOPPING is thrown on, not taken for an unhealthy relay: the startup does not sleep to probe again.
    if (health) assert.deepEqual(timers.armed.filter((timer) => timer.delay === STARTUP_POLL_MS), [], 'no startup retry after the headers');
    assert.ok(!outcome.late, `the operation ended (${describe(outcome, stoppedAt)})`);
    assert.equal(outcome.error?.code, 'STOPPING', describe(outcome, stoppedAt));
    assert.equal(stalls.length, 1, 'no request of this kind after the stop');
    assertDroppedAtEnd(stalls[0], probeMs);
    assertNothingLeft();
  });
}

// #392 item 2: a stop that comes while ① or ③ reads the body is seen once the body is in, before the answer is used.
// Each body is an answer the call would otherwise act on: ① would take an unhealthy relay for one to probe again (the
// startup's retry), ③ would take an incompatible relay for one to retire (it is adopted, then stopped). Neither
// happens: no startup retry, and the relay a previous loop left running is neither stopped nor its lock retired.
for (const site of ['① serverHealthy', '③ matchesStoreRelay']) {
  test(`#392 ${site}: a stop while the body is read ends the operation with STOPPING once the body is in, before its answer is used`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const gameDir = tmpGame();
    const probeMs = 60_000;
    const health = site.startsWith('①');
    let operation;
    let loop;
    let stalls;
    let relay = null;
    if (health) {
      loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
        port: 0, waitMs: 0, localHttpProbeMs: probeMs, serverStartMs: 120_000 * WIN32_SCALE, pollMs: STARTUP_POLL_MS,
        scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      } });
      t.after(() => stopWithin(loop));
      stalls = stallRequests(t, ({ url, headers }) => url.pathname === '/api/health' && !headers.has('x-session-token'),
        { stage: 'body-held' });
      operation = loop.bootstrap({ ai: 1, stack: 100 });
    } else {
      const init = await initGame(gameDir);
      writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
      relay = await startManagedRelay(t, gameDir, init.sessionToken);
      loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
        port: 0, waitMs: 40, localHttpProbeMs: probeMs, controlProtocolVersion: 1,
        scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
      } });
      t.after(() => stopWithin(loop));
      stalls = stallRequests(t, ({ url, headers }) => url.pathname === '/api/health' && headers.has('x-session-token'),
        { stage: 'body-held' });
      operation = loop.resume();
    }
    operation.catch(() => {});
    const lockPath = path.join(gameDir, 'lock.json');
    const lockBefore = relay ? fs.readFileSync(lockPath) : null;
    let outcome = null;
    let stoppedAt = null;
    let timers = null;
    try {
      await reached(stalls, `${site}'s body read`);
      stoppedAt = performance.now();
      const stopping = loop.requestStop();
      stopping.catch(() => {});
      timers = loopTimers(t);
      stalls[0].sendBody('{"ok":false}');
      outcome = await settledWithin(operation, SLACK_MS);
    } finally {
      timers?.restore();
      await unwind(loop, operation, stalls);
    }
    assert.ok(!outcome.late, `the operation ended (${describe(outcome, stoppedAt)})`);
    assert.equal(outcome.error?.code, 'STOPPING', describe(outcome, stoppedAt));
    assert.equal(stalls.length, 1, 'no request of this kind after the stop');
    if (health) {
      assert.deepEqual(timers.armed.filter((timer) => timer.delay === STARTUP_POLL_MS), [], 'no startup retry after the body');
    } else {
      assert.doesNotThrow(() => process.kill(relay.child.pid, 0), 'the relay was not stopped');
      assert.deepEqual(fs.readFileSync(lockPath), lockBefore, 'its lock was not retired');
    }
    assertNothingLeft();
  });
}

// ② asks the relay with a fresh wrong token first and then with the real one; a stop-aware check looks for a stop once
// each answer is in. A stop while either answer is read ends the check with STOPPING (not SERVER_AUTH_FAILED, though
// the held answer is a refusal), and the real token is not sent after a stop during the first. The managed loop's
// adoption of the relay a previous loop left running is such a check.
for (const answer of ['wrong-token', 'real-token']) {
  test(`#392 ② assertAuthenticatedServer: a stop while the ${answer} refusal is read ends the check with STOPPING`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const gameDir = tmpGame();
    const init = await initGame(gameDir);
    writeLoopStateFixture(gameDir, init.sessionToken, { phase: 'bootstrap' });
    await startManagedRelay(t, gameDir, init.sessionToken);
    const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
      port: 0, waitMs: 40, localHttpProbeMs: 60_000, controlProtocolVersion: 1,
      scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
    } });
    t.after(() => stopWithin(loop));
    let stoppedAt = null;
    let challenged = false;
    let realTokenAfterStop = 0;
    const isChallenge = ({ url }) => url.pathname === '/api/snapshot'
      && (url.searchParams.get('token') ?? '').startsWith('SIDECAR_AUTH_CHALLENGE_');
    const isRealTokenProbe = ({ url, headers }) => url.pathname === '/api/snapshot' && headers.get('x-loop-probe') === '1'
      && url.searchParams.get('token') === init.sessionToken;
    const stalls = stallRequests(t, (request) => {
      if (isRealTokenProbe(request) && stoppedAt !== null) realTokenAfterStop += 1;
      if (answer === 'wrong-token') return isChallenge(request);
      if (isChallenge(request)) challenged = true;
      // The real-token request that follows a challenge (②'s second request).
      return challenged && isRealTokenProbe(request);
    }, { stage: 'body-held', status: 401 });
    const operation = loop.resume();
    operation.catch(() => {});
    let outcome = null;
    try {
      await reached(stalls, `②'s ${answer} refusal`);
      stoppedAt = performance.now();
      loop.requestStop().catch(() => {});
      stalls[0].sendBody('{"ok":false,"code":"UNAUTHORIZED"}');
      outcome = await settledWithin(operation, SLACK_MS);
    } finally {
      await unwind(loop, operation, stalls);
    }
    assert.ok(!outcome.late, `the operation ended (${describe(outcome, stoppedAt)})`);
    assert.equal(outcome.error?.code, 'STOPPING', describe(outcome, stoppedAt));
    assert.equal(stalls.length, 1, `no second ${answer} request`);
    if (answer === 'wrong-token') assert.equal(realTokenAfterStop, 0, 'the real token was not sent after the stop');
    assertNothingLeft();
  });
}

// The wait's relay check, held at its last request: its real-token probe goes to the relay at once, and the
// answer (read whole) reaches the loop only at `held.deliver()`. Nothing after that probe in the wait touches the
// network before the long poll, so what the loop does once the answer is delivered is decided in this process.
// Long polls are counted and passed through.
function holdWaitCheck(t) {
  const realFetch = globalThis.fetch;
  const check = { held: null, polls: [] };
  let closing = false;
  globalThis.fetch = (url, init = {}) => {
    relayCalls.claim();
    const target = new URL(String(url));
    if (target.pathname === '/api/wait-action') {
      check.polls.push({ at: performance.now(), timeoutMs: target.searchParams.get('timeoutMs') });
      return realFetch(url, init);
    }
    const tokenProbe = target.pathname === '/api/snapshot' && new Headers(init.headers).get('x-loop-probe') === '1'
      && !(target.searchParams.get('token') ?? '').startsWith('SIDECAR_AUTH_CHALLENGE_');
    if (!tokenProbe || check.held || closing) return realFetch(url, init);
    let deliver;
    let fail;
    const pending = new Promise((resolve, reject) => { deliver = resolve; fail = reject; });
    const answered = realFetch(url, { ...init, signal: undefined })
      .then(async (real) => ({ status: real.status, text: await real.text() }));
    answered.catch(() => {});
    check.held = {
      at: performance.now(),
      answered,
      deliver: () => answered.then(({ status, text }) => deliver(new Response(text, { status, headers: { 'content-type': 'application/json' } })), fail),
      release: () => fail(new TypeError('released by the test')),
    };
    return pending;
  };
  check.close = () => { closing = true; check.held?.release(); };
  t.after(() => { check.close(); globalThis.fetch = realFetch; });
  return check;
}

// #392 item 1: before its long poll, the wait checks the relay (identity, listener, the two token probes). A stop
// that came during that check is seen before the poll is sent, and the wait ends as a stopped long poll does (⑤c):
// no long poll, no wait error, and the run ends without an error. A pause that came then is seen there too (as
// before): no long poll, only the pause's own drain (a zero timeout), and the pause completes. The control: with
// neither, the long poll follows the check.
for (const control of ['stop', 'pause', null]) {
  const name = control === 'stop'
    ? 'a stop during the wait\'s relay check sends no long poll, and the run stops as before'
    : control === 'pause'
      ? 'a pause during the wait\'s relay check sends no long poll, only its drain, and the pause completes as before'
      : 'the control: with no stop or pause, the long poll follows the wait\'s relay check';
  const stop = control === 'stop';
  test(`#392 wait-action: ${name}`, { timeout: 120_000 * WIN32_SCALE }, async (t) => {
    relayCalls.reset();
    const gameDir = tmpGame();
    const { events, log } = eventLog();
    const loop = createGameLoop({ gameDir, resolver: async () => ({ player: null, upper: null, notices: [] }), opts: {
      port: 0, waitMs: 60_000, opponentRuntime: 'policy', controlProtocolVersion: 1, localHttpProbeMs: 60_000, log,
    } });
    t.after(() => stopWithin(loop));
    await loop.bootstrap({ ai: 1, stack: 5_000, opponentRuntime: 'policy' });
    const check = holdWaitCheck(t);
    relayCalls.reset();
    const running = loop.run();
    running.catch(() => {});
    let ran = null;
    let paused = null;
    let deliveredAt = null;
    let pollsAtHold = null;
    try {
      await waitFor(() => check.held, 'the wait never checked the relay', REACH_MS);
      pollsAtHold = check.polls.length;
      await check.held.answered;
      if (stop) loop.requestStop().catch(() => {});
      const pausing = control === 'pause' ? loop.pause() : null;
      pausing?.catch(() => {});
      deliveredAt = performance.now();
      await check.held.deliver();
      if (stop) ran = await settledWithin(running, SLACK_MS);
      else if (pausing) paused = await settledWithin(pausing, SLACK_MS);
      else await waitFor(() => check.polls.length > 0, 'the long poll did not follow the check', SLACK_MS);
    } finally {
      await unwind(loop, running, check);
    }
    assert.equal(pollsAtHold, 0, 'the held check came before the first long poll');
    if (stop) {
      assert.ok(!ran.late, `the run ended (${describe(ran, deliveredAt)})`);
      assert.equal(ran.error, undefined, describe(ran, deliveredAt));
      assert.equal(check.polls.length, 0, 'no long poll was sent after the stop');
      assert.equal(waitErrors(events).length, 0, 'a stop is not a wait error');
    } else if (control === 'pause') {
      assert.ok(!paused.late, `the pause completed (${describe(paused, deliveredAt)})`);
      assert.deepEqual(paused.value, { state: 'paused' }, describe(paused, deliveredAt));
      // The pause drains the decision it found pending (a zero timeout) before it completes; no long poll was sent.
      const timeouts = check.polls.map((poll) => poll.timeoutMs);
      assert.ok(timeouts.length >= 1 && timeouts.every((timeout) => timeout === '0'), `only the pause's drain (${JSON.stringify(timeouts)})`);
      assert.equal(waitErrors(events).length, 0, 'a pause is not a wait error');
    } else {
      assert.ok(check.polls[0].at >= deliveredAt, 'the long poll followed the delivered check');
    }
    assertNothingLeft();
  });
}

// Timers the loop's own code arms (seen by the stack that armed them) while the test watches: a timer that is
// neither cleared nor fired when the operation ends holds the process for the rest of its delay.
function loopTimers(t) {
  const outerSetTimeout = globalThis.setTimeout;
  const outerClearTimeout = globalThis.clearTimeout;
  const armed = [];
  const byHandle = new Map();
  globalThis.setTimeout = function setTimeout(callback, delay, ...rest) {
    // A stack frame names the module by path or, for ESM, by file URL (forward slashes on Windows too).
    if (!/[\\/]tools[\\/]game-loop\.js/.test(String(new Error().stack))) return outerSetTimeout(callback, delay, ...rest);
    const timer = { delay, state: 'started' };
    const handle = outerSetTimeout((...args) => { timer.state = 'fired'; return callback(...args); }, delay, ...rest);
    armed.push(timer);
    byHandle.set(handle, timer);
    return handle;
  };
  globalThis.clearTimeout = function clearTimeout(handle) {
    const timer = byHandle.get(handle);
    if (timer?.state === 'started') timer.state = 'cleared';
    return outerClearTimeout(handle);
  };
  const restore = () => { globalThis.setTimeout = outerSetTimeout; globalThis.clearTimeout = outerClearTimeout; };
  t.after(restore);
  return { armed, pending: () => armed.filter((timer) => timer.state === 'started'), restore };
}

// #392 item 3: the stop waits up to 1 s for its relay child to exit after SIGTERM. Once the child has exited, the
// stop holds no timer for the rest of that second.
test('#392 stop: once the relay child has exited, the stop holds none of its exit-wait timers', { timeout: 120_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
  } });
  t.after(() => stopWithin(loop));
  await loop.bootstrap({ ai: 1, stack: 100 });
  const timers = loopTimers(t);
  const stopped = await settledWithin(loop.requestStop(), UNWIND_MS);
  const left = timers.pending();
  timers.restore();
  assert.ok(!stopped.late && !stopped.error, `the stop completed (${describe(stopped, 0)})`);
  // One wait, ended by the child's exit on SIGTERM: no second ran out, so nothing was KILLed.
  assert.deepEqual(timers.armed.filter((timer) => timer.delay === 1_000).map((timer) => timer.state), ['cleared'],
    'the stop waited for the relay child to exit after SIGTERM, and it did');
  assert.deepEqual(left, [], 'every timer the stop armed was cleared or fired by the time it ended');
});

// #392 item 3: a relay child that does not end on SIGTERM is KILLed once that second is over, and the stop waits up to
// 1 s more for its exit. Once it has exited, that wait holds no timer either. The child ignores SIGTERM through a
// module it imports first (NODE_OPTIONS, set only while the loop spawns it). On Windows SIGTERM already terminates.
test('#392 stop: the KILL of a relay child that ignores SIGTERM holds no timer once the child has exited', {
  timeout: 120_000 * WIN32_SCALE, skip: process.platform === 'win32' && 'a Windows child ends on SIGTERM',
}, async (t) => {
  const gameDir = tmpGame();
  const preload = path.join(createOwnedTempDir('holdem-392-sigterm'), 'ignore-sigterm.mjs');
  fs.writeFileSync(preload, "process.on('SIGTERM', () => {});\n");
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    port: 0, waitMs: 0, scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
  } });
  t.after(() => stopWithin(loop));
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${before ? `${before} ` : ''}--import=${pathToFileURL(preload).href}`;
  try {
    await loop.bootstrap({ ai: 1, stack: 100 });
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  }
  const timers = loopTimers(t);
  const stopped = await settledWithin(loop.requestStop(), UNWIND_MS);
  const left = timers.pending();
  timers.restore();
  assert.ok(!stopped.late && !stopped.error, `the stop completed (${describe(stopped, 0)})`);
  const waits = timers.armed.filter((timer) => timer.delay === 1_000);
  assert.deepEqual(waits.map((timer) => timer.state), ['fired', 'cleared'],
    'the SIGTERM wait ran out (the child ignored it), and the wait after SIGKILL ended with the child\'s exit');
  assert.deepEqual(left, [], 'every timer the stop armed was cleared or fired by the time it ended');
});

// #392 item 3: a stop bound to the finalization deadline (the publish recovery's) waits after each signal only for
// what is left of that deadline, and once it is spent it sends no SIGKILL: the recovery fails on the deadline. The
// relay child is the loop's own and ignores SIGTERM; the finalization's first publication fails as an unreachable
// relay would, and the relay then answers its health check unhealthy, so the recovery stops it. When that stop sends
// SIGTERM, the deadline is moved to leave `leftMs`. With `expireWithWait`, the deadline is spent once the wait after
// SIGTERM has fired (a timer may fire a fraction of a millisecond before the clock it was armed by says it is due).
async function boundStop(t, { leftMs, expireWithWait }) {
  const gameDir = tmpGame();
  const init = await seedFinishedGame(gameDir);
  const dir = createOwnedTempDir('holdem-392-bound-stop');
  const preload = path.join(dir, 'ignore-sigterm.mjs');
  fs.writeFileSync(preload, "process.on('SIGTERM', () => {});\n");
  const failedOnce = path.join(dir, 'failed-once');
  const shim = path.join(dir, 'publish-shim.cjs');
  fs.writeFileSync(shim, [
    "const fs = require('node:fs');",
    "const { spawnSync } = require('node:child_process');",
    `if (!fs.existsSync(${JSON.stringify(failedOnce)})) {`,
    `  fs.writeFileSync(${JSON.stringify(failedOnce)}, '');`,
    "  process.stdout.write(JSON.stringify({ ok: false, code: 'PUBLISH_FAILED', message: 'relay unreachable' }) + '\\n');",
    '  process.exitCode = 1;',
    '} else {',
    `  const run = spawnSync(process.execPath, [${JSON.stringify(path.join(ROOT, 'tools/publish.js'))}, ...process.argv.slice(2)], { stdio: 'inherit' });`,
    '  process.exitCode = run.status ?? 1;',
    '}',
    '',
  ].join('\n'));
  let offsetNs = 0n;
  let deadlineNs = null;
  let relayPid = null;
  let relayChild = null;
  let publishes = 0;
  let healthChecked = false;
  let timers = null;
  let termAt = null;
  let killAt = null;
  let killedAtNs = null;
  const clockNs = () => process.hrtime.bigint() + offsetNs;
  const monotonicNs = () => {
    // From the KILL until the wait after it is armed, the clock stands still: what is left then is known exactly.
    if (killAt !== null && timers.armed.length === killAt) return killedAtNs;
    const at = clockNs();
    if (expireWithWait && termAt !== null && timers.armed[termAt]?.state === 'fired' && at < deadlineNs) return deadlineNs;
    return at;
  };
  const signals = [];
  const realKill = ChildProcess.prototype.kill;
  ChildProcess.prototype.kill = function kill(signal) {
    if (relayPid !== null && this.pid === relayPid) {
      relayChild = this;
      if (signal === 'SIGTERM' && termAt === null && timers) {
        offsetNs += deadlineNs - BigInt(leftMs) * 1_000_000n - clockNs();
        termAt = timers.armed.length;
      }
      if (signal === 'SIGKILL' && killAt === null && timers) {
        killedAtNs = clockNs();
        killAt = timers.armed.length;
      }
      signals.push({ signal, pastDeadline: monotonicNs() >= deadlineNs });
    }
    return realKill.call(this, signal);
  };
  t.after(() => { ChildProcess.prototype.kill = realKill; });
  const realFetch = globalThis.fetch;
  globalThis.fetch = (url, options = {}) => {
    relayCalls.claim();
    if (publishes > 0 && new URL(String(url)).pathname === '/api/health') {
      return Promise.resolve(new Response('{"ok":false}', { status: 503, headers: { 'content-type': 'application/json' } }));
    }
    return realFetch(url, options);
  };
  t.after(() => { globalThis.fetch = realFetch; });
  const { loop } = finalizingLoop(t, gameDir, init.sessionToken, {
    upper: makeCoachAdapter(),
    loopOpts: {
      publishCliPath: shim,
      monotonicNs,
      onFinalizationDeadline: ({ deadlineNs: at }) => { deadlineNs = at; },
      onPublishInvoke: () => { publishes += 1; },
      d9Checkpoint(name) {
        if (name !== 'after-health' || healthChecked || publishes === 0) return;
        healthChecked = true;
        timers = loopTimers(t);
      },
    },
  });
  const before = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS = `${before ? `${before} ` : ''}--import=${pathToFileURL(preload).href}`;
  try {
    await loop.resume();
  } finally {
    if (before === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = before;
  }
  relayPid = loop.serverPid;
  // The fixture's own stop ends the relay; this is for a run that left it, through the handle (never a bare pid).
  t.after(async () => { if (relayChild) await terminateIfAlive(relayChild).catch(() => {}); });
  assert.ok(Number.isInteger(relayPid), 'the loop started its own relay');
  const ran = await settledWithin(loop.run(), UNWIND_MS);
  timers?.restore();
  assert.ok(!ran.late, 'the run ended');
  assert.ok(healthChecked, 'the recovery checked the relay\'s health after the failed publication');
  t.diagnostic(JSON.stringify({ error: ran.error?.code, signals, termAt, killAt, timers: timers?.armed }));
  const leftAtKillMs = killedAtNs === null ? null : Math.ceil(Number(deadlineNs - killedAtNs) / 1e6);
  return { gameDir, ran, signals, timers, termAt, killAt, leftAtKillMs, relayChild };
}

test('#392 stop: a stop bound to the finalization deadline waits only what is left of it, and sends no SIGKILL past it', {
  timeout: 120_000 * WIN32_SCALE, skip: process.platform === 'win32' && 'a Windows child ends on SIGTERM',
}, async (t) => {
  const LEFT_MS = 400;
  const { gameDir, ran, signals, timers, termAt, relayChild } = await boundStop(t, { leftMs: LEFT_MS, expireWithWait: true });
  // The bound stop: SIGTERM while time was left, then a wait for at most what was left, which ran out.
  assert.deepEqual(signals[0], { signal: 'SIGTERM', pastDeadline: false }, 'the bound stop sent SIGTERM before the deadline');
  const wait = timers.armed[termAt];
  assert.ok(wait && wait.delay > 0 && wait.delay <= LEFT_MS && wait.state === 'fired',
    `the wait after SIGTERM was bounded by what was left (${JSON.stringify(timers.armed)})`);
  // Nothing past the deadline: the run fails on it and the child that ignored SIGTERM is left alive.
  assert.equal(signals.length, 1, 'no signal reached the child past the deadline');
  assert.equal(ran.error?.code, 'FINALIZATION_ABORTED', 'the run ended on the finalization');
  assert.equal(readJson(path.join(gameDir, 'loop-state.json')).finalization.cutoff.reason, 'deadline_exceeded',
    'the finalization ended on its deadline');
  assert.ok(relayChild.exitCode === null && relayChild.signalCode === null, 'the child that ignored SIGTERM was not KILLed');
});

// With more than a second left at SIGTERM and less than two, the wait after SIGTERM is its whole second, the KILL goes
// out before the deadline, and the wait after it is bounded by what is then left (under a second).
test('#392 stop: a stop bound to the finalization deadline KILLs with time left, and waits after the KILL only what is left', {
  timeout: 120_000 * WIN32_SCALE, skip: process.platform === 'win32' && 'a Windows child ends on SIGTERM',
}, async (t) => {
  const LEFT_MS = 1_800;
  const { signals, timers, termAt, killAt, leftAtKillMs } = await boundStop(t, { leftMs: LEFT_MS, expireWithWait: false });
  assert.deepEqual(signals.slice(0, 2), [{ signal: 'SIGTERM', pastDeadline: false }, { signal: 'SIGKILL', pastDeadline: false }],
    'SIGTERM, then SIGKILL, both before the deadline');
  assert.deepEqual(timers.armed[termAt], { delay: 1_000, state: 'fired' }, 'the wait after SIGTERM was its whole second');
  assert.ok(leftAtKillMs > 0 && leftAtKillMs < 1_000, `less than a second was left at the KILL (${leftAtKillMs} ms)`);
  assert.deepEqual(timers.armed[killAt], { delay: leftAtKillMs, state: 'cleared' },
    `the wait after SIGKILL was what was left, and the exit ended it (${JSON.stringify(timers.armed)})`);
});

// #392 item 3: a relay child whose start time cannot be read just after its spawn is KILLed at once, and the loop waits
// up to 500 ms for its exit. Once it has exited, that wait holds no timer either.
test('#392 stop: the KILL of a relay child with no readable start time holds no timer once the child has exited', { timeout: 120_000 * WIN32_SCALE }, async (t) => {
  const gameDir = tmpGame();
  const loop = createGameLoop({ gameDir, resolver: resolverFor(makeAdapter()), opts: {
    // Only the loop's own start time (its lifetime lock) is readable: the relay child's is not.
    port: 0, waitMs: 0, processStartTime: (pid) => (pid === process.pid ? processStartTime(pid) : null),
    scanCoachRuntimeProcesses: TEST_DEFAULT_SCAN_COACH_RUNTIME_PROCESSES,
  } });
  t.after(() => stopWithin(loop));
  const timers = loopTimers(t);
  const booting = await settledWithin(loop.bootstrap({ ai: 1, stack: 100 }), UNWIND_MS);
  const left = timers.pending();
  timers.restore();
  assert.ok(!booting.late, 'the bootstrap ended');
  assert.equal(booting.error?.code, 'SERVER_IDENTITY_UNAVAILABLE', describe(booting, 0));
  assert.equal(booting.error.site, 'spawn-start-time');
  assert.ok(timers.armed.some((timer) => timer.delay === 500), 'the KILL waited for the child to exit');
  assert.deepEqual(left, [], 'every timer the bootstrap and its cleanup armed was cleared or fired by the time it ended');
});
