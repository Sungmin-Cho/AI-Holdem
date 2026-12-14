// #396: the contract of the table's action controller (server/public/action-controller.js) through
// disconnects, reconnects and the answers that cross them, run on the controller itself (no VM, no
// relay). Each read and each POST is a promise the test settles by hand, in the order a case names;
// the controller's 8 s deadline runs on node:test's mock clock, so no timer fires unless a case ticks it.
//
// The states and transitions these cases pin are the ones the table (app.js) paints from `state`:
//   - input (the dock's buttons) is open exactly when `disabled` is false: a decision, no game over, and
//     the phase idle or rejected;
//   - the retry button is `canRetry`: the request is the current decision's, nothing is being sent, no
//     receipt was seen, and the phase is unreceived or unknown;
//   - app.js reads the authority again (its 2.5 s poll, and the reconcile button) only in the phases
//     POLLED lists, taken from app.js itself below. Any other waiting phase (sending, reconciling) must
//     end with the work that set it; at quiescence the controller is never in one.
// Two invariants hold across every entry point:
//   1. the controller's view revision never decreases: observe() drops an older view, a read rejects an
//      older snapshot (STALE_SNAPSHOT), and connect() keeps the view, its revision and the notice when
//      handed an older snapshot;
//   2. reconcile() joins a read only while that read's answer can still be applied: a read a disconnect()
//      (or a cancellation proof) made stale changes nothing when it ends, so a new call starts a new read.
// And a third, of what the table shows: app.js paints the view a read applies (onSnapshot) and every
// stream view it renders (then observe(), whatever the view's revision), never onopen's snapshot, and
// its dock sends the controller's decision. So:
//   3. input and the retry are open only on the decision the table shows, and a notice stays while the
//      table shows the decision it was set on and goes when it shows another.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createActionController } from '../server/public/action-controller.js';

// The phases in which app.js reads the authority again: its 2.5 s poll (the same list shows the
// reconcile button). Read from that line, so these cases follow the code the table runs.
const POLLED = (() => {
  const source = fs.readFileSync(new URL('../server/public/app.js', import.meta.url), 'utf8');
  const line = source.match(/if \(booted && actionController && (\[[^\]]*\])\.includes\(actionController\.state\.phase\)\) void actionController\.reconcile\(\);/);
  if (!line) throw new Error('server/public/app.js no longer has the 2.5 s poll this contract names');
  return new Set(JSON.parse(line[1].replaceAll("'", '"')));
})();
const TIMEOUT_MS = 8000;

const D0 = 'd-1-preflop-1';
const D1 = 'd-1-flop-2';
const D2 = 'd-1-turn-3';
const legalFor = (decisionId) => ({ decisionId, potTotal: 150, callAmount: 50, minRaiseTo: 100, maxRaiseTo: 1000, canRaise: true });
const viewOf = (decisionId) => ({ legal: decisionId ? legalFor(decisionId) : null, gameOver: false });
const snap = (revision, decisionId) => ({ revision, view: viewOf(decisionId) });
const status = (decisionId, fields = {}) => ({ ok: true, decisionId, requestId: null, phase: null, ...fields });
const refused = (code = 'SESSION_UNAVAILABLE') => Object.assign(new Error('AUTHORITY_UNAVAILABLE'), { code });
const cutError = () => new TypeError('Failed to fetch');

const settle = async () => { for (let turn = 0; turn < 40; turn += 1) await Promise.resolve(); };
function deferred() {
  const d = {};
  d.promise = new Promise((resolve, reject) => { d.resolve = resolve; d.reject = reject; });
  return d;
}

// The controller with hand-settled reads and POSTs, wired as app.js wires it (initializeController).
function rig(t, { values = new Map(), broken = { reads: false }, paints = { skip: 0 } } = {}) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const storage = { getItem: (key) => { if (broken.reads) throw new Error('SecurityError'); return values.get(key) ?? null; }, setItem: (key, value) => values.set(key, String(value)), removeItem: (key) => values.delete(key) };
  const reads = [];
  const posts = [];
  const emitted = [];
  const applied = [];
  let answering = null;
  let serial = 0;
  const controller = createActionController({
    gameEpoch: 'game-a', storage, timeoutMs: TIMEOUT_MS,
    uuid: () => `00000000-0000-4000-8000-${String(++serial).padStart(12, '0')}`,
    onState: (state) => emitted.push(state),
    // app.js's onSnapshot returns false when it skips the paint (#403 ①): `paints.skip` reads skip it.
    onSnapshot: (snapshot) => {
      if (paints.skip > 0) { paints.skip -= 1; return false; }
      applied.push(snapshot); return true;
    },
    // A read is app.js getSnapshot then getStatus: the status belongs to the read whose snapshot answered.
    getSnapshot: ({ signal }) => {
      const read = { snapshot: deferred(), status: deferred(), signal, settled: false };
      reads.push(read);
      return read.snapshot.promise.then((value) => { answering = read; return value; });
    },
    getStatus: () => answering.status.promise,
    postAction: (body, { signal }) => {
      const post = { body, signal, settled: false, ...deferred() };
      posts.push(post);
      return post.promise;
    },
  });
  return {
    controller, reads, posts, emitted, applied, values, paints,
    get state() { return controller.state; },
    pending: () => reads.filter((read) => !read.settled),
    async answer(read, snapshot, answerStatus) {
      read.settled = true; read.snapshot.resolve(snapshot); await settle();
      read.status.resolve(answerStatus); await settle();
    },
    async refuse(read, error = refused()) { read.settled = true; read.snapshot.reject(error); await settle(); },
    async reply(post, value) { post.settled = true; post.resolve(value); await settle(); },
    async cut(post, error = cutError()) { post.settled = true; post.reject(error); await settle(); },
  };
}
// The table opening on decisionId at revision: onopen's snapshot, then connect() and its read.
async function boot(r, revision = 1, decisionId = D0, answerStatus = status(decisionId)) {
  const connecting = r.controller.connect(snap(revision, decisionId));
  await settle();
  await r.answer(r.reads.at(-1), snap(revision, decisionId), answerStatus);
  await connecting;
}
// A fold whose POST the network cut and whose read the outage refused: the request is held, the
// retry offered (#383 path 3's start).
async function lostFold(r, action = 'fold', amount) {
  const sending = r.controller.send(action, amount);
  await settle();
  await r.cut(r.posts.at(-1));
  await r.refuse(r.reads.at(-1));
  await sending;
  return r.posts.at(-1).body;
}
const visible = (state) => ({ phase: state.phase, decisionId: state.decisionId, requestId: state.requestId,
  input: !state.disabled, retry: state.canRetry, notice: state.notice?.code ?? null });
// At quiescence a waiting phase that no poll reads again would hold the table until a new view.
function assertLive(state, at) {
  assert.ok(POLLED.has(state.phase) || ['idle', 'rejected'].includes(state.phase),
    `${at}: the controller rests in ${state.phase}, which app.js never reads again`);
}

// ---------------------------------------------------------------------------------------------------
// Observation 2 of #396, and the stuck table it led to. A read pending when the stream fails is made
// stale by disconnect(); its answer changes nothing. On main, reconcile() joined it anyway: connect()
// after the reconnect learned nothing (the retry stayed on offer), and a retry the network cut then
// joined the same stale read and left the controller in 'sending' with nothing pending. app.js never
// reads again in 'sending', the retry and reconcile buttons hide, and in a game with no participants
// (no host deadline) the relay waits for the host: the player sees "액션을 보내는 중…" until a reload.

test('#396: after a second outage, the reconnect reads afresh and a retry the network cuts meanwhile leaves the table able to act', async (t) => {
  const r = rig(t);
  await boot(r);
  const lost = await lostFold(r);
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  // The 2.5 s poll reads (unknown is polled); the stream fails while that read is pending.
  void r.controller.reconcile();
  await settle();
  const stale = r.pending()[0];
  r.controller.disconnect();
  // The stream reopens on the same decision: onopen's snapshot, then connect().
  const connecting = r.controller.connect(snap(1, D0));
  await settle();
  // The player presses the retry the table showed before the reconnect; if it goes out, the network cuts it.
  const retrying = r.controller.retry();
  await settle();
  for (const post of r.posts.filter((p) => !p.settled)) await r.cut(post);
  // The stale read answers first, then every read still pending: the relay still has no receipt.
  await r.answer(stale, snap(1, D0), status(D0, { phase: 'unreceived' }));
  for (const read of r.pending()) await r.answer(read, snap(1, D0), status(D0, { phase: 'unreceived' }));
  await Promise.all([connecting, retrying]);
  assertLive(r.state, 'after the reconnect');
  assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  for (const post of r.posts) assert.deepEqual(post.body, lost, 'every POST is the fold\'s request');
});

test('#396: while the reconnect\'s read is pending, no retry is offered and a press sends nothing', async (t) => {
  const r = rig(t);
  await boot(r);
  const lost = await lostFold(r);
  void r.controller.reconcile();
  await settle();
  const stale = r.pending()[0];
  r.controller.disconnect();
  assert.equal(r.state.canRetry, true, 'the outage keeps the retry on offer');
  const connecting = r.controller.connect(snap(1, D0));
  await settle();
  assert.equal(r.pending().length, 2, 'connect() starts its own read beside the stale one');
  assert.deepEqual(visible(r.state), { phase: 'reconciling', decisionId: D0, requestId: lost.requestId, input: false, retry: false, notice: 'Failed to fetch' });
  const before = r.posts.length;
  await r.controller.retry(); await r.controller.send('fold');
  assert.equal(r.posts.length, before, 'a press while the reconnect reads sends nothing');
  // The stale read's answer (an acceptance it saw before the outage) changes nothing.
  await r.answer(stale, snap(1, D0), status(D0, { requestId: lost.requestId, phase: 'accepted' }));
  assert.equal(r.state.phase, 'reconciling');
  assert.equal(r.applied.length, 1, 'only boot\'s snapshot was applied');
  await r.answer(r.pending()[0], snap(1, D0), status(D0, { phase: 'unreceived' }));
  await connecting;
  assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
});

test('#396: a send failure whose only pending read is stale reads afresh instead of waiting on it', async (t) => {
  const r = rig(t);
  await boot(r);
  const lost = await lostFold(r);
  void r.controller.reconcile();
  await settle();
  const stale = r.pending()[0];
  r.controller.disconnect();
  // Still disconnected: the player retries and the network cuts it.
  const retrying = r.controller.retry();
  await settle();
  await r.cut(r.posts.at(-1));
  assert.equal(r.pending().length, 2, 'the failure starts a read of its own');
  await r.answer(stale, snap(1, D0), status(D0, { phase: 'unreceived' }));
  assert.equal(r.state.phase, 'reconciling', 'the stale answer changes nothing');
  await r.refuse(r.pending()[0]);
  await retrying;
  assertLive(r.state, 'after the cut retry');
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  assert.equal(r.posts.length, 2);
  assert.deepEqual(r.posts[1].body, lost);
});

