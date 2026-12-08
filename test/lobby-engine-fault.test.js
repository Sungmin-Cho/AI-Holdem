// #383: the lobby journey's engine-fault step (test/browser/lobby-session-journey.mjs) made
// deterministic without a browser. The journey runs the very helpers tested here
// (test/browser/lobby-engine-fault.mjs): the engine damage under the engine's mutex, and the
// poll of the table after resume.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { CLOSED_DECISION_NOTICES, HOST_TURN_OPEN, damageEngineState, pollResumedTurn, resumePollScript } from './browser/lobby-engine-fault.mjs';
import { createActionController, formatActionNotice } from '../server/public/action-controller.js';

const CLI = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../engine/cli.js');
const sleepCell = new Int32Array(new SharedArrayBuffer(4));
const sleepSync = (ms) => { Atomics.wait(sleepCell, 0, 0, ms); };
const cli = (dir, args) => JSON.parse(execFileSync(process.execPath, [CLI, ...args, '--game-dir', dir], { encoding: 'utf8', timeout: 20000 }));
const readEngine = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));

// A real engine step held between its read of state.json and its write. `step … --meta-file`
// reads the meta file inside the engine's mutation (engine/cli.js cmdStep → withMutation:
// loadState, readDecisionMeta, saveState). With a FIFO there, the step blocks in that read until
// the test writes the meta and closes the FIFO. Once a non-blocking writer can open the FIFO, the
// step is inside the read: it holds the mutex and has already read state.json.
async function heldEngineStep(t) {
  const dir = createOwnedTempDir('lobby-fault-mutex');
  cli(dir, ['init', '--ai', '2']);
  cli(dir, ['new-hand']);
  const legal = cli(dir, ['legal']);
  assert.equal(legal.ok, true);
  const fifo = path.join(dir, 'meta.fifo');
  execFileSync('mkfifo', [fifo]);
  const child = spawn(process.execPath, [CLI, 'step', legal.toAct, 'fold', '--expect-version', String(legal.stateVersion),
    '--meta-file', fifo, '--game-dir', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
  registerOwnedProcess(child, 'engine step held on a FIFO');
  let stdout = '', stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  // 'close', not 'exit': stdout is fully read only once the child's streams have closed.
  const exited = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })));
  let writer = null;
  t.after(() => {
    if (writer !== null) try { fs.closeSync(writer); } catch { /* already closed */ }
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  for (const deadline = Date.now() + 20000; writer === null;) {
    try { writer = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK); } catch (error) {
      if (error.code !== 'ENXIO') throw error;
      if (child.exitCode !== null || Date.now() > deadline) assert.fail(`the engine step never reached its meta read: ${stdout} ${stderr}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
  assert.equal(fs.readFileSync(path.join(dir, '.mutex', 'pid'), 'utf8'), String(child.pid), 'the held step owns the engine mutex');
  return {
    dir, legal,
    release() { fs.writeSync(writer, JSON.stringify({ decisionId: legal.decisionId })); fs.closeSync(writer); writer = null; },
    async finished() {
      const exit = await exited;
      assert.deepEqual(exit, { code: 0, signal: null }, stderr);
      const out = JSON.parse(stdout);
      assert.equal(out.ok, true, stdout);
      return out;
    },
  };
}

const noFifo = process.platform === 'win32' ? 'POSIX FIFO (mkfifo) holds the engine step; Windows has none' : false;

test('#383 the engine damage waits for an engine step that holds the mutex and lands on top of its write', { skip: noFifo, timeout: 60000 }, async (t) => {
  const step = await heldEngineStep(t);
  const untouched = fs.readFileSync(path.join(step.dir, 'state.json'));
  const rounds = [];
  let seen = null;
  const before = damageEngineState(step.dir, {
    beforeWrite: (bytes) => { seen = bytes; },
    // Once released, the step still has to run, save and give up the mutex; the default 3 s
    // deadline could run out on a loaded runner. The rounds sleep synchronously, which the test's
    // own timeout cannot cut, so the mutex deadline ends inside it.
    mutex: { timeoutMs: 50000, hooks: { sleep: (ms) => {
      rounds.push(ms);
      // The first round found the step's lock: nothing has been written yet. Let the step go on.
      if (rounds.length === 1) {
        assert.deepEqual(fs.readFileSync(path.join(step.dir, 'state.json')), untouched, 'the damage waits while the step holds the mutex');
        step.release();
      }
      sleepSync(ms);
    } } },
  });
  assert.ok(rounds.length >= 1, 'the damage met the mutex held by the engine step');
  const out = await step.finished();
  assert.equal(out.stateVersion, step.legal.stateVersion + 1);
  assert.deepEqual(before, seen);
  assert.equal(JSON.parse(before).stateVersion, out.stateVersion, 'the damage read what the step saved');
  const after = readEngine(step.dir);
  assert.equal(after.seats, null, 'the damage survives the step');
  assert.equal(after.stateVersion, out.stateVersion);
  assert.ok(after.hand.folded.some(Boolean), "the step's fold is in the damaged state");
});

test('#383 control: an unguarded write in the same window (the journey before #367) is overwritten by the step', { skip: noFifo, timeout: 60000 }, async (t) => {
  const step = await heldEngineStep(t);
  const file = path.join(step.dir, 'state.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file)), seats: null }));
  assert.equal(readEngine(step.dir).seats, null);
  step.release();
  const out = await step.finished();
  const after = readEngine(step.dir);
  assert.equal(after.stateVersion, out.stateVersion);
  assert.ok(Array.isArray(after.seats) && after.seats.length === 3, 'the step saved the state it read before the damage');
});

// The releases of the engine mutex taken through these hooks. A release removes its acquisition's
// pid file through hooks.unlinkPid, at once or, when Windows refuses the deletion for a moment,
// from the engine's timer (engine/state.js releaseMutex, finishUnfinished). The pid file's removal
// is the release: the emptied directory may stay behind on Windows for the next acquirer to take.
// Each successful removal records whether the damage was on disk at that moment.
function mutexReleases(dir) {
  const removed = [];
  const hooks = { unlinkPid: (file) => { const damaged = readEngine(dir).seats === null; fs.unlinkSync(file); removed.push(damaged); } };
  return {
    hooks,
    async settled() {
      for (const deadline = Date.now() + 30000; removed.length === 0 && Date.now() < deadline;) await new Promise((resolve) => setTimeout(resolve, 50));
      return [...removed];
    },
  };
}

test('#383 the engine damage is written before the one mutex acquisition that guards it is released', { timeout: 60000 }, async () => {
  const dir = createOwnedTempDir('lobby-fault-held');
  cli(dir, ['init', '--ai', '2']);
  const releases = mutexReleases(dir);
  damageEngineState(dir, { mutex: { hooks: releases.hooks } });
  // One release, after the write: a helper that released the mutex before the write (or between
  // the read and the write) records a release with no damage on disk.
  assert.deepEqual(await releases.settled(), [true], 'one acquisition, released only after the damage was written');
  assert.equal(readEngine(dir).seats, null);
});

test('#383 the engine damage checks the loop inside the mutex and writes nothing when the check fails', { timeout: 60000 }, async () => {
  const dir = createOwnedTempDir('lobby-fault-check');
  cli(dir, ['init', '--ai', '2']);
  const untouched = fs.readFileSync(path.join(dir, 'state.json'));
  const releases = mutexReleases(dir);
  let held = null;
  assert.throws(() => damageEngineState(dir, { mutex: { hooks: releases.hooks }, beforeWrite: (bytes) => {
    // The check runs while this process holds the engine mutex, on the bytes it is about to replace:
    // no engine step can save between the read, the check and the write.
    held = { owner: fs.readFileSync(path.join(dir, '.mutex', 'pid'), 'utf8'), current: bytes.equals(fs.readFileSync(path.join(dir, 'state.json'))) };
    throw new Error('not playing');
  } }), /not playing/);
  assert.deepEqual(held, { owner: String(process.pid), current: true });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'state.json')), untouched);
  assert.deepEqual(await releases.settled(), [false], 'the mutex is released, with nothing written');
});

// A table frame for the poll's browser expression. The expression reads only these elements.
function fakeTable(initial = {}) {
  const clicks = [];
  const el = (id, fields) => ({ id, hidden: false, disabled: false, textContent: '', classes: [],
    classList: { contains(name) { return this.owner.classes.includes(name); } }, click() { clicks.push(id); },
    closest: () => ({ classList: { toggle() {} } }), ...fields });
  const nodes = {
    '#action-bar': el('action-bar', { hidden: true }), '#btn-fold': el('btn-fold'), '#conn': el('conn', { classes: ['off'] }),
    '#action-notice': el('action-notice', { hidden: true }), '#action-retry': el('action-retry', { hidden: true, disabled: true }),
    '#action-status': el('action-status', { textContent: '현재 차례를 확인하는 중…' }),
  };
  for (const node of Object.values(nodes)) node.classList.owner = node;
  const set = ({ bar, fold, connected, notice, retry, status }) => {
    if (bar !== undefined) nodes['#action-bar'].hidden = !bar;
    if (fold !== undefined) nodes['#btn-fold'].disabled = !fold;
    if (connected !== undefined) nodes['#conn'].classes = [connected ? 'on' : 'off'];
    if (notice !== undefined) Object.assign(nodes['#action-notice'], { hidden: !notice, textContent: notice || '' });
    if (retry !== undefined) Object.assign(nodes['#action-retry'], { hidden: !retry, disabled: !retry });
    if (status !== undefined) nodes['#action-status'].textContent = status;
  };
  set(initial);
  const contentDocument = { querySelector: (selector) => nodes[selector] ?? null };
  const document = { querySelector: (selector) => (selector === '#table' ? { contentDocument } : null) };
  return { document, clicks, set };
}
const run = (expression, document, now) => new Function('document', 'Date', `return ${expression};`)(document, { now });
// `sleep` advances the clock and refuses to run more than `limit` times, so a poll that never stops
// fails the test instead of spinning on a clock that only moves when it is told to.
const fakeClock = (start = 1_700_000_000_000, limit = 1000) => {
  let at = start, sleeps = 0;
  const advance = (ms) => { at += ms; };
  return { now: () => at, advance, sleep: async (ms) => {
    if (++sleeps > limit) throw new Error(`the poll slept ${limit} times without stopping`);
    advance(ms);
  } };
};
const POLL = { timeout: 10000 };
// The table after a refused fold, as server/public/app.js paints it (and as the refused probe
// recorded it): the bar stays up for the retained decision, fold is disabled while the action is
// pending, the retry is offered, and the refusal's notice stays shown (the controller keeps it on
// the same decision until a post succeeds). Fold stays disabled until the next decision opens.
const REFUSED = { bar: true, fold: false, connected: true, retry: true, notice: formatActionNotice({ code: 'GAME_PAUSED' }) };
const STALE = formatActionNotice({ code: 'STALE_DECISION' }), CLOSED = formatActionNotice({ code: 'DECISION_CLOSED' });
const CANCELLED = formatActionNotice({ code: 'ACTION_CANCELLED' });

test('#383 path 3: a stale decision is not open, whatever its buttons show', () => {
  const clock = fakeClock();
  const deadline = clock.now() + 60000;
  assert.deepEqual(CLOSED_DECISION_NOTICES, [STALE, CLOSED]);
  // A retry answered STALE_DECISION while the table was disconnected: the controller is idle on
  // the old view, so the bar shows fold enabled and the notice says the turn moved on.
  const table = fakeTable({ bar: true, fold: true, connected: false, notice: STALE });
  assert.equal(run(HOST_TURN_OPEN, table.document, clock.now), true, 'the bare predicate the poll used before #383 takes it as open');
  assert.equal(run(resumePollScript(deadline), table.document, clock.now), 'waiting: disconnected');
  table.set({ connected: true });
  assert.equal(run(resumePollScript(deadline), table.document, clock.now), `waiting: notice ${STALE}`);
  table.set({ notice: CLOSED });
  assert.equal(run(resumePollScript(deadline), table.document, clock.now), `waiting: notice ${CLOSED}`);
  // The next view is another seat's turn: observe() clears the notice, and paintActionBar
  // (server/public/app.js) hides the bar and returns before it would touch fold, so the old
  // decision's fold stays enabled on a connected table. That is not the host's open decision.
  table.set({ bar: false, notice: '' });
  assert.equal(run(resumePollScript(deadline), table.document, clock.now), 'waiting');
  table.set({ bar: true });
  assert.equal(run(resumePollScript(deadline), table.document, clock.now), 'open');
  table.set({ fold: false });
  assert.equal(run(resumePollScript(deadline), table.document, clock.now), 'waiting');
  assert.deepEqual(table.clicks, []);
});

test('#383 path 3: a notice that leaves the decision open does not hold the poll', () => {
  const clock = fakeClock();
  // A fold the pause gate cancelled with proof: after resume the controller releases it and the
  // same decision reopens with fold enabled, no retry, and the cancellation notice still shown.
  const table = fakeTable({ bar: true, fold: true, connected: true, notice: CANCELLED });
  assert.equal(run(resumePollScript(clock.now() + 60000), table.document, clock.now), 'open');
  table.set({ connected: false });
  assert.equal(run(resumePollScript(clock.now() + 60000), table.document, clock.now), 'waiting: disconnected');
  assert.deepEqual(table.clicks, []);
});

test('#383 path 1: after resume the poll presses the retry of a refused fold, then waits for the open decision', POLL, async () => {
  const clock = fakeClock();
  const table = fakeTable({ ...REFUSED, status: '전송 결과를 확인하지 못했습니다.' });
  const seen = [];
  const result = await pollResumedTurn({
    now: clock.now, sleep: clock.sleep,
    evaluate: async (expression) => {
      // The retry went out: the relay accepts it, the table waits, then the resumed loop opens
      // the host's next decision.
      if (table.clicks.length) table.set(seen.length === 1 ? { retry: false, notice: '', status: '액션이 접수됐습니다.' } : { fold: true, status: '내 차례입니다.' });
      const answer = run(expression, table.document, clock.now);
      seen.push(answer);
      return answer;
    },
  });
  assert.deepEqual(seen, ['retry: 전송 결과를 확인하지 못했습니다.', 'waiting', 'open']);
  assert.deepEqual(table.clicks, ['action-retry']);
  assert.deepEqual(result.retries, ['retry: 전송 결과를 확인하지 못했습니다.']);
});

// Paths 1 and 3 through app.js's own painting and click handler: the controller's states reach the table
// through the onState handler and paintActionBar of server/public/app.js, and the retry button's click
// reaches the controller through app.js's listener on it, all sliced from its source (as
// test/hand-result.test.js does) and run with stubs for what they call that does not paint the action bar.
// So the retry the poll presses is the one app.js renders after resume, the notice the poll reads is the one
// app.js renders, and the press does what app.js's handler does with it. `relay` answers the controller's
// posts and reads; the case sets what it holds.
function paintedTable(relay) {
  const source = fs.readFileSync(new URL('../server/public/app.js', import.meta.url), 'utf8');
  const slice = (from, to) => {
    const start = source.indexOf(from), end = source.indexOf(to, start);
    assert.ok(start >= 0 && end > start, `server/public/app.js still has ${from.trim()}`);
    return source.slice(start, end + to.length);
  };
  const onState = slice('onState: (state) => {', '      paintActionBar(ui.view);\n    }').slice('onState: '.length);
  const paintActionBar = slice('function paintActionBar(view) {', '  syncStepper(legal);\n}');
  const onRetryClick = slice("$('action-retry').addEventListener('click',", '\n');
  const table = fakeTable({ bar: false, connected: true });
  const tableNode = (id) => table.document.querySelector('#table').contentDocument.querySelector(`#${id}`);
  const others = new Map();
  const other = () => { const node = { hidden: false, disabled: false, textContent: '', dataset: {}, classList: { toggle() {}, contains: () => false },
    querySelectorAll: () => [] }; node.closest = () => node; return node; };
  const $ = (id) => tableNode(id) ?? others.get(id) ?? others.set(id, other()).get(id);
  const context = vm.createContext({ $, ui: { sessionEnded: false, view: null }, pendingAction: false, actionEditable: false,
    sheetStatusText: '', stepperOff: false, formatActionNotice, turnPrompt: () => null, compactLayout: () => false,
    paintEndedControls() {}, setOptionsExpanded() {}, paintSheetStatus() {}, isSpectating: () => false, viewerId: () => 'host',
    aggregatePot: () => ({ kind: 'ready', total: 0 }), cardLabel: (value) => value, formatCard: (value) => value,
    amountText: (value) => String(value), paintDecisionAid() {}, syncAmountUnit() {}, adoptDecision() {}, setBtnLabel() {},
    bbRaiseTo: () => null, POSTFLOP_PRESETS: new Set(), syncRaisePanel() {}, syncStepper() {} });
  vm.runInContext(`${paintActionBar}\nthis.onState = ${onState};`, context);
  // The fake retry button dispatches a click to the listeners added to it, as a button does.
  const retry = tableNode('action-retry'), listeners = [], press = retry.click;
  retry.addEventListener = (type, listener) => { if (type === 'click') listeners.push(listener); };
  retry.click = function () { press.call(this); for (const listener of listeners) listener({ type: 'click' }); };
  const posts = [], values = new Map();
  const controller = createActionController({
    gameEpoch: 'game-a', timeoutMs: 1000, uuid: () => '00000000-0000-4000-8000-000000000001',
    storage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) },
    postAction: async (body) => { posts.push(body); return relay.post(body); },
    getSnapshot: async () => relay.snapshot(), getStatus: async () => relay.status(),
    // app.js renders the snapshot it applies, which sets the view the action bar is painted from.
    onState: (state) => context.onState(state), onSnapshot: (snapshot) => { context.ui.view = snapshot.view; },
  });
  // app.js adds the listener when it loads; it calls the controller app.js holds in actionController.
  context.actionController = controller;
  vm.runInContext(onRetryClick, context);
  assert.equal(listeners.length, 1, 'app.js adds one click listener to the retry button');
  return { table, context, controller, posts };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
const FOLD = { decisionId: 'd-1-preflop-1', potTotal: 150, callAmount: 50, minRaiseTo: 100, maxRaiseTo: 1000, canRaise: true };
const NEXT = { ...FOLD, decisionId: 'd-2-preflop-1' };
const snapshotOf = (legal, revision) => ({ gameEpoch: 'game-a', revision, view: { legal, gameOver: false } });

test('#383 path 1: app.js paints the refused fold\'s retry after resume, the poll presses it through app.js\'s handler, and the next decision opens', POLL, async () => {
  const clock = fakeClock();
  // The relay: down while the loop is, then the resumed one on the same decision with no receipt.
  const relay = { up: true, held: snapshotOf(FOLD, 1), receipt: null };
  const { table, context, controller, posts } = paintedTable({
    // app-server.js:684-689 refuses an action while the loop is down; the resumed relay accepts it.
    post: (body) => { if (!relay.up) return { ok: false, code: 'GAME_PAUSED' }; relay.receipt = body.requestId; return { ok: true }; },
    snapshot: () => { if (!relay.up) throw Object.assign(new Error('AUTHORITY_UNAVAILABLE'), { code: 'SESSION_UNAVAILABLE' }); return relay.held; },
    status: () => {
      const decisionId = relay.held.view.legal?.decisionId ?? null;
      return decisionId === FOLD.decisionId && relay.receipt ? { ok: true, decisionId, requestId: relay.receipt, phase: 'accepted' }
        : { ok: true, decisionId, requestId: null, phase: 'unreceived' };
    },
  });
  context.ui.view = relay.held.view;
  await controller.connect(relay.held);
  // The loop fails, and the stream with it; the fold's POST is refused and its read fails.
  relay.up = false;
  await controller.send('fold', undefined, 'folding to the 3-bet');
  controller.disconnect(); table.set({ connected: false });
  // Resume: the stream reopens on the same decision (app.js onopen: connect(), then setConn(true)).
  relay.up = true;
  await controller.connect(relay.held); table.set({ connected: true });
  assert.deepEqual({ phase: controller.state.phase, canRetry: controller.state.canRetry, notice: controller.state.notice },
    { phase: 'unreceived', canRetry: true, notice: { code: 'GAME_PAUSED' } }, 'the refused fold is kept and offered for a retry');
  const seen = [];
  const result = await pollResumedTurn({
    now: clock.now, sleep: clock.sleep,
    evaluate: async (expression) => {
      await settle();
      // Once the retry was accepted, the resumed loop takes it and the host's next decision opens on
      // the stream (app.js applyMessage renders it, then observe()).
      if (relay.receipt && seen.at(-1) === 'waiting' && relay.held.revision === 1) {
        relay.held = snapshotOf(NEXT, 2);
        context.ui.view = relay.held.view;
        controller.observe(relay.held.view, { revision: 2 });
        await settle();
      }
      const answer = run(expression, table.document, clock.now);
      seen.push(answer);
      return answer;
    },
  });
  assert.match(seen[0], /^retry: /);
  assert.deepEqual(seen.slice(1), ['waiting', 'open']);
  assert.deepEqual(table.clicks, ['action-retry']);
  assert.deepEqual(result.retries, [seen[0]]);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], posts[0], 'the retry is the refused fold\'s request');
  assert.equal(controller.state.decisionId, NEXT.decisionId);
});

