// The large-field lane of the lab page's state machine (#472 PR-C, createLabController in lab.js): a computation on a lane of its own,
// content that came through the gate and goes with a cover, a lock, a refused authorization and leaving the tab, and a restriction
// heard on the lane that nothing queued before it can lift. A scripted study service, no browser.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLabController } from '../server/drill-public/lab.js';

// A computation that is waited for keeps nothing in the event loop: the tests hold it while they wait.
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const FIELD = '/api/lab/field-icm';
const FGS = '/api/lab/fgs';
const GATE = '/api/lab/gate';
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const flush = async () => { for (let k = 0; k < 4; k += 1) await new Promise((resolve) => setImmediate(resolve)); };

function harness(routes, options = {}) {
  const requests = [];
  const withdrawn = [];
  const deadlines = new Set();
  const clock = { now: 1_000_000 };
  const api = async (path, options = {}) => {
    requests.push({ path, ...options });
    const answer = routes[path.split('?')[0]];
    if (answer === undefined) return { ok: false, code: 'NOT_FOUND' };
    return typeof answer === 'function' ? answer(options.body, path) : answer;
  };
  const controller = createLabController({ api, ...options, now: () => clock.now, onPaintError: (error) => { throw error; },
    setDeadline: (fn, ms) => { const handle = { at: clock.now + ms, fn }; deadlines.add(handle); return handle; }, clearDeadline: (handle) => { deadlines.delete(handle); },
    onWithdraw: (kind, code) => withdrawn.push([kind, code]), setTimer: () => 0, clearTimer: () => {} });
  const fireDeadlines = () => { for (const handle of [...deadlines]) { deadlines.delete(handle); handle.fn(); } };
  return { controller, routes, state: controller.state, requests, withdrawn, clock, deadlines, fireDeadlines, posts: (path) => requests.filter((request) => request.path === path) };
}
const ANSWER = { ok: true, fieldIcm: { kind: 'field', marker: 1 } };
const FGS_ANSWER = { ok: true, fgs: { kind: 'fgs', marker: 2 } };
const open = { ok: true, locked: false };
const usual = (extra = {}) => ({ [FIELD]: ANSWER, [FGS]: FGS_ANSWER, [GATE]: open, '/api/lab/presets': { ok: true, fieldIcm: { fieldMs: 30000, fgsMs: 90000 } }, ...extra });
const BODY = { players: 100 };
const onTab = async (h) => { await h.controller.start(); await h.controller.setMode('fieldIcm'); };

test('a computation is one request on its own lane with the time the page waits; a second while one is on its way is not sent', async () => {
  const held = deferred();
  const h = harness(usual({ [FIELD]: () => held.promise }));
  await onTab(h);
  const first = h.controller.icmRun(FIELD, BODY, 40_000);
  assert.equal(h.state.icmUi.busy, true);
  await h.controller.icmRun(FIELD, BODY, 40_000);
  assert.equal(h.posts(FIELD).length, 1);
  assert.equal(h.posts(FIELD)[0].timeoutMs, 40_000);
  held.resolve(ANSWER);
  await first;
  assert.deepEqual([h.state.icm?.route, h.state.icm?.answer, h.state.icmUi.busy], [FIELD, ANSWER.fieldIcm, false]);
  // the lab's own queue was not held up by it: a gate check goes through while one is on its way
  const slow = deferred();
  const h2 = harness(usual({ [FGS]: () => slow.promise }));
  await onTab(h2);
  const running = h2.controller.icmRun(FGS, BODY, 100_000);
  await flush();
  await h2.controller.start();
  assert.equal(h2.posts('/api/lab/presets').length, 2, 'the lab\'s own queue was answered while the computation was on its way');
  slow.resolve(FGS_ANSWER);
  await running;
  assert.equal(h2.state.icm.answer.marker, 2);
});