test('#396: a poll while the reconnect\'s read is pending joins it, also after the stale read ends', async (t) => {
  const r = rig(t);
  await boot(r);
  await lostFold(r);
  void r.controller.reconcile();
  await settle();
  const stale = r.pending()[0];
  r.controller.disconnect();
  const connecting = r.controller.connect(snap(1, D0));
  await settle();
  const fresh = r.pending()[1];
  void r.controller.reconcile();
  await settle();
  assert.equal(r.reads.length, 4, 'the poll joins the reconnect\'s read');
  await r.refuse(stale);
  void r.controller.reconcile();
  await settle();
  assert.equal(r.reads.length, 4, 'the stale read ending does not end the reconnect\'s read');
  await r.answer(fresh, snap(1, D0), status(D0, { phase: 'unreceived' }));
  await connecting;
  assert.equal(r.state.phase, 'unreceived', 'the reconnect\'s answer is applied');
  assert.equal(r.applied.length, 2);
});

// The other half of observation 2, and invariant 3. app.js paints onopen's snapshot only once a read
// applies it (onSnapshot): until then the table shows the decision it had, and its dock sends the
// controller's decision (app.js sendAction passes no decision id). So when connect() takes a snapshot of
// another decision, input shuts at once — the controller is reconciling, whether it starts a read or
// joins one — and stays shut until a view of that decision is painted; the notice of the decision the
// table shows stays with it until then (test/lobby-engine-fault.test.js: "the answer ... to the shown
// decision's action stays on the table"), and goes when the table shows another decision. A stream view
// app.js paints is on screen even when it is older than the controller's view (review r2).
test('#396: a press on the decision the table still shows never acts on the one connect() took', async (t) => {
  // [label, whether a hint-clear's read is pending (and made stale) when the stream fails]
  for (const [label, hintClear] of [['the reconcile button\'s read joined', false], ['beside a stale hint-clear read', true]]) {
    await t.test(label, async (st) => {
      const r = rig(st);
      await boot(r);
      const sending = r.controller.send('fold');
      await settle();
      if (hintClear) { void r.controller.reconcile(); await settle(); }
      r.controller.disconnect();
      // The player presses the reconcile button ("상태 확인"): a read the outage did not stale.
      void r.controller.reconcile();
      await settle();
      const current = r.reads.at(-1);
      if (hintClear) await r.answer(r.reads.at(-2), snap(1, D0), status(D0));
      // The resumed loop had applied the fold: STALE_DECISION. D0's dock reopens and sends nothing.
      await r.reply(r.posts[0], { ok: false, code: 'STALE_DECISION' });
      await sending;
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D0, requestId: null, input: true, retry: false, notice: 'STALE_DECISION' });
      // The stream reopens on D1. The table still shows D0 until the read applies D1.
      const reads = r.reads.length;
      const connecting = r.controller.connect(snap(3, D1));
      await settle();
      assert.equal(r.reads.length, reads, 'connect() joins the current read');
      for (const [action, amount] of [['fold'], ['check'], ['call'], ['raise', 300]]) void r.controller.send(action, amount);
      await settle();
      assert.deepEqual(r.posts.slice(1).map((post) => `${post.body.action} on ${post.body.decisionId}`), [], 'a press on the dock the table still shows sends nothing');
      assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'reconciling', decisionId: D1, requestId: null, input: false, retry: false, notice: 'STALE_DECISION' },
        'input shuts at once; the notice stays with the decision the table shows');
      await r.answer(current, snap(3, D1), status(D1));
      await connecting;
      assert.equal(r.applied.at(-1).view.legal.decisionId, D1, 'the read hands the table the new view');
      assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
      const folding = r.controller.send('fold');
      await settle();
      assert.deepEqual({ count: r.posts.length, decisionId: r.posts.at(-1).body.decisionId }, { count: 2, decisionId: D1 }, 'D1\'s own press sends one fold for D1');
      // D1's own refusal is D1's notice: the read after it keeps it (D1 is painted).
      await r.reply(r.posts.at(-1), { ok: false, code: 'GAME_PAUSED' });
      await r.answer(r.pending()[0], snap(3, D1), status(D1, { phase: 'unreceived' }));
      await folding;
      assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D1, requestId: r.posts.at(-1).body.requestId, input: false, retry: true, notice: 'GAME_PAUSED' });
    });
  }
  await t.test('a snapshot of the same decision joins and paints nothing', async (st) => {
    const r = rig(st);
    await boot(r);
    const lost = await lostFold(r);
    r.controller.disconnect();
    void r.controller.reconcile();
    await settle();
    const painted = r.emitted.length;
    const connecting = r.controller.connect(snap(1, D0));
    await settle();
    assert.equal(r.emitted.length, painted, 'the table shows the decision the controller has: nothing to repaint');
    assert.equal(r.reads.length, 3, 'connect() joins the current read');
    await r.answer(r.pending()[0], snap(1, D0), status(D0, { phase: 'unreceived' }));
    await connecting;
    assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  });
  await t.test('a read of its own, and the read failing', async (st) => {
    const r = rig(st);
    await boot(r);
    const lost = await lostFold(r);
    r.controller.disconnect();
    const connecting = r.controller.connect(snap(3, D1));
    assert.deepEqual(visible(r.state), { phase: 'reconciling', decisionId: D1, requestId: lost.requestId, input: false, retry: false, notice: 'Failed to fetch' });
    await settle();
    await r.refuse(r.pending()[0]);
    await connecting;
    // The table still shows D0 with its notice; the poll reads again (unknown is polled).
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D1, requestId: lost.requestId, input: false, retry: false, notice: 'Failed to fetch' });
    void r.controller.reconcile();
    await settle();
    await r.answer(r.pending()[0], snap(3, D1), status(D1));
    assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
  });
  await t.test('a stream view of the new decision painted before the read answers', async (st) => {
    const r = rig(st);
    await boot(r);
    const lost = await lostFold(r);
    r.controller.disconnect();
    const connecting = r.controller.connect(snap(3, D1));
    await settle();
    // app.js renders the stream's view, then observe(): the table now shows D1, so D0's notice goes.
    r.controller.observe(viewOf(D1), { revision: 4 });
    assert.deepEqual({ decisionId: r.emitted.at(-1).decisionId, input: !r.emitted.at(-1).disabled, notice: r.emitted.at(-1).notice },
      { decisionId: D1, input: false, notice: null });
    await r.answer(r.pending()[0], snap(4, D1), status(D1));
    await connecting;
    assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
    assert.notEqual(lost.decisionId, D1);
  });
  await t.test('a stream view of that decision older than connect()\'s snapshot retires the old notice', async (st) => {
    const r = rig(st);
    await boot(r);
    const sending = r.controller.send('fold');
    await settle();
    r.controller.disconnect();
    void r.controller.reconcile();
    await settle();
    const held = r.reads.at(-1);
    await r.reply(r.posts[0], { ok: false, code: 'STALE_DECISION' });
    await sending;
    const connecting = r.controller.connect(snap(4, D1));
    await settle();
    // The read the reconcile button started answers D1 at revision 3, older than onopen's 4.
    await r.answer(held, snap(3, D1), status(D1));
    await connecting;
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D1, requestId: null, input: false, retry: false, notice: 'STALE_DECISION' },
      'STALE_SNAPSHOT: nothing painted, the table shows D0 with its notice');
    // The stream catches up: app.js paints D1 at revision 3 (newer than what it shows), then observe().
    r.controller.observe(viewOf(D1), { revision: 3 });
    assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'unknown', decisionId: D1, requestId: null, input: false, retry: false, notice: null },
      'the table shows D1: D0\'s notice goes at once, not at the next poll');
    void r.controller.reconcile();
    await settle();
    await r.answer(r.pending()[0], snap(4, D1), status(D1));
    assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
  });
  // [label, the decision of the lagging view app.js paints: an older one, or none (another seat's turn)]
  for (const [label, lagging] of [['an older decision', D0], ['no decision of this seat', null]]) {
    await t.test(`after a reload, a stream view of ${label} shuts input and the retry`, async (st) => {
      const saved = { decisionId: D1, requestId: '00000000-0000-4000-8000-0000000000aa', action: 'fold' };
      const r = rig(st, { values: new Map([['holdem.action.v1.game-a', JSON.stringify(saved)]]) });
      const connecting = r.controller.connect(snap(3, D1));
      await settle();
      // The status read is already on D2: STALE_STATUS, nothing painted (the table shows no decision).
      await r.answer(r.pending()[0], snap(3, D1), status(D2));
      await connecting;
      assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D1, requestId: saved.requestId, input: false, retry: true, notice: null },
        'before any paint the reload offers the saved request\'s retry, as before');
      // The stream's first frames lag: app.js paints the lagging view at revision 1, then observe().
      r.controller.observe(viewOf(lagging), { revision: 1 });
      assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'unknown', decisionId: D1, requestId: saved.requestId, input: false, retry: false, notice: null },
        'the table shows another view: no retry of D1\'s request on it, no input');
      await r.controller.retry();
      for (const [action, amount] of [['fold'], ['check'], ['call'], ['raise', 300]]) await r.controller.send(action, amount);
      assert.equal(r.posts.length, 0, 'nothing is sent while the table shows another view');
      // The poll reads D2: the saved D1 request goes, the table paints D2, input opens on it.
      void r.controller.reconcile();
      await settle();
      await r.answer(r.pending()[0], snap(5, D2), status(D2));
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D2, requestId: null, input: true, retry: false, notice: null });
      assert.equal(r.applied.at(-1).view.legal.decisionId, D2);
      assert.equal(r.values.size, 0);
    });
  }
  // A reload whose opening read fails while D1 is still current: the saved request's retry is offered
  // before anything is painted, and the relay can still answer it as D1's.
  const saved = { decisionId: D1, requestId: '00000000-0000-4000-8000-0000000000aa', action: 'fold' };
  async function reloadRetry(st) {
    const r = rig(st, { values: new Map([['holdem.action.v1.game-a', JSON.stringify(saved)]]) });
    const connecting = r.controller.connect(snap(3, D1));
    await settle();
    await r.refuse(r.pending()[0]);
    await connecting;
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D1, requestId: saved.requestId, input: false, retry: true, notice: null });
    const retrying = r.controller.retry();
    await settle();
    assert.equal(r.posts.length, 1);
    assert.equal(r.posts[0].body.requestId, saved.requestId, 'the retry resends the saved request');
    return { r, retrying };
  }
  // The retry is answered after the stream painted an older view: the answer is about D1, which the
  // table does not show, so no notice of it lands on what it shows, and none is cleared there (review r3).
  // One case per answer the send path writes a notice for.
  for (const [label, settleRetry] of [
    ['STALE_DECISION', (r, post) => r.reply(post, { ok: false, code: 'STALE_DECISION' })],
    ['ACTION_REJECTED', (r, post) => r.reply(post, { ok: false, code: 'ACTION_REJECTED' })],
    ['a pause that cancels it', (r, post) => r.reply(post, { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D1, requestId: saved.requestId } })],
    ['a network cut', (r, post) => r.cut(post)],
  ]) {
    await t.test(`after a reload, a retry pressed before the first paint and answered (${label}) over an older view puts no notice on it`, async (st) => {
      const { r, retrying } = await reloadRetry(st);
      r.controller.observe(viewOf(D0), { revision: 1 });
      const painted = r.emitted.length;
      await settleRetry(r, r.posts[0]);
      assert.deepEqual(r.emitted.slice(painted).map((state) => state.notice), r.emitted.slice(painted).map(() => null),
        'the table shows D0: no notice of D1\'s answer is shown on it');
      assert.equal(r.state.disabled, true, 'input stays shut on D0');
      // D2 arrives as app.js would bring it: the read the answer started, the poll, or (from idle,
      // which no poll reads) the stream.
      if (!r.pending().length) {
        if (POLLED.has(r.state.phase)) void r.controller.reconcile();
        else r.controller.observe(viewOf(D2), { revision: 5 });
      }
      await settle();
      await r.answer(r.pending()[0], snap(5, D2), status(D2));
      await retrying;
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D2, requestId: null, input: true, retry: false, notice: null });
      assert.equal(r.values.size, 0, 'the saved request is gone');
    });
  }
  // The retry is answered before anything is painted: the notice is about D1, so the first paint keeps it
  // if it shows D1 and drops it if it shows anything else (review r4; main keeps it on D1 too).
  for (const [label, paint, decisionId, notice] of [
    ['the poll paints that decision', async (r) => {
      void r.controller.reconcile(); await settle(); await r.answer(r.pending()[0], snap(3, D1), status(D1));
    }, D1, 'ACTION_CANCELLED'],
    ['the poll paints the next decision', async (r) => {
      void r.controller.reconcile(); await settle(); await r.answer(r.pending()[0], snap(5, D2), status(D2));
    }, D2, null],
    ['a reconnect takes the next decision and its read paints it', async (r) => {
      r.controller.disconnect();
      const connecting = r.controller.connect(snap(5, D2));
      await settle(); await r.answer(r.pending()[0], snap(5, D2), status(D2)); await connecting;
    }, D2, null],
    ['the stream paints an older view first', async (r) => {
      r.controller.observe(viewOf(D0), { revision: 1 });
      assert.equal(r.emitted.at(-1).notice, null, 'the first paint shows D0: D1\'s notice goes');
      void r.controller.reconcile(); await settle(); await r.answer(r.pending()[0], snap(3, D1), status(D1));
    }, D1, null],
  ]) {
    await t.test(`after a reload, a notice the retry got before the first paint: ${label}`, async (st) => {
      const { r, retrying } = await reloadRetry(st);
      await r.reply(r.posts[0], { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D1, requestId: saved.requestId } });
      await retrying;
      assert.equal(r.applied.length, 0, 'nothing is painted yet');
      assert.deepEqual(visible(r.state), { phase: 'paused', decisionId: D1, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' });
      await paint(r);
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId, requestId: null, input: true, retry: false, notice });
      assert.equal(r.emitted.at(-1).notice?.code ?? null, notice, 'as app.js paints it');
    });
  }
  // Only the first paint keeps a notice for its decision: once the table shows a decision, a notice is
  // that decision's and goes when the table shows another, whatever an earlier notice was about.
  await t.test('a notice of the decision shown goes when the table shows an older view, the decision of an earlier notice', async (st) => {
    const r = rig(st);
    await boot(r);
    const sending = r.controller.send('fold');
    await settle();
    await r.cut(r.posts[0]);
    await r.refuse(r.pending()[0]);
    await sending;
    assert.equal(r.state.notice?.code, 'Failed to fetch', 'a notice about D0, shown on D0');
    r.controller.observe(viewOf(D1), { revision: 2 });
    await settle();
    await r.answer(r.pending()[0], snap(2, D1), status(D1, { requestId: '00000000-0000-4000-8000-0000000000ff', phase: 'rejected', reason: 'ILLEGAL_ACTION' }));
    assert.deepEqual(visible(r.state), { phase: 'rejected', decisionId: D1, requestId: null, input: true, retry: false, notice: 'ILLEGAL_ACTION' });
    r.controller.observe(viewOf(D0), { revision: 1 });
    assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'rejected', decisionId: D1, requestId: null, input: false, retry: false, notice: null },
      'the table shows D0: D1\'s notice goes and input shuts');
  });
  await t.test('a read whose session storage fails before the paint leaves the old notice on the old decision', async (st) => {
    const broken = { reads: false };
    const r = rig(st, { broken });
    await boot(r);
    const sending = r.controller.send('fold');
    await settle();
    r.controller.disconnect();
    await r.reply(r.posts[0], { ok: false, code: 'STALE_DECISION' });
    await sending;
    broken.reads = true;
    await r.controller.connect(snap(3, D1));
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D1, requestId: null, input: false, retry: false, notice: 'STALE_DECISION' });
    // The poll's read answers D1, then load() throws before onSnapshot: the table still shows D0.
    void r.controller.reconcile();
    await settle();
    await r.answer(r.pending()[0], snap(3, D1), status(D1));
    assert.equal(r.applied.length, 1, 'nothing new is painted');
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D1, requestId: null, input: false, retry: false, notice: 'STALE_DECISION' },
      'D0 keeps its notice while it is on screen');
    broken.reads = false;
    void r.controller.reconcile();
    await settle();
    await r.answer(r.pending()[0], snap(3, D1), status(D1));
    assert.equal(r.applied.at(-1).view.legal.decisionId, D1);
    assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
  });
});