// Path 3 on a table that reconnects on the old view: the relay accepted the fold but its answer was lost,
// and the stream failed. On resume, onopen's snapshot read sees the fold's decision; the resumed loop then
// applies the fold, and connect()'s own read meets the app server's 503 while the engine replaces
// state.json (tools/relay-access.js). The table is connected on the old view and offers the retry before
// the stream delivers the newer view. The poll presses it, the relay answers STALE_DECISION, and the
// controller goes idle on the old view: fold enabled, the bar up, and the notice app.js renders for it.
// The poll waits on that notice, and only the next decision opens.
test('#383 path 3: app.js paints the STALE_DECISION notice on a connected table, the poll waits on it, and only the next decision opens', POLL, async () => {
  const clock = fakeClock();
  const relay = { mode: 'up', held: snapshotOf(FOLD, 1), receipt: null };
  const { table, context, controller, posts } = paintedTable({
    // The relay accepts the fold, the loop fails on the damage, and the answer never reaches the table.
    post: (body) => {
      if (relay.receipt === null) { relay.receipt = body.requestId; relay.mode = 'down'; throw new TypeError('fetch failed'); }
      // server/action-receipts.js: a request for a decision the relay no longer holds.
      return relay.held.view.legal?.decisionId === body.decisionId ? { ok: true } : { ok: false, code: 'STALE_DECISION' };
    },
    snapshot: () => {
      if (relay.mode === 'down') throw Object.assign(new Error('AUTHORITY_UNAVAILABLE'), { code: 'SESSION_UNAVAILABLE' });
      if (relay.mode === '503') throw Object.assign(new Error('RELAY_UNAVAILABLE'), { code: 'RELAY_UNAVAILABLE', status: 503 });
      return relay.held;
    },
    status: () => ({ ok: true, decisionId: relay.held.view.legal?.decisionId ?? null, requestId: null, phase: 'unreceived' }),
  });
  context.ui.view = relay.held.view;
  await controller.connect(relay.held);
  await controller.send('fold', undefined, 'folding to the 3-bet');
  controller.disconnect(); table.set({ connected: false });
  // Resume: onopen reads the fold's decision; the loop applies the fold (the host has no decision until
  // the next one) while connect()'s read meets the 503; then the table is connected (setConn(true)).
  relay.mode = 'up';
  const opened = relay.held;
  relay.held = snapshotOf(null, 2); relay.mode = '503';
  await controller.connect(opened); relay.mode = 'up'; table.set({ connected: true });
  assert.deepEqual({ decisionId: controller.state.decisionId, canRetry: controller.state.canRetry },
    { decisionId: FOLD.decisionId, canRetry: true }, 'the old view offers the retry');
  const seen = [];
  const result = await pollResumedTurn({
    now: clock.now, sleep: clock.sleep,
    evaluate: async (expression) => {
      await settle();
      if (String(seen.at(-1)).startsWith('waiting: notice')) {
        // The bare predicate the poll used before #383 takes this table as open.
        assert.equal(run(HOST_TURN_OPEN, table.document, clock.now), true, 'the old view shows the bar with fold enabled');
        // The stream delivers the host's next decision: app.js applyMessage renders it, then observe().
        relay.held = snapshotOf(NEXT, 3);
        context.ui.view = relay.held.view;
        controller.observe(relay.held.view, { revision: 3 });
        await settle();
      }
      const answer = run(expression, table.document, clock.now);
      seen.push(answer);
      return answer;
    },
  });
  assert.match(seen[0], /^retry: /);
  assert.deepEqual(seen.slice(1), [`waiting: notice ${STALE}`, 'open']);
  assert.deepEqual(table.clicks, ['action-retry']);
  assert.deepEqual(result.retries, [seen[0]]);
  assert.equal(posts.length, 2);
  assert.deepEqual(posts[1], posts[0], 'the retry is the lost fold\'s request');
  assert.deepEqual({ decisionId: controller.state.decisionId, notice: controller.state.notice, disabled: controller.state.disabled },
    { decisionId: NEXT.decisionId, notice: null, disabled: false });
});