test('an answer that comes under a cover is put in place and not shown; the gate opening brings it back without asking again', async () => {
  const held = deferred();
  const h = harness(usual({ [FIELD]: () => held.promise }));
  await onTab(h);
  const running = h.controller.icmRun(FIELD, BODY, 40_000);
  await flush();
  for (const cover of ['hide', 'resume']) {
    const h2 = harness(usual({ [FIELD]: () => held.promise }));
    await onTab(h2);
    const on = h2.controller.icmRun(FIELD, BODY, 40_000);
    await flush();
    const back = h2.controller[cover]();
    assert.equal(h2.state.veiled, true, cover);
    held.resolve(ANSWER);
    await on;
    assert.equal(h2.state.icm?.answer?.marker, 1, `${cover}: installed under the cover`);
    if (cover === 'hide') await h2.controller.resume();
    else await back;
    await h2.controller.settled();
    assert.deepEqual([h2.state.veiled, h2.state.icm?.answer?.marker, h2.posts(FIELD).length], [false, 1, 1], `${cover}: shown once the gate said open, no second request`);
  }
  held.resolve(ANSWER);
  await running;
});

test('the content is on the gate\'s clock: a screen that holds only a computation is covered after the minute and checked again', async () => {
  const h = harness(usual());
  await onTab(h);
  await h.controller.icmRun(FIELD, BODY, 40_000);
  assert.ok(h.state.icm);
  assert.equal(h.state.veiled, false);
  h.fireDeadlines();
  assert.equal(h.state.veiled, true, 'covered at the end of the minute');
  assert.ok(h.state.icm, 'the state is kept under a cover');
  await h.controller.checkGate();
  await h.controller.settled();
  assert.equal(h.state.veiled, false);
  assert.ok(h.state.icm);
});

test('a lock takes the computation out of the state for good: the gate opening later does not bring it back; an answer after it is dropped', async () => {
  const late = deferred();
  const h = harness(usual({ [FIELD]: () => late.promise }));
  await onTab(h);
  const running = h.controller.icmRun(FIELD, BODY, 40_000);
  await flush();
  const lockedAnswer = harness(usual({ [GATE]: { ok: true, locked: true, code: 'GRID_LOCKED' } }));
  await onTab(lockedAnswer);
  await lockedAnswer.controller.icmRun(FIELD, BODY, 40_000);
  assert.ok(lockedAnswer.state.icm);
  await lockedAnswer.controller.checkGate();
  assert.deepEqual([lockedAnswer.state.icm, lockedAnswer.state.locked], [null, true]);
  // the answer of a computation that was on its way when the lock came is not installed
  const g = deferred();
  const h2 = harness(usual({ [FIELD]: () => g.promise, '/api/lab/spot': { ok: false, code: 'GRID_LOCKED' } }));
  await onTab(h2);
  const on = h2.controller.icmRun(FIELD, BODY, 40_000);
  await flush();
  await h2.controller.build({});
  assert.equal(h2.state.locked, true);
  g.resolve(ANSWER);
  await on;
  assert.equal(h2.state.icm, null, 'dropped');
  late.resolve(ANSWER);
  await running;
});

test('a measurement restriction heard on the lane takes everything off in the same step; a gate check that was waiting cannot lift the cover before the lock is applied, and a later "open" does', async () => {
  const first = deferred();
  let gates = 0;
  const shown = [];
  const h = harness(usual({
    [GATE]: () => { gates += 1; if (gates === 1) return first.promise; return gates === 2 ? open : { ok: true, locked: true, code: 'GRID_LOCKED' }; },
  }), { onState: (state) => shown.push(state.veiled) });
  await onTab(h);
  // content on the screen, so a gate check has something to do
  await h.controller.icmRun(FIELD, BODY, 40_000);
  assert.ok(h.state.icm);
  gates = 0;
  h.requests.length = 0;
  // one gate check is waiting for its answer, a second one is queued behind it
  const waiting = h.controller.checkGate();
  await flush();
  const queued = h.controller.checkGate();
  assert.equal(h.posts(GATE).length, 1, 'the first is on its way, the second not yet asked');
  // the lane hears the restriction: the cover is on in this very step, everything of the lane is off
  h.routes[FIELD] = { ok: false, code: 'GRID_LOCKED' };
  await h.controller.icmRun(FIELD, BODY, 40_000);
  assert.deepEqual([h.state.veiled, h.state.icm], [true, null]);
  shown.length = 0;
  // the waiting check comes back open, and the queued one after it is also told "open": neither uncovers before the lock is applied
  first.resolve(open);
  await waiting;
  await queued;
  await h.controller.settled();
  assert.equal(shown.includes(false), false, 'the cover was never lifted on the way to the lock');
  assert.deepEqual([h.state.locked, h.state.veiled], [true, true]);
  assert.equal(h.state.error, 'GRID_LOCKED');
  // the run is over: a later check that says "open" lifts the lock and the cover (the restriction is not kept for good)
  h.routes[GATE] = open;
  await h.controller.checkGate();
  await h.controller.settled();
  assert.deepEqual([h.state.locked, h.state.veiled], [false, false]);
});