// ---------------------------------------------------------------------------------------------------
// Observation 1 of #396: connect() is handed onopen's snapshot, which can be older than a view the
// controller already has (a read that started later answered first). On main it took that view back:
// the controller's decision regressed, and a notice that explained the request's state was cleared.

test('#396: connect() with a snapshot older than the controller\'s view keeps its decision and notice', async (t) => {
  const r = rig(t);
  await boot(r);
  // The next decision arrives on the stream: the controller moves on to it.
  r.controller.observe(viewOf(D1), { revision: 3 });
  await settle();
  await r.answer(r.pending()[0], snap(3, D1), status(D1));
  // A call on it is refused while the loop fails (no proof that it is cancelled); the read says unreceived.
  const sending = r.controller.send('call');
  await settle();
  const call = r.posts.at(-1).body;
  await r.reply(r.posts.at(-1), { ok: false, code: 'GAME_PAUSED' });
  await r.answer(r.pending()[0], snap(3, D1), status(D1, { phase: 'unreceived' }));
  await sending;
  assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D1, requestId: call.requestId, input: false, retry: true, notice: 'GAME_PAUSED' });
  r.controller.disconnect();
  // onopen's read began before the relay published D1's view; it answers D0 at revision 1.
  const connecting = r.controller.connect(snap(1, D0));
  assert.equal(r.state.decisionId, D1, 'the older snapshot does not take the decision back');
  assert.equal(r.state.notice?.code, 'GAME_PAUSED', 'nor clear the notice of the request still held');
  await settle();
  await r.answer(r.pending()[0], snap(3, D1), status(D1, { phase: 'unreceived' }));
  await connecting;
  assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D1, requestId: call.requestId, input: false, retry: true, notice: 'GAME_PAUSED' });
});

test('#396: connect() with an older snapshot whose read then fails stays on the newer view, input shut', async (t) => {
  const r = rig(t);
  await boot(r);
  const lost = await lostFold(r);
  r.controller.disconnect();
  // A retry during the outage: the relay had applied the fold, so the read that follows the cut retry
  // finds no host decision (revision 2) and releases the request.
  const retrying = r.controller.retry();
  await settle();
  await r.cut(r.posts.at(-1));
  await r.answer(r.pending()[0], snap(2, null), status(null));
  await retrying;
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: null, requestId: null, input: false, retry: false, notice: null });
  assert.equal(lost.decisionId, D0);
  const connecting = r.controller.connect(snap(1, D0));
  assert.equal(r.state.decisionId, null, 'onopen\'s older snapshot does not bring D0 back');
  await settle();
  await r.refuse(r.pending()[0], refused('RELAY_UNAVAILABLE'));
  await connecting;
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: null, requestId: null, input: false, retry: false, notice: null });
  await r.controller.send('fold');
  assert.equal(r.posts.length, 2, 'a press sends nothing');
});

test('#396: connect() takes a snapshot as new as its view or newer at once, a first one at revision 0, and one with no revision', async (t) => {
  // [label, the view the controller had, onopen's snapshot, the revision the view is then at]
  for (const [label, first, second, at] of [
    ['revision 0 on a fresh controller', null, snap(0, D0), 0],
    ['a newer snapshot', snap(1, D0), snap(4, D1), 4],
    ['the same revision', snap(2, D0), snap(2, D1), 2],
    ['no revision (an older relay)', snap(5, D0), { view: viewOf(D1) }, 5],
    ['a null revision', snap(5, D0), { view: viewOf(D1), revision: null }, 5],
  ]) {
    await t.test(label, async (st) => {
      const r = rig(st);
      if (first) await boot(r, first.revision, first.view.legal.decisionId);
      const connecting = r.controller.connect(second);
      assert.equal(r.state.decisionId, second.view.legal.decisionId, 'the decision is the snapshot\'s before its read answers');
      await settle();
      await r.answer(r.pending()[0], second, status(second.view.legal.decisionId));
      await connecting;
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: second.view.legal.decisionId, requestId: null, input: true, retry: false, notice: null });
      // The view's revision is the newest the controller saw: a stream view older than it is dropped.
      if (at > 0) {
        r.controller.observe(viewOf(D0 === second.view.legal.decisionId ? D1 : D0), { revision: at - 1 });
        assert.equal(r.state.decisionId, second.view.legal.decisionId, `a stream view at revision ${at - 1} is older`);
      }
    });
  }
});

test('#396: connect() with the relay\'s startup snapshot (revision 0) after a newer view keeps the decision', async (t) => {
  const r = rig(t);
  await boot(r, 2, D1);
  const connecting = r.controller.connect({ revision: 0, view: null });
  assert.equal(r.state.decisionId, D1, 'revision 0 is older than 2: the view stays');
  await settle();
  // Before its read answers (an answer would set the revision again), the view revision is still 2:
  // a snapshot at revision 1 is older too. connect() changes the view and its revision together or not at all.
  const again = r.controller.connect(snap(1, D0));
  assert.equal(r.state.decisionId, D1, 'revision 1 is older than 2 as well');
  await settle();
  assert.equal(r.pending().length, 1, 'the second connect() joins the pending read');
  await r.answer(r.pending()[0], snap(2, D1), status(D1));
  await connecting; await again;
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
});