// The lost-response run (PROBE_LOST in the review notes): the table's reconnect is held while the
// resumed loop applies the fold, so the old view offers the retry on a disconnected table. The poll
// presses it; the retry meets STALE_DECISION, and that view waits until the table is back with the
// new decision.
test('#383 path 3: the poll presses the retry a disconnected table offers, then waits out its STALE_DECISION view', POLL, async () => {
  const clock = fakeClock();
  const table = fakeTable({ bar: true, fold: false, connected: false, retry: true, status: '접수 여부를 확인하지 못했습니다.' });
  const seen = [];
  const result = await pollResumedTurn({
    now: clock.now, sleep: clock.sleep,
    evaluate: async (expression) => {
      if (table.clicks.length && seen.length === 1) table.set({ fold: true, retry: false, notice: STALE, status: '차례가 바뀌었습니다.' });
      if (seen.length === 2) table.set({ connected: true, notice: '', status: '내 차례입니다.' });
      const answer = run(expression, table.document, clock.now);
      seen.push(answer);
      return answer;
    },
  });
  assert.deepEqual(seen, ['retry: 접수 여부를 확인하지 못했습니다.', 'waiting: disconnected', 'open']);
  assert.deepEqual(table.clicks, ['action-retry']);
  assert.deepEqual(result.retries, ['retry: 접수 여부를 확인하지 못했습니다.']);
});