test('a refused authorization on the lane is final at once: nothing more is sent, the content is off', async () => {
  const h = harness(usual({ [FIELD]: { ok: false, code: 'UNAUTHORIZED' } }));
  await onTab(h);
  await h.controller.icmRun(FIELD, BODY, 40_000);
  assert.equal(h.controller.authLost(), true);
  assert.equal(h.state.icm, null);
  assert.ok(h.withdrawn.some(([kind]) => kind === 'withdraw'));
  const before = h.requests.length;
  await h.controller.icmRun(FIELD, BODY, 40_000);
  assert.equal(h.requests.length, before, 'nothing more is sent');
  // content that was on screen goes too, and a refusal that comes for a superseded answer is heard all the same
  const late = deferred();
  const g = harness(usual({ [FIELD]: () => late.promise }));
  await onTab(g);
  const running = g.controller.icmRun(FIELD, BODY, 40_000);
  await flush();
  await g.controller.setMode('spot');
  late.resolve({ ok: false, code: 'FORBIDDEN' });
  await running;
  assert.equal(g.controller.authLost(), true, 'a refusal is heard even when its answer was dropped');
});

test('leaving the tab takes the computation off, and the answer of a request that was on its way is not shown on another tab', async () => {
  const held = deferred();
  const h = harness(usual({ [FIELD]: () => held.promise }));
  await onTab(h);
  const running = h.controller.icmRun(FIELD, BODY, 40_000);
  await flush();
  await h.controller.setMode('spot');
  held.resolve(ANSWER);
  await running;
  assert.equal(h.state.icm, null);
  assert.equal(h.state.icmUi.busy, false);
  await h.controller.setMode('fieldIcm');
  await h.controller.icmRun(FIELD, BODY, 40_000);
  assert.ok(h.state.icm);
  await h.controller.setMode('trainer');
  assert.equal(h.state.icm, null);
});

test('what the simulation says of the request itself came through the gate and is kept as content with its counts; other failures are a notice', async () => {
  const h = harness(usual({ [FGS]: { ok: false, code: 'LAB_FGS_UNREACHED', detail: { accepted: 28, attempts: 20000 } } }));
  await onTab(h);
  await h.controller.icmRun(FGS, BODY, 100_000);
  assert.deepEqual(h.state.icm.refusal, { code: 'LAB_FGS_UNREACHED', detail: { accepted: 28, attempts: 20000 } });
  assert.equal(h.state.icmUi.error, null);
  // a lock takes that content off as well
  const locked = harness(usual({ [FGS]: { ok: false, code: 'LAB_FGS_UNREACHED', detail: { accepted: 1, attempts: 2 } }, [GATE]: { ok: true, locked: true, code: 'GRID_LOCKED' } }));
  await onTab(locked);
  await locked.controller.icmRun(FGS, BODY, 100_000);
  await locked.controller.checkGate();
  assert.equal(locked.state.icm, null);
  await locked.controller.checkGate();
  assert.equal(locked.state.icm, null, 'still gone after the gate opens');
  const busy = harness(usual({ [FIELD]: { ok: false, code: 'LAB_BUSY' } }));
  await onTab(busy);
  await busy.controller.icmRun(FIELD, BODY, 40_000);
  assert.deepEqual([busy.state.icm, busy.state.icmUi.error?.code, busy.state.icmUi.busy], [null, 'LAB_BUSY', false]);
});

test('review i4: a restriction heard on a request that was superseded (the tab was left) still takes the content off and locks the screen', async () => {
  const held = deferred();
  const h = harness(usual({ [FIELD]: () => held.promise }));
  await onTab(h);
  const running = h.controller.icmRun(FIELD, BODY, 40_000);
  await flush();
  await h.controller.setMode('spot');
  assert.equal(h.state.locked, false);
  held.resolve({ ok: false, code: 'GRID_LOCKED' });
  await running;
  await flush();
  assert.equal(h.state.locked, true, 'the lock of a measurement run is applied whoever asked');
  assert.equal(h.state.icm, null);
});