test('#396: a notice stays while the table shows its decision, also when the controller\'s decision left it and came back unpainted', async (t) => {
  // A relay recovering without this seat's saved projection: onopen's snapshot has no view for the seat
  // while its action status still names D1. The table keeps showing D1 (connect() paints nothing; the
  // read fails STALE_STATUS) and the stream then republishes D1 (review r5).
  const r = rig(t);
  await boot(r, 2, D1);
  const sending = r.controller.send('fold');
  await settle();
  const [post] = r.posts;
  await r.reply(post, { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D1, requestId: post.body.requestId } });
  await sending;
  assert.deepEqual(visible(r.state), { phase: 'paused', decisionId: D1, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' });
  r.controller.disconnect();
  const from = r.emitted.length;
  const connecting = r.controller.connect({ revision: 3, view: null });
  await settle();
  await r.answer(r.pending()[0], { revision: 3, view: null }, status(D1, { paused: true, cancelled: [post.body.requestId] }));
  await connecting;
  assert.equal(r.state.decisionId, null, 'the controller took the viewless snapshot');
  r.controller.observe(viewOf(D1), { revision: 4 });
  await settle();
  await r.answer(r.pending()[0], snap(4, D1), status(D1, { paused: true, cancelled: [post.body.requestId] }));
  assert.deepEqual(r.applied.slice(1).map((snapshot) => snapshot.view.legal.decisionId), [D1], 'the table only ever showed D1');
  assert.deepEqual(r.emitted.slice(from).map((state) => state.notice?.code ?? null), r.emitted.slice(from).map(() => 'ACTION_CANCELLED'),
    'D1 is on screen throughout, and so is its notice');
  assert.deepEqual(visible(r.state), { phase: 'paused', decisionId: D1, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' });
});

test('#396: a stream view of the next decision clears the notice on screen at once, also when it joins a pending read', async (t) => {
  const r = rig(t);
  await boot(r);
  const sending = r.controller.send('fold');
  await settle();
  const [post] = r.posts;
  await r.reply(post, { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D0, requestId: post.body.requestId } });
  await sending;
  assert.equal(r.state.notice?.code, 'ACTION_CANCELLED');
  // The 2.5 s poll reads (paused is polled); the stream paints D1 while that read is pending (review r6).
  void r.controller.reconcile();
  await settle();
  const before = r.emitted.length;
  r.controller.observe(viewOf(D1), { revision: 2 });
  assert.ok(r.emitted.length > before, 'the change is emitted at once, not when the read ends');
  assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'unknown', decisionId: D1, requestId: null, input: false, retry: false, notice: null },
    'D0\'s notice is gone from the D1 the table shows');
  await settle();
  assert.equal(r.pending().length, 1, 'observe() joined the poll\'s read');
  await r.answer(r.pending()[0], snap(2, D1), status(D1));
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
});

test('#396: a POST accepted while a reconnect snapshot has no view for the seat is never sent again', async (t) => {
  const r = rig(t);
  await boot(r, 2, D1);
  const sending = r.controller.send('fold');
  await settle();
  const [post] = r.posts;
  r.controller.disconnect();
  // The relay recovered without this seat's saved projection: onopen's snapshot has no view for the seat
  // while its status still names D1, so the read fails STALE_STATUS and the table keeps showing D1 (review r6).
  const connecting = r.controller.connect({ revision: 3, view: null });
  await settle();
  await r.answer(r.pending()[0], { revision: 3, view: null }, status(D1));
  await connecting;
  assert.equal(r.state.decisionId, null, 'the controller took the viewless snapshot');
  const before = visible(r.state);
  await r.reply(post, { ok: true });
  await sending;
  assert.deepEqual(visible(r.state), before, 'the phase and the notice wait for the decision to come back');
  // The stream republishes D1; the read it starts is refused.
  r.controller.observe(viewOf(D1), { revision: 4 });
  await settle();
  await r.refuse(r.pending()[0]);
  assertLive(r.state, 'after the refused read');
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D1, requestId: post.body.requestId, input: false, retry: false, notice: null },
    'the acceptance was kept: no retry is offered');
  await r.controller.retry(); await r.controller.send('fold');
  assert.equal(r.posts.length, 1, 'the accepted fold is never sent again');
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(4, D1), status(D1, { requestId: post.body.requestId, phase: 'accepted' }));
  assert.equal(r.state.phase, 'accepted');
});

test('#396: an acceptance during a viewless reconnect holds against a read that took the status before it', async (t) => {
  const r = rig(t);
  await boot(r, 2, D1);
  const sending = r.controller.send('fold');
  await settle();
  const [post] = r.posts;
  r.controller.disconnect();
  const connecting = r.controller.connect({ revision: 3, view: null });
  await settle();
  await r.answer(r.pending()[0], { revision: 3, view: null }, status(D1));
  await connecting;
  // The poll reads (unknown is polled): its snapshot shows D1 again, and its status was taken before the
  // relay accepted the fold. The 200 arrives between the two, while the controller still has no decision (review r7).
  void r.controller.reconcile();
  await settle();
  const read = r.pending()[0];
  read.settled = true;
  read.snapshot.resolve(snap(4, D1));
  await settle();
  await r.reply(post, { ok: true });
  await sending;
  read.status.resolve(status(D1, { phase: 'unreceived' }));
  await settle();
  assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D1, requestId: post.body.requestId, input: false, retry: false, notice: null },
    'the acceptance is D1\'s: the read keeps the request and does not go back to unreceived');
  await r.controller.send('fold'); await r.controller.retry();
  assert.equal(r.posts.length, 1, 'neither the accepted fold nor a new one is sent');
});

test('#396: after a reload, the retry\'s 200 arriving before a read that took the status earlier keeps the acceptance', async (t) => {
  const saved = { decisionId: D1, requestId: '00000000-0000-4000-8000-0000000000aa', action: 'fold' };
  const r = rig(t, { values: new Map([['holdem.action.v1.game-a', JSON.stringify(saved)]]) });
  const connecting = r.controller.connect(snap(3, D1));
  await settle();
  await r.refuse(r.pending()[0]);
  await connecting;
  // The stream fails before anything is painted, and the saved request's retry is pressed (review r8).
  r.controller.disconnect();
  const retrying = r.controller.retry();
  await settle();
  assert.equal(r.posts.length, 1);
  assert.deepEqual(r.posts[0].body, saved, 'the retry resends the saved request');
  // The reconnect's read takes its status (no receipt yet) before the relay accepts the retry; the 200 arrives
  // between the read's snapshot and its status.
  const again = r.controller.connect(snap(3, D1));
  await settle();
  const read = r.pending()[0];
  read.settled = true;
  read.snapshot.resolve(snap(3, D1));
  await settle();
  await r.reply(r.posts[0], { ok: true });
  read.status.resolve(status(D1, { phase: 'unreceived' }));
  await settle();
  await again;
  await retrying;
  assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D1, requestId: saved.requestId, input: false, retry: false, notice: null },
    'the acceptance is D1\'s: the read that took the status earlier keeps the request');
  void r.controller.retry(); void r.controller.send('fold');
  await settle();
  assert.equal(r.posts.length, 1, 'neither the accepted retry nor a new fold is sent');
});

test('#396: a 200 for a request a read already found rejected leaves the correction\'s retry alone', async (t) => {
  const r = rig(t);
  await boot(r);
  const sendingA = r.controller.send('fold');
  await settle();
  const [postA] = r.posts;
  const rejectedA = status(D0, { requestId: postA.body.requestId, phase: 'rejected', reason: 'ILLEGAL_ACTION' });
  // The stream drops and comes back while A's POST is still on its way (before its deadline); the reconnect's
  // read finds A already rejected by the engine (review r8).
  r.controller.disconnect();
  const reconnecting = r.controller.connect(snap(1, D0));
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), rejectedA);
  await reconnecting;
  assert.deepEqual(visible(r.state), { phase: 'rejected', decisionId: D0, requestId: null, input: true, retry: false, notice: 'ILLEGAL_ACTION' });
  // The correction B is cut before it reaches the relay, which still reports A's rejection.
  const sendingB = r.controller.send('call');
  await settle();
  const postB = r.posts[1];
  await r.cut(postB);
  await r.answer(r.pending()[0], snap(1, D0), rejectedA);
  await sendingB;
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: postB.body.requestId, input: false, retry: false, notice: 'Failed to fetch' },
    'no retry while A is still being sent');
  // A's 200 arrives, still before its deadline.
  await r.reply(postA, { ok: true });
  await sendingA;
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: postB.body.requestId, input: false, retry: true, notice: 'Failed to fetch' },
    'A was released, so its 200 records nothing, and B\'s retry is offered');
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), rejectedA);
  assert.equal(r.state.canRetry, true, 'B\'s retry is still offered');
  const retrying = r.controller.retry();
  await settle();
  assert.equal(r.posts.length, 3);
  assert.deepEqual(r.posts[2].body, postB.body, 'the retry resends B as it was');
  await r.reply(r.posts[2], { ok: true });
  await retrying;
  assert.equal(r.state.phase, 'accepted');
});

test('#396: a stream view that brings back the held request\'s decision offers no retry while its read is pending', async (t) => {
  const r = rig(t);
  await boot(r, 2, D1);
  const lost = await lostFold(r);
  r.controller.disconnect();
  const connecting = r.controller.connect({ revision: 3, view: null });
  await settle();
  await r.answer(r.pending()[0], { revision: 3, view: null }, status(D1));
  await connecting;
  assert.equal(r.state.canRetry, false, 'no decision in view: no retry');
  // The stream republishes D1 (review r7).
  r.controller.observe(viewOf(D1), { revision: 4 });
  assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'reconciling', decisionId: D1, requestId: lost.requestId, input: false, retry: false, notice: 'Failed to fetch' });
  await r.controller.retry();
  assert.equal(r.posts.length, 1, 'a press while the read is pending sends nothing');
  await settle();
  await r.answer(r.pending()[0], snap(4, D1), status(D1, { phase: 'unreceived' }));
  assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D1, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  const again = r.controller.retry();
  await settle();
  assert.deepEqual(r.posts.at(-1).body, lost, 'the retry resends the identical request');
  await r.reply(r.posts.at(-1), { ok: true });
  await again;
  assert.equal(r.state.phase, 'accepted');
});

test('#396: connect() with an older snapshot of another decision, joining a pending read, changes nothing on screen', async (t) => {
  const r = rig(t);
  await boot(r, 2, D1);
  const sending = r.controller.send('fold');
  await settle();
  r.controller.disconnect();
  const reconnecting = r.controller.connect(snap(2, D1));
  await settle();
  // The POST's answer closes D1 while the reconnect's read is still pending: the dock is idle on D1.
  await r.reply(r.posts[0], { ok: false, code: 'STALE_DECISION' });
  await sending;
  const settled = visible(r.state);
  assert.deepEqual(settled, { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: 'STALE_DECISION' });
  // A late opening snapshot of D0, older than the view (review r6).
  const count = r.emitted.length;
  const late = r.controller.connect(snap(1, D0));
  assert.equal(r.emitted.length, count, 'it emits nothing');
  assert.deepEqual(visible(r.state), settled, 'and the dock is as it was');
  await settle();
  assert.equal(r.pending().length, 1, 'it joins the pending read');
  await r.answer(r.pending()[0], snap(2, D1), status(D1));
  await reconnecting; await late;
  assert.deepEqual(visible(r.state), settled);
  await r.controller.send('fold');
  assert.equal(r.posts.length, 1, 'a press on the closed decision sends nothing');
});

test('#396: a read whose session storage fails before the paint still keeps its revision: an older stream view is dropped', async (t) => {
  const broken = { reads: false };
  const r = rig(t, { broken });
  await boot(r);
  r.controller.disconnect();
  broken.reads = true;
  await r.controller.connect(snap(1, D0));
  // The poll's read takes D1 at revision 4, then load() throws before onSnapshot (review r6).
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(4, D1), status(D1));
  assert.equal(r.applied.length, 1, 'nothing new is painted');
  assert.equal(r.state.decisionId, D1);
  // A delayed stream publication of D0 at revision 2.
  r.controller.observe(viewOf(D0), { revision: 2 });
  assert.equal(r.state.decisionId, D1, 'revision 2 is older than the read\'s 4: the view stays');
});