test('#383 path 4: no evaluation starts once the deadline has passed, so a retry offered just after it is not sent', POLL, async () => {
  const clock = fakeClock();
  const table = fakeTable({ ...REFUSED, retry: false });
  const deadline = clock.now() + 1000;
  let evaluations = 0;
  const failure = await pollResumedTurn({
    budgetMs: 1000, intervalMs: 100, now: clock.now, describe: () => 'playing',
    // The table offers the retry from the deadline on.
    sleep: async (ms) => { await clock.sleep(ms); if (clock.now() >= deadline) table.set({ retry: true }); },
    // Each poll is a 50 ms evaluation and a 100 ms sleep: the evaluation that starts 900 ms in
    // ends before the deadline, and the sleep after it ends 50 ms past it.
    evaluate: async (expression) => { evaluations += 1; clock.advance(50); return run(expression, table.document, clock.now); },
  }).then(() => null, (error) => error);
  assert.ok(failure, 'the poll timed out');
  assert.match(failure.message, /^journey state timeout playing; after resume, retries \[\] last waiting$/);
  assert.deepEqual(table.clicks, [], 'no retry went out after the deadline');
  assert.equal(evaluations, 7, 'polls at 0, 150, … 900 ms; none at 1050 ms');
});

test('#383 path 4: an evaluation that runs past the deadline does not press the retry it finds', POLL, async () => {
  const clock = fakeClock();
  const table = fakeTable(REFUSED);
  const failure = await pollResumedTurn({
    budgetMs: 1000, now: clock.now, describe: () => 'playing', sleep: clock.sleep,
    // The evaluation starts in time, but the browser runs it only after the deadline.
    evaluate: async (expression) => { clock.advance(1500); return run(expression, table.document, clock.now); },
  }).then(() => null, (error) => error);
  assert.match(failure?.message ?? '', /^journey state timeout playing; after resume, retries \[\] last late$/);
  assert.deepEqual(table.clicks, []);
});