test('#396: connect() that takes a newer snapshot keeps its revision when the read it starts fails', async (t) => {
  const r = rig(t);
  await boot(r, 1, D0);
  const connecting = r.controller.connect(snap(4, D1));
  await settle();
  await r.refuse(r.pending()[0]);
  await connecting;
  assert.deepEqual({ phase: r.state.phase, decisionId: r.state.decisionId }, { phase: 'unknown', decisionId: D1 });
  // A stream view the relay published before the snapshot onopen read is older than the table's view.
  r.controller.observe(viewOf(D0), { revision: 3 });
  assert.equal(r.state.decisionId, D1, 'a stream view older than onopen\'s snapshot is dropped');
});

test('#396: observe() and a read keep the view revision monotonic too', async (t) => {
  const r = rig(t);
  await boot(r, 3, D1);
  const painted = r.emitted.length;
  r.controller.observe(viewOf(D1), { revision: 2 });
  assert.equal(r.emitted.length, painted, 'an older stream view of the decision shown changes nothing');
  r.controller.observe(viewOf(D0), { revision: 2 });
  assert.equal(r.state.decisionId, D1, 'an older stream view is dropped');
  // app.js calls observe() with what it painted: the table shows D0 now, so D1's input shuts (invariant 3).
  assert.deepEqual(visible(r.emitted.at(-1)), { phase: 'idle', decisionId: D1, requestId: null, input: false, retry: false, notice: null });
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(2, D0), status(D0));
  assert.deepEqual({ phase: r.state.phase, errorCode: r.state.errorCode, decisionId: r.state.decisionId }, { phase: 'unknown', errorCode: 'STALE_SNAPSHOT', decisionId: D1 });
});

// ---------------------------------------------------------------------------------------------------
// The orderings #383's sweep leaves out (its header: a second outage after the resume, a retry the
// network cuts after the relay is back, the stream failing after connect(), another tab, other
// actions), and those within its alphabet but beyond its bounds or model (PR 386 "Not in this change").

// The first outage and the resume: the fold lost, the stream down, then back on the same decision with
// no receipt. The retry is on offer.
async function resumed(r, action = 'fold', amount) {
  await boot(r);
  const lost = await lostFold(r, action, amount);
  r.controller.disconnect();
  await boot(r, 1, D0, status(D0, { phase: 'unreceived' }));
  assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  return lost;
}

test('#396: second outage after the resume: a read pending at it is not applied, the request and its retry survive, and the next reconnect reads afresh', async (t) => {
  const r = rig(t);
  const lost = await resumed(r);
  void r.controller.reconcile();
  await settle();
  const read = r.pending()[0];
  r.controller.disconnect();
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  // The read answers after the stream failed, with a receipt it would otherwise adopt.
  await r.answer(read, snap(1, D0), status(D0, { requestId: lost.requestId, phase: 'accepted' }));
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  await boot(r, 1, D0, status(D0, { phase: 'unreceived' }));
  const retrying = r.controller.retry();
  await settle();
  await r.reply(r.posts.at(-1), { ok: true });
  await retrying;
  assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: lost.requestId, input: false, retry: false, notice: null });
  assert.deepEqual(r.posts.map((post) => post.body), [lost, lost]);
});

test('#396: second outage after the resume: a retry pending at it that is then accepted is never sent again', async (t) => {
  const r = rig(t);
  const lost = await resumed(r);
  const retrying = r.controller.retry();
  await settle();
  r.controller.disconnect();
  assert.equal(r.state.canRetry, false, 'no retry while the retry is pending');
  await r.controller.retry(); await r.controller.send('fold');
  assert.equal(r.posts.length, 2, 'a press while it is pending sends nothing');
  await r.reply(r.posts.at(-1), { ok: true });
  await retrying;
  assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: lost.requestId, input: false, retry: false, notice: null });
  await boot(r, 1, D0, status(D0, { phase: null }));
  assert.equal(r.state.phase, 'accepted', 'a later read with no receipt does not lower the acceptance');
  await r.controller.retry(); await r.controller.send('fold');
  assert.equal(r.posts.length, 2);
});

test('#396: second outage after the resume: a retry pending at it that is then cut keeps the request for the next resume', async (t) => {
  const r = rig(t);
  const lost = await resumed(r);
  const retrying = r.controller.retry();
  await settle();
  r.controller.disconnect();
  await r.cut(r.posts.at(-1));
  await r.refuse(r.pending()[0]);
  await retrying;
  assertLive(r.state, 'after the second outage');
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  await boot(r, 1, D0, status(D0, { phase: 'unreceived' }));
  const again = r.controller.retry();
  await settle();
  await r.reply(r.posts.at(-1), { ok: true });
  await again;
  assert.deepEqual(r.posts.map((post) => post.body), [lost, lost, lost]);
  assert.equal(r.state.phase, 'accepted');
});

test('#396: a retry the network cuts after the relay is back: the read decides whether it is offered again', async (t) => {
  for (const [label, outcome, expected] of [
    ['the relay has no receipt: the same request is offered again', (r) => r.answer(r.pending()[0], snap(1, D0), status(D0, { phase: 'unreceived' })),
      { phase: 'unreceived', retry: true }],
    ['the relay recorded it: accepted, never sent again', (r, lost) => r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: lost.requestId, phase: 'accepted' })),
      { phase: 'accepted', retry: false }],
    ['the read is refused too: unknown, offered again', (r) => r.refuse(r.pending()[0], refused('RELAY_UNAVAILABLE')),
      { phase: 'unknown', retry: true }],
  ]) {
    await t.test(label, async (st) => {
      const r = rig(st);
      const lost = await resumed(r);
      const retrying = r.controller.retry();
      await settle();
      await r.cut(r.posts.at(-1));
      assert.equal(r.state.phase, 'reconciling', 'the cut starts a read');
      await outcome(r, lost);
      await retrying;
      assertLive(r.state, label);
      assert.deepEqual({ phase: r.state.phase, retry: r.state.canRetry, requestId: r.state.requestId, input: !r.state.disabled },
        { ...expected, requestId: lost.requestId, input: false });
      const before = r.posts.length;
      const pressed = r.controller.retry();
      await settle();
      assert.equal(r.posts.length, before + (expected.retry ? 1 : 0), 'a press resends only an offered retry');
      if (expected.retry) { assert.deepEqual(r.posts.at(-1).body, lost); await r.reply(r.posts.at(-1), { ok: true }); }
      await pressed;
    });
  }
});

test('#396: the stream failing after connect(): its read, pending at the failure, is not applied; the request and retry survive', async (t) => {
  const r = rig(t);
  await boot(r);
  const lost = await lostFold(r);
  r.controller.disconnect();
  const connecting = r.controller.connect(snap(1, D0));
  await settle();
  const read = r.pending()[0];
  // The transport's watchdog aborts the reopened stream while connect()'s read is pending.
  r.controller.disconnect();
  await r.answer(read, snap(1, D0), status(D0, { requestId: lost.requestId, phase: 'accepted' }));
  await connecting;
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  assert.equal(r.applied.length, 1, 'the stale read applied no snapshot');
  // The next reconnect's read is made stale too, by another failure. The reconnect after it reads first,
  // and the stale read answering after that read changes nothing: no state emitted, no snapshot painted.
  const again = r.controller.connect(snap(1, D0));
  await settle();
  const older = r.pending()[0];
  r.controller.disconnect();
  const third = r.controller.connect(snap(1, D0));
  await settle();
  await r.answer(r.pending().find((pending) => pending !== older), snap(1, D0), status(D0, { phase: 'unreceived' }));
  await third;
  const settled = visible(r.state);
  assert.deepEqual(settled, { phase: 'unreceived', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  const emitted = r.emitted.length;
  const painted = r.applied.length;
  await r.answer(older, snap(1, D0), status(D0, { requestId: lost.requestId, phase: 'accepted' }));
  await again;
  assert.deepEqual(visible(r.state), settled);
  assert.equal(r.emitted.length, emitted, 'the stale answer emits no state');
  assert.equal(r.applied.length, painted, 'and paints no snapshot');
});

test('#396: another tab: its receipt locks this tab, its rejection does not release this tab\'s request, its correction does', async (t) => {
  const OTHER = '00000000-0000-4000-8000-0000000000ff';
  await t.test('another tab\'s accepted action locks a tab with no request, until the next decision', async (st) => {
    const r = rig(st);
    await boot(r);
    void r.controller.reconcile();
    await settle();
    await r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: OTHER, phase: 'accepted' }));
    assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: null, input: false, retry: false, notice: null });
    await r.controller.send('fold'); await r.controller.send('call');
    assert.equal(r.posts.length, 0, 'this tab sends nothing on a decision another tab acted on');
    r.controller.observe(viewOf(D1), { revision: 2 });
    await settle();
    await r.answer(r.pending()[0], snap(2, D1), status(D1));
    assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
  });
  await t.test('another tab\'s acceptance found after this tab\'s outage keeps this tab\'s request and offers no retry', async (st) => {
    const r = rig(st);
    await boot(r);
    const lost = await lostFold(r);
    r.controller.disconnect();
    await boot(r, 1, D0, status(D0, { requestId: OTHER, phase: 'accepted' }));
    assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: lost.requestId, input: false, retry: false, notice: 'Failed to fetch' });
    await r.controller.retry(); await r.controller.send('fold');
    assert.equal(r.posts.length, 1);
  });
  await t.test('another tab\'s rejected request is a mismatch: this tab keeps its request and its retry', async (st) => {
    const r = rig(st);
    await boot(r);
    const lost = await lostFold(r);
    r.controller.disconnect();
    await boot(r, 1, D0, status(D0, { requestId: OTHER, phase: 'rejected', reason: 'ILLEGAL_ACTION' }));
    assert.deepEqual({ ...visible(r.state), errorCode: r.state.errorCode },
      { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch', errorCode: 'RECEIPT_MISMATCH' });
  });
  await t.test('another tab\'s correction superseded this tab\'s request: released, the rejection shown, the decision locked by the correction', async (st) => {
    const r = rig(st);
    await boot(r);
    const lost = await lostFold(r);
    r.controller.disconnect();
    // The relay's status (action-receipts.js status): the receipt row is the other tab's accepted
    // correction, and its rejections list this tab's request.
    await boot(r, 1, D0, status(D0, { requestId: OTHER, phase: 'accepted', rejected: [lost.requestId] }));
    assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: null, input: false, retry: false, notice: 'ACTION_REJECTED' });
    assert.equal(r.values.size, 0, 'the released request leaves session storage');
    await r.controller.retry(); await r.controller.send('fold');
    assert.equal(r.posts.length, 1, 'nothing is sent on the decision the correction took');
  });
});

test('#396: other actions: a call, check or raise is held, retried and closed as a fold is', async (t) => {
  for (const [action, amount] of [['call'], ['check'], ['raise', 300]]) {
    await t.test(`${action}${amount ? ` ${amount}` : ''}`, async (st) => {
      const r = rig(st);
      const lost = await resumed(r, action, amount);
      assert.deepEqual({ action: lost.action, amount: lost.amount }, { action, amount });
      // Another action, or another amount, while the request is held sends nothing.
      await r.controller.send('fold'); await r.controller.send('raise', 400); await r.controller.send(action === 'call' ? 'check' : 'call');
      assert.equal(r.posts.length, 1, 'only the held request may go out');
      // The same action and amount is the retry.
      const retrying = r.controller.send(action, amount);
      await settle();
      assert.deepEqual(r.posts.at(-1).body, lost, 'the press resends the held request');
      // The resumed loop had applied it: the decision is closed.
      await r.reply(r.posts.at(-1), { ok: false, code: 'STALE_DECISION' });
      await retrying;
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D0, requestId: null, input: true, retry: false, notice: 'STALE_DECISION' });
      for (const [other, otherAmount] of [['fold'], ['check'], ['call'], ['raise', 200]]) await r.controller.send(other, otherAmount);
      assert.equal(r.posts.length, 2, 'no action is sent on the closed decision');
      r.controller.observe(viewOf(D1), { revision: 2 });
      await settle();
      await r.answer(r.pending()[0], snap(2, D1), status(D1));
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
      const next = r.controller.send(action, amount);
      await settle();
      assert.deepEqual({ decisionId: r.posts.at(-1).body.decisionId, action: r.posts.at(-1).body.action }, { decisionId: D1, action });
      assert.notEqual(r.posts.at(-1).body.requestId, lost.requestId);
      await r.reply(r.posts.at(-1), { ok: true });
      await next;
    });
  }
});

test('#396: a POST that times out before the outage: the read decides, and its late answer is still adopted if it is an acceptance', async (t) => {
  await t.test('the relay recorded it: accepted, never offered or sent again across the outage', async (st) => {
    const r = rig(st);
    await boot(r);
    const sending = r.controller.send('fold');
    await settle();
    st.mock.timers.tick(TIMEOUT_MS);
    await settle();
    assert.equal(r.state.phase, 'reconciling', 'the deadline starts a read');
    await r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: r.posts[0].body.requestId, phase: 'accepted' }));
    await sending;
    assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: r.posts[0].body.requestId, input: false, retry: false, notice: 'TIMEOUT' });
    r.controller.disconnect();
    assert.equal(r.state.canRetry, false, 'the acceptance seen keeps the retry off through the outage');
    await r.reply(r.posts[0], { ok: true });
    await boot(r, 1, D0, status(D0, { requestId: r.posts[0].body.requestId, phase: 'delivered' }));
    assert.equal(r.state.phase, 'delivered');
    await r.controller.retry(); await r.controller.send('fold');
    assert.equal(r.posts.length, 1);
  });
  await t.test('the read is refused: the retry is offered; the POST\'s late 200 then takes it back, also after a disconnect', async (st) => {
    const r = rig(st);
    await boot(r);
    const sending = r.controller.send('fold');
    await settle();
    st.mock.timers.tick(TIMEOUT_MS);
    await settle();
    await r.refuse(r.pending()[0]);
    await sending;
    const [timedOut] = r.posts;
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: timedOut.body.requestId, input: false, retry: true, notice: 'TIMEOUT' });
    r.controller.disconnect();
    await r.reply(timedOut, { ok: true });
    assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: timedOut.body.requestId, input: false, retry: false, notice: null });
    assert.deepEqual(visible(r.emitted.at(-1)), visible(r.state), 'and app.js paints the acceptance without the TIMEOUT notice');
  });
  await t.test('the read is refused; the POST\'s late refusal changes nothing', async (st) => {
    const r = rig(st);
    await boot(r);
    const sending = r.controller.send('fold');
    await settle();
    st.mock.timers.tick(TIMEOUT_MS);
    await settle();
    await r.refuse(r.pending()[0]);
    await sending;
    const before = visible(r.state);
    await r.reply(r.posts[0], { ok: false, code: 'GAME_PAUSED' });
    assert.deepEqual(visible(r.state), before);
    assert.equal(r.pending().length, 0, 'and starts no read');
  });
});

test('#396: two presses after the manager reports error: each GAME_PAUSED keeps the one request; a press while one is pending sends nothing', async (t) => {
  const r = rig(t);
  await boot(r);
  const sending = r.controller.send('fold');
  await settle();
  const fold = r.posts[0].body;
  await r.reply(r.posts[0], { ok: false, code: 'GAME_PAUSED' });
  await r.refuse(r.pending()[0]);
  await sending;
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: fold.requestId, input: false, retry: true, notice: 'GAME_PAUSED' });
  for (let press = 0; press < 2; press += 1) {
    const retrying = r.controller.retry();
    await settle();
    await r.controller.retry(); await r.controller.send('fold');
    assert.equal(r.posts.length, 2 + press, 'a second press while the retry is pending sends nothing');
    await r.reply(r.posts.at(-1), { ok: false, code: 'GAME_PAUSED' });
    assert.equal(r.state.phase, 'reconciling');
    await r.controller.retry();
    assert.equal(r.posts.length, 2 + press, 'nor while its read is pending');
    await r.refuse(r.pending()[0]);
    await retrying;
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: fold.requestId, input: false, retry: true, notice: 'GAME_PAUSED' });
  }
  assert.deepEqual(r.posts.map((post) => post.body), [fold, fold, fold]);
  r.controller.disconnect();
  await boot(r, 1, D0, status(D0, { phase: 'unreceived' }));
  const accepted = r.controller.retry();
  await settle();
  await r.reply(r.posts.at(-1), { ok: true });
  await accepted;
  assert.deepEqual(visible(r.state), { phase: 'accepted', decisionId: D0, requestId: fold.requestId, input: false, retry: false, notice: null });
});

test('#396: reads that answer accepted before the outage, and again during it with no receipt change, never reopen the retry', async (t) => {
  const r = rig(t);
  await boot(r);
  const sending = r.controller.send('fold');
  await settle();
  const fold = r.posts[0].body;
  // A hint-clear's read sees the receipt while the POST is pending; the POST is then cut.
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: fold.requestId, phase: 'accepted' }));
  assert.equal(r.state.phase, 'accepted');
  await r.cut(r.posts[0]);
  await r.refuse(r.pending()[0]);
  await sending;
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: fold.requestId, input: false, retry: false, notice: 'Failed to fetch' });
  r.controller.disconnect();
  assert.equal(r.state.canRetry, false);
  // During the outage a read reaches the relay and finds the same receipt: no transition.
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: fold.requestId, phase: 'accepted' }));
  assert.equal(r.state.phase, 'accepted');
  for (const [answer, phase] of [[status(D0), 'accepted'], [status(D0, { phase: 'unreceived' }), 'accepted'],
    [status(D0, { requestId: fold.requestId, phase: 'accepted' }), 'accepted'], [status(D0, { requestId: fold.requestId, phase: 'delivered' }), 'delivered'],
    [status(D0, { requestId: fold.requestId, phase: 'accepted' }), 'delivered'], [status(D0, { requestId: fold.requestId, phase: 'consumed' }), 'consumed']]) {
    await boot(r, 1, D0, answer);
    assert.deepEqual({ phase: r.state.phase, retry: r.state.canRetry, requestId: r.state.requestId }, { phase, retry: false, requestId: fold.requestId });
  }
  await r.controller.retry(); await r.controller.send('fold');
  assert.equal(r.posts.length, 1, 'the accepted fold is never sent again');
});

test('#396: hint-clear: a refused read before the outage keeps the acceptance; one joining a pending read reads once', async (t) => {
  await t.test('refused before the outage', async (st) => {
    const r = rig(st);
    await boot(r);
    const sending = r.controller.send('fold');
    await settle();
    await r.reply(r.posts[0], { ok: true });
    await sending;
    void r.controller.reconcile();
    await settle();
    await r.refuse(r.pending()[0], refused('RELAY_UNAVAILABLE'));
    assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: r.posts[0].body.requestId, input: false, retry: false, notice: null });
    r.controller.disconnect();
    await boot(r, 1, D0, status(D0, { requestId: r.posts[0].body.requestId, phase: 'delivered' }));
    assert.equal(r.state.phase, 'delivered');
    assert.equal(r.posts.length, 1);
  });
  await t.test('joining a pending read', async (st) => {
    const r = rig(st);
    await boot(r);
    const lost = await lostFold(r);
    void r.controller.reconcile();
    await settle();
    void r.controller.reconcile();
    await settle();
    assert.equal(r.pending().length, 1, 'the hint-clear joins the poll\'s read');
    await r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: lost.requestId, phase: 'delivered' }));
    assert.equal(r.state.phase, 'delivered');
    assert.equal(r.applied.length, 2, 'one read, applied once');
  });
});

test('#396: receipts are per decision: after D0\'s fold is consumed, D1 opens with input and its fold is a new request', async (t) => {
  const r = rig(t);
  await boot(r);
  const sending = r.controller.send('fold');
  await settle();
  const fold = r.posts[0].body;
  await r.reply(r.posts[0], { ok: true });
  await sending;
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: fold.requestId, phase: 'consumed' }));
  assert.equal(r.state.phase, 'consumed');
  r.controller.disconnect();
  // The relay moved to the next hand while the stream was down: the reconnect finds D1.
  await boot(r, 4, D1, status(D1));
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
  const next = r.controller.send('fold');
  await settle();
  assert.equal(r.posts.length, 2);
  assert.equal(r.posts[1].body.decisionId, D1);
  assert.notEqual(r.posts[1].body.requestId, fold.requestId);
  await r.reply(r.posts[1], { ok: true });
  await next;
  assert.equal(r.state.phase, 'accepted');
});

test('#396: a late answer to D0\'s retry arriving after D1 opened changes nothing on D1', async (t) => {
  for (const [label, settleRetry] of [
    ['STALE_DECISION', (r, post) => r.reply(post, { ok: false, code: 'STALE_DECISION' })],
    ['DECISION_CLOSED', (r, post) => r.reply(post, { ok: false, code: 'DECISION_CLOSED' })],
    ['200 ok', (r, post) => r.reply(post, { ok: true })],
    ['a cut', (r, post) => r.cut(post)],
  ]) {
    await t.test(label, async (st) => {
      const r = rig(st);
      const lost = await resumed(r);
      const retrying = r.controller.retry();
      await settle();
      const retry = r.posts.at(-1);
      assert.deepEqual(retry.body, lost);
      r.controller.observe(viewOf(D1), { revision: 2 });
      await settle();
      await r.answer(r.pending()[0], snap(2, D1), status(D1));
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
      await settleRetry(r, retry);
      await retrying;
      assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
      assert.equal(r.pending().length, 0, 'it starts no read');
      const check = r.controller.send('check');
      await settle();
      assert.deepEqual({ decisionId: r.posts.at(-1).body.decisionId, action: r.posts.at(-1).body.action }, { decisionId: D1, action: 'check' }, 'D1 is not closed');
      await r.reply(r.posts.at(-1), { ok: true });
      await check;
    });
  }
});

test('#396: a cancellation proof stales the read pending at it: the poll then reads afresh and only that read unlocks', async (t) => {
  const r = rig(t);
  await boot(r);
  const sending = r.controller.send('fold');
  await settle();
  const fold = r.posts[0].body;
  // A hint-clear's read is pending when the gate's refusal, with its proof of cancellation, arrives.
  void r.controller.reconcile();
  await settle();
  const before = r.pending()[0];
  await r.reply(r.posts[0], { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D0, requestId: fold.requestId } });
  await sending;
  assert.deepEqual(visible(r.state), { phase: 'paused', decisionId: D0, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' });
  // The poll (paused is polled) reads afresh; the earlier read, saying the gate is open, is not applied.
  void r.controller.reconcile();
  await settle();
  assert.equal(r.pending().length, 2, 'the poll does not join the read the proof made stale');
  const fresh = r.pending()[1];
  await r.answer(before, snap(1, D0), status(D0, { paused: false }));
  assert.equal(r.state.phase, 'reconciling');
  await r.answer(fresh, snap(1, D0), status(D0, { paused: true }));
  assert.equal(r.state.phase, 'paused');
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), status(D0, { paused: false }));
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D0, requestId: null, input: true, retry: false, notice: 'ACTION_CANCELLED' });
});