test('#383 path 4: a deadline the clock crosses while the browser evaluates the poll presses no retry', POLL, async () => {
  // The evaluation begins 1 ms before the deadline, and the clock passes it while the browser looks
  // up the retry: the poll reads the clock where it would press, not where the evaluation began.
  const clock = fakeClock();
  const table = fakeTable(REFUSED);
  const deadline = clock.now() + 1000;
  const lookups = [];
  const frame = table.document.querySelector('#table').contentDocument;
  const slowRetryLookup = { querySelector: (selector) => (selector !== '#table' ? null : { contentDocument: { querySelector: (inner) => {
    if (inner === '#action-retry') { lookups.push(clock.now()); clock.advance(2); }
    return frame.querySelector(inner);
  } } }) };
  clock.advance(999);
  assert.equal(run(resumePollScript(deadline), slowRetryLookup, clock.now), 'late');
  assert.deepEqual(lookups, [deadline - 1], 'the evaluation looked up the retry before the deadline');
  assert.deepEqual(table.clicks, []);
  // Without the crossing, the same evaluation presses the retry.
  const early = fakeClock();
  assert.equal(run(resumePollScript(early.now() + 1000), table.document, early.now), 'retry: 현재 차례를 확인하는 중…');
  assert.deepEqual(table.clicks, ['action-retry']);
});