// The proof moves the read ticket on, so that a read pending at it stays stale however many polls follow:
// answered after two of them (as many as the reads started since the boot, so a ticket counted afresh
// from the proof would meet it again), its open gate is not applied.
test('#403: the read pending at a cancellation proof stays stale through the polls that follow it', async (t) => {
  const r = rig(t);
  await boot(r);
  const sending = r.controller.send('fold');
  await settle();
  const fold = r.posts[0].body;
  void r.controller.reconcile();
  await settle();
  const before = r.pending()[0];
  await r.reply(r.posts[0], { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D0, requestId: fold.requestId } });
  await settledNow(sending, 'the answered POST');
  for (let poll = 0; poll < 2; poll += 1) {
    void r.controller.reconcile();
    await settle();
    // As the relay answers once it recorded the proof (server/action-receipts.js status()).
    await r.answer(r.pending().find((read) => read !== before), snap(1, D0), status(D0, { paused: true, phase: 'unreceived', cancelled: [fold.requestId] }));
    assert.equal(r.state.phase, 'paused');
  }
  await r.answer(before, snap(1, D0), status(D0, { paused: false, phase: 'unreceived' }));
  assert.deepEqual(visible(r.state), { phase: 'paused', decisionId: D0, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' },
    'the earlier read\'s open gate is not applied');
  void r.controller.send('fold');
  await settle();
  assert.equal(r.posts.length, 1, 'a press sends nothing');
});

// ---------------------------------------------------------------------------------------------------
// #403 ①: app.js skips the paint of a read's snapshot older than the last frame it applied (a frame with
// no view moves its revision with no observe()), and says so: its onSnapshot returns false. A read whose
// paint was skipped does not count as a paint: on a decision the table does not show, input and the
// retry stay shut and the phase stays one the poll reads again, so a later read, at the caught-up
// revision, paints it. On the decision the table already shows nothing is unpainted, and the read
// applies as any other.

test('#403: a read whose paint app.js skips, of a decision the table does not show, leaves input and the retry shut until a read paints it', async (t) => {
  const r = rig(t);
  await boot(r, 1, D0);
  // A held request on D0 whose answer was lost, with its retry on offer and the notice of the cut.
  const lost = await lostFold(r);
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch' });
  // The poll reads D1; app.js skips its paint.
  r.paints.skip = 1;
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(3, D1), status(D1));
  assertLive(r.state, 'after the skipped paint');
  assert.deepEqual({ ...visible(r.state), errorCode: r.state.errorCode, applied: r.applied.length },
    { phase: 'unknown', decisionId: D1, requestId: lost.requestId, input: false, retry: false, notice: 'Failed to fetch', errorCode: 'UNPAINTED', applied: 1 },
    'nothing opens on the D0 the table shows, and D0\'s notice stays');
  void r.controller.send('fold'); void r.controller.retry();
  await settle();
  assert.equal(r.posts.length, 1, 'a press sends nothing');
  // The next poll paints D1.
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(4, D1), status(D1));
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: null });
  const fold = r.controller.send('fold');
  await settle();
  assert.deepEqual(r.posts.map(({ body }) => body.decisionId), [D0, D1], 'one fold, of the decision painted');
  await r.reply(r.posts.at(-1), { ok: true });
  await fold;
});

test('#403: a read whose paint app.js skips, of the decision the table already shows and with no request, applies as any read', async (t) => {
  // The gate reopening while the table shows D0 opens input.
  const r = rig(t);
  await boot(r, 1, D0, status(D0, { paused: true }));
  assert.equal(r.state.phase, 'paused');
  r.paints.skip = 1;
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), status(D0));
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D0, requestId: null, input: true, retry: false, notice: null });
});

test('#403: a read whose paint app.js skips, of the decision the table already shows, applies as any read', async (t) => {
  const r = rig(t);
  await boot(r, 1, D0);
  const lost = await lostFold(r);
  r.paints.skip = 1;
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), status(D0));
  assert.deepEqual({ ...visible(r.state), errorCode: r.state.errorCode },
    { phase: 'unreceived', decisionId: D0, requestId: lost.requestId, input: false, retry: true, notice: 'Failed to fetch', errorCode: null },
    'the read applies: the retry is offered on the D0 the table shows');
  r.paints.skip = 1;
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(1, D0), status(D0, { requestId: lost.requestId, phase: 'rejected', reason: 'STALE_DECISION' }));
  assert.deepEqual(visible(r.state), { phase: 'rejected', decisionId: D0, requestId: null, input: true, retry: false, notice: 'STALE_DECISION' });
});

// Before the first paint (a reload whose first read failed) the table shows no decision, and a read whose
// paint app.js skips applies as any read, as on main: a receipt it finds keeps the saved request from
// being sent again.
test('#403: before the first paint, a read whose paint app.js skips applies as any read: its receipt keeps the retry shut', async (t) => {
  const saved = { decisionId: D1, requestId: '00000000-0000-4000-8000-0000000000aa', action: 'fold' };
  const r = rig(t, { values: new Map([['holdem.action.v1.game-a', JSON.stringify(saved)]]) });
  const connecting = r.controller.connect(snap(1, D1));
  await settle();
  await r.refuse(r.pending()[0]);
  await connecting;
  assert.equal(r.state.requestId, saved.requestId, 'the saved request is held');
  r.paints.skip = 1;
  void r.controller.reconcile();
  await settle();
  await r.answer(r.pending()[0], snap(2, D1), status(D1, { requestId: saved.requestId, phase: 'delivered' }));
  assert.deepEqual(visible(r.state), { phase: 'delivered', decisionId: D1, requestId: saved.requestId, input: false, retry: false, notice: null });
  void r.controller.retry(); void r.controller.send('fold');
  await settle();
  assert.equal(r.posts.length, 0, 'the delivered request is never sent again');
});

// A read whose paint app.js skipped proves nothing to the table: until a read paints its decision the
// retry stays shut, also once a stream frame paints that decision. That read applies what the status
// says of the request held (its receipt, or its cancellation or rejection by the relay), as main applies
// it; with no receipt it offers the retry again, as main does.
const SAVED_D1 = { decisionId: D1, requestId: '00000000-0000-4000-8000-0000000000aa', action: 'fold' };
const UNPAINTED_RECEIPTS = [
  // [label, status fields given the saved request id, the state the painting read leaves]
  ['delivered', (requestId) => ({ requestId, phase: 'delivered' }), { phase: 'delivered', requestId: SAVED_D1.requestId, input: false, retry: false, notice: null }],
  ['accepted', (requestId) => ({ requestId, phase: 'accepted' }), { phase: 'accepted', requestId: SAVED_D1.requestId, input: false, retry: false, notice: null }],
  ['cancelled', (requestId) => ({ cancelled: [requestId] }), { phase: 'idle', requestId: null, input: true, retry: false, notice: 'ACTION_CANCELLED' }],
  ['rejected', (requestId) => ({ requestId: '00000000-0000-4000-8000-0000000000bb', phase: 'delivered', rejected: [requestId] }), { phase: 'delivered', requestId: null, input: false, retry: false, notice: 'ACTION_REJECTED' }],
  ['unreceived', () => ({}), { phase: 'unreceived', requestId: SAVED_D1.requestId, input: false, retry: true, notice: null }],
];
for (const [label, fieldsOf, end] of UNPAINTED_RECEIPTS) {
  test(`#403: a skipped paint of a saved request's decision (${label}) keeps its retry shut when a stream frame paints that decision, until a read applies it`, async (t) => {
    const r = rig(t, { values: new Map([['holdem.action.v1.game-a', JSON.stringify(SAVED_D1)]]) });
    const connecting = r.controller.connect(snap(2, D1));
    await settle();
    await r.refuse(r.pending()[0]);
    await settledNow(connecting, 'the reload');
    // A replayed frame paints D0; the poll reads D1, whose paint app.js skips.
    r.controller.observe(viewOf(D0), { revision: 1 });
    r.paints.skip = 1;
    void r.controller.reconcile();
    await settle();
    await r.answer(r.pending()[0], snap(2, D1), status(D1, fieldsOf(SAVED_D1.requestId)));
    assert.deepEqual({ ...visible(r.state), errorCode: r.state.errorCode },
      { phase: 'unknown', decisionId: D1, requestId: SAVED_D1.requestId, input: false, retry: false, notice: null, errorCode: 'UNPAINTED' });
    // The stream republishes D1 (at 4: a frame app.js applied at 3 overtook the read): the table shows
    // it, but no read has applied it.
    r.controller.observe(viewOf(D1), { revision: 4 });
    assert.equal(r.state.canRetry, false, 'no retry before a read applies D1');
    void r.controller.retry();
    await settle();
    assert.equal(r.posts.length, 0, 'the saved request is not sent');
    // The poll's next read paints D1 and applies its status.
    void r.controller.reconcile();
    await settle();
    await r.answer(r.pending()[0], snap(4, D1), status(D1, fieldsOf(SAVED_D1.requestId)));
    assertLive(r.state, 'after the painting read');
    assert.deepEqual({ ...visible(r.state), errorCode: r.state.errorCode }, { ...end, decisionId: D1, errorCode: null });
    void r.controller.retry();
    await settle();
    assert.deepEqual(r.posts.map(({ body }) => body.requestId), end.retry ? [SAVED_D1.requestId] : [],
      end.retry ? 'with no receipt the retry sends the saved request' : 'the saved request is never sent');
  });
}