test('#383 path 4: at the deadline itself the poll starts no evaluation and the browser presses no retry', POLL, async () => {
  // Outer guard: polls every 100 ms with instant evaluations reach the deadline exactly, and the
  // table offers the retry from then on.
  {
    const clock = fakeClock();
    const table = fakeTable({ ...REFUSED, retry: false });
    const deadline = clock.now() + 1000;
    let evaluations = 0;
    const failure = await pollResumedTurn({
      budgetMs: 1000, intervalMs: 100, now: clock.now, describe: () => 'playing',
      sleep: async (ms) => { await clock.sleep(ms); if (clock.now() >= deadline) table.set({ retry: true }); },
      evaluate: async (expression) => { evaluations += 1; return run(expression, table.document, clock.now); },
    }).then(() => null, (error) => error);
    assert.match(failure?.message ?? '', /^journey state timeout playing; after resume, retries \[\] last waiting$/);
    assert.equal(evaluations, 10, 'polls at 0, 100, … 900 ms; none at 1000 ms');
    assert.deepEqual(table.clicks, []);
  }
  // Inner guard: an evaluation that the browser runs exactly at the deadline returns 'late'.
  {
    const clock = fakeClock();
    const table = fakeTable(REFUSED);
    const failure = await pollResumedTurn({
      budgetMs: 1000, now: clock.now, describe: () => 'playing', sleep: clock.sleep,
      evaluate: async (expression) => { clock.advance(1000); return run(expression, table.document, clock.now); },
    }).then(() => null, (error) => error);
    assert.match(failure?.message ?? '', /^journey state timeout playing; after resume, retries \[\] last late$/);
    assert.deepEqual(table.clicks, []);
  }
});

test('#383: an evaluation that fails after resume is recorded, and a later poll that finds the decision open passes', POLL, async () => {
  const clock = fakeClock();
  const table = fakeTable({ bar: true, connected: true });
  let calls = 0;
  const result = await pollResumedTurn({
    now: clock.now, sleep: clock.sleep,
    evaluate: async (expression) => {
      calls += 1;
      if (calls === 1) throw new Error('eval (timeout=true, signal=null, spawn=null)');
      return run(expression, table.document, clock.now);
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.last, 'evaluation failed: eval (timeout=true, signal=null, spawn=null)');
});