// ---------------------------------------------------------------------------------------------------
// #403 ③: while a reconnect snapshot has no view for the seat (the relay recovered without its saved
// projection) the controller's decision is null, and the table still shows the decision the POST was
// sent on. An answer that ends the request held then (DECISION_CLOSED, STALE_DECISION, the gate's proof
// that this request was cancelled, ACTION_CANCELLED, ACTION_REJECTED) acts on it whatever decision the
// controller holds: it is released, and a closed decision stays closed. The phase and the read wait for
// the controller's decision; the notice, as every notice, is the decision's the table shows. When the
// decision comes back with a status that names no receipt (the issue's run) no retry of the answered
// request is offered. A network failure leaves the outcome unknown: the request is kept, and the retry
// offered.
// What the test expects settled with no further read answered: a change that leaves it waiting on a read
// fails here, naming it, instead of at the runner's test timeout.
async function settledNow(promise, what) {
  let done = false;
  const tracked = promise.finally(() => { done = true; });
  await settle();
  assert.ok(done, `${what} settles with no further read answered`);
  return tracked;
}
async function viewlessPost(r) {
  await boot(r, 2, D1);
  const sending = r.controller.send('fold');
  await settle();
  const [post] = r.posts;
  r.controller.disconnect();
  const connecting = r.controller.connect({ revision: 3, view: null });
  await settle();
  await r.answer(r.pending()[0], { revision: 3, view: null }, status(D1));
  await settledNow(connecting, 'the reconnect');
  assert.deepEqual({ decisionId: r.state.decisionId, phase: r.state.phase, errorCode: r.state.errorCode }, { decisionId: null, phase: 'unknown', errorCode: 'STALE_STATUS' },
    'the controller took the viewless snapshot and its read failed');
  return { post, sending };
}
const VIEWLESS_ANSWERS = [
  // [label, answer to the fold (given its requestId), the status when D1 comes back, end phase, notice, input]
  ['DECISION_CLOSED', () => ({ ok: false, code: 'DECISION_CLOSED' }), {}, 'idle', 'DECISION_CLOSED', true],
  ['STALE_DECISION', () => ({ ok: false, code: 'STALE_DECISION' }), {}, 'idle', 'STALE_DECISION', true],
  ['GAME_PAUSED with the proof of its cancellation', (requestId) => ({ ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D1, requestId } }), { paused: true }, 'paused', 'ACTION_CANCELLED', false],
  ['ACTION_CANCELLED', () => ({ ok: false, code: 'ACTION_CANCELLED' }), {}, 'idle', 'ACTION_CANCELLED', true],
  ['ACTION_REJECTED', () => ({ ok: false, code: 'ACTION_REJECTED' }), {}, 'idle', 'ACTION_REJECTED', true],
];
for (const [label, answerOf, statusFields, endPhase, endNotice, endInput] of VIEWLESS_ANSWERS) {
  test(`#403: ${label} answering a POST during a viewless reconnect releases the request: no retry is offered when the decision comes back`, async (t) => {
    const r = rig(t);
    const { post, sending } = await viewlessPost(r);
    const before = { ...visible(r.state), errorCode: r.state.errorCode };
    await r.reply(post, answerOf(post.body.requestId));
    await settledNow(sending, 'the answered POST');
    assertLive(r.state, 'after the answer');
    assert.deepEqual({ ...visible(r.state), errorCode: r.state.errorCode }, { ...before, requestId: null, notice: endNotice },
      'the request is released and the D1 the table shows says why; the phase and its error code wait for the decision');
    assert.equal(r.pending().length, 0, 'no read starts while the controller has no decision');
    // The stream republishes D1; its read finds no receipt.
    r.controller.observe(viewOf(D1), { revision: 4 });
    await settle();
    await r.answer(r.pending()[0], snap(4, D1), status(D1, statusFields));
    assert.deepEqual(visible(r.state), { phase: endPhase, decisionId: D1, requestId: null, input: endInput, retry: false, notice: endNotice });
    // Neither is awaited: a POST they wrongly send is never answered, so the count fails here.
    void r.controller.retry();
    if (label === 'DECISION_CLOSED' || label === 'STALE_DECISION') void r.controller.send('fold');
    await settle();
    assert.equal(r.posts.length, 1, 'the answered fold is never sent again');
  });
}

// An answer that does not end the request (a network failure, a relay that could not take it, a pause
// whose proof is not this request's) leaves the outcome unknown: the request is kept, and neither the
// notice nor the phase moves while the controller has no decision.
const VIEWLESS_UNKNOWN = [
  ['a network failure', (r, post) => r.cut(post)],
  ['RELAY_UNAVAILABLE', (r, post) => r.reply(post, { ok: false, code: 'RELAY_UNAVAILABLE' })],
  ['GAME_PAUSED with no proof', (r, post) => r.reply(post, { ok: false, code: 'GAME_PAUSED' })],
  ['GAME_PAUSED proving another request\'s cancellation', (r, post) => r.reply(post, { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D1, requestId: '00000000-0000-4000-8000-0000000000bb' } })],
  ['GAME_PAUSED proving this request id\'s cancellation on another decision', (r, post) => r.reply(post, { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D0, requestId: post.body.requestId } })],
];
for (const [label, answer] of VIEWLESS_UNKNOWN) {
  test(`#403: ${label} answering a POST during a viewless reconnect keeps the request: the retry is offered when the decision comes back`, async (t) => {
    const r = rig(t);
    const { post, sending } = await viewlessPost(r);
    const before = { ...visible(r.state), errorCode: r.state.errorCode };
    await answer(r, post);
    await settledNow(sending, 'the answered POST');
    assert.deepEqual({ ...visible(r.state), errorCode: r.state.errorCode }, before, 'the outcome is unknown: the request is kept, and no notice is set');
    assert.equal(r.pending().length, 0, 'no read starts while the controller has no decision');
    r.controller.observe(viewOf(D1), { revision: 4 });
    await settle();
    await r.answer(r.pending()[0], snap(4, D1), status(D1));
    assert.deepEqual(visible(r.state), { phase: 'unreceived', decisionId: D1, requestId: post.body.requestId, input: false, retry: true, notice: null });
    const retrying = r.controller.retry();
    await settle();
    assert.deepEqual(r.posts.map(({ body }) => body.requestId), [post.body.requestId, post.body.requestId], 'the retry sends the same request');
    await r.reply(r.posts.at(-1), { ok: true });
    await retrying;
  });
}

// The relay's own status lists a request its ledger cancelled or rejected (server/action-receipts.js
// status(): `cancelled` from the cancellation ledger of the current decision; `rejected` from the current
// receipt row's rejections, the row being another request: another tab's correction), so a read releases
// it too: the answer and the read agree, and the notice the answer set stays.
test('#403: an answer during a viewless reconnect and a status listing the request agree on the release and the notice', async (t) => {
  const OTHER = '00000000-0000-4000-8000-0000000000bb';
  for (const [code, fields, end] of [
    ['ACTION_CANCELLED', (requestId) => ({ cancelled: [requestId] }), { phase: 'idle', input: true }],
    ['ACTION_REJECTED', (requestId) => ({ requestId: OTHER, phase: 'delivered', rejected: [requestId] }), { phase: 'delivered', input: false }],
  ]) {
    await t.test(code, async (tt) => {
      const r = rig(tt);
      const { post, sending } = await viewlessPost(r);
      await r.reply(post, { ok: false, code });
      await settledNow(sending, 'the answered POST');
      r.controller.observe(viewOf(D1), { revision: 4 });
      await settle();
      await r.answer(r.pending()[0], snap(4, D1), status(D1, fields(post.body.requestId)));
      assert.deepEqual(visible(r.state), { ...end, decisionId: D1, requestId: null, retry: false, notice: code });
      void r.controller.retry();
      await settle();
      assert.equal(r.posts.length, 1, 'the answered request is never sent again');
    });
  }
});

// The proof's `++revision` drops a read pending at it (#396), so that only a later read can unlock. While
// the controller has no decision it does not: the read the poll has pending is the one that brings the
// decision back, and dropping it would leave the controller in 'reconciling' with no read.
test('#403: the cancellation proof during a viewless reconnect leaves the poll\'s pending read to apply', async (t) => {
  const r = rig(t);
  const { post, sending } = await viewlessPost(r);
  void r.controller.reconcile();
  await settle();
  assert.equal(r.state.phase, 'reconciling');
  await r.reply(post, { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D1, requestId: post.body.requestId } });
  await settledNow(sending, 'the answered POST');
  assert.equal(r.pending().length, 1, 'the poll\'s read is still pending');
  assert.deepEqual(visible(r.state), { phase: 'reconciling', decisionId: null, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' },
    'the phase is the pending read\'s');
  await r.answer(r.pending()[0], snap(4, D1), status(D1, { paused: true }));
  assertLive(r.state, 'after the read');
  assert.deepEqual(visible(r.state), { phase: 'paused', decisionId: D1, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' });
});

// An answer ending a request whose decision is not the controller's acts on the request alone, also when
// the controller holds another decision (the stream opened D2 during the reconnect): the POST settles at
// once, joining no read, and the proof drops no read; the read pending then is D2's, and it alone settles
// D2.
for (const [label, answerOf] of [
  ['the cancellation proof', (requestId) => ({ ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: D1, requestId } })],
  ['ACTION_CANCELLED', () => ({ ok: false, code: 'ACTION_CANCELLED' })],
  ['ACTION_REJECTED', () => ({ ok: false, code: 'ACTION_REJECTED' })],
]) {
  test(`#403: ${label} of a request held through a viewless reconnect leaves the read of the decision opened since to apply`, async (t) => {
    const r = rig(t);
    const { post, sending } = await viewlessPost(r);
    r.controller.observe(viewOf(D2), { revision: 4 });
    await settle();
    assert.equal(r.state.phase, 'reconciling', 'D2 is read');
    await r.reply(post, answerOf(post.body.requestId));
    await settledNow(sending, 'the answered POST');
    assert.equal(r.emitted.at(-1).requestId, null, 'the release is painted at once');
    assert.equal(r.pending().length, 1, 'D2\'s read is still pending');
    assert.deepEqual(visible(r.state), { phase: 'reconciling', decisionId: D2, requestId: null, input: false, retry: false, notice: null },
      'the request is released; D1\'s notice is not D2\'s, and the phase is the pending read\'s');
    await r.answer(r.pending()[0], snap(4, D2), status(D2));
    assertLive(r.state, 'after the read');
    assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D2, requestId: null, input: true, retry: false, notice: null });
  });
}

// Before the first paint (a reload whose first read failed, then its retry), an answer that ends the
// request during a viewless reconnect sets the notice of the decision the request was sent on: the
// first paint of that decision keeps it.
test('#403: an answer ending a reload\'s retry during a viewless reconnect before the first paint stays on that decision\'s first paint', async (t) => {
  const saved = { decisionId: D1, requestId: '00000000-0000-4000-8000-0000000000aa', action: 'fold' };
  const r = rig(t, { values: new Map([['holdem.action.v1.game-a', JSON.stringify(saved)]]) });
  const connecting = r.controller.connect(snap(1, D1));
  await settle();
  await r.refuse(r.pending()[0]);
  await settledNow(connecting, 'the reload');
  assert.equal(r.state.canRetry, true, 'the saved request\'s retry is offered');
  const retrying = r.controller.retry();
  await settle();
  const [post] = r.posts;
  assert.equal(post.body.requestId, saved.requestId);
  r.controller.disconnect();
  const reconnecting = r.controller.connect({ revision: 3, view: null });
  await settle();
  await r.answer(r.pending()[0], { revision: 3, view: null }, status(D1));
  await settledNow(reconnecting, 'the reconnect');
  await r.reply(post, { ok: false, code: 'ACTION_CANCELLED' });
  await settledNow(retrying, 'the answered retry');
  assert.deepEqual(visible(r.state), { phase: 'unknown', decisionId: null, requestId: null, input: false, retry: false, notice: 'ACTION_CANCELLED' });
  const emitted = r.emitted.length;
  r.controller.observe(viewOf(D1), { revision: 4 });
  assert.equal(r.emitted[emitted]?.notice?.code, 'ACTION_CANCELLED', 'D1\'s first paint keeps its notice');
  await settle();
  await r.answer(r.pending()[0], snap(4, D1), status(D1));
  assertLive(r.state, 'after the read');
  assert.deepEqual(visible(r.state), { phase: 'idle', decisionId: D1, requestId: null, input: true, retry: false, notice: 'ACTION_CANCELLED' });
  assert.equal(r.posts.length, 1, 'the cancelled request is never sent again');
});
