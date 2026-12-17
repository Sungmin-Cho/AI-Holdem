// #383: the lobby journey's engine-fault step (test/browser/lobby-session-journey.mjs) made
// deterministic without a browser. The journey runs the very helpers tested here
// (test/browser/lobby-engine-fault.mjs): the engine damage under the engine's mutex, and the
// poll of the table after resume.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import http, { STATUS_CODES } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import util from 'node:util';
import { createOwnedTempDir, registerOwnedProcess } from './helpers/owned-fixtures.mjs';
import { createRelayOracle } from './helpers/relay-oracle.mjs';
import { mulberry32 } from './helpers/fixtures.js';
import { CLOSED_DECISION_NOTICES, HOST_TURN_OPEN, damageEngineState, pollResumedTurn, resumePollScript } from './browser/lobby-engine-fault.mjs';
import { startServer } from '../server/server.js';
import { createSessionControl } from '../tools/session-control.js';
import { applyAction, blindsForLevel, createGame, legalFor, startHand } from '../engine/hand.js';
import { resolveInitOptions } from '../engine/init-options.js';
import { generatePersonas } from '../engine/personas.js';
import { snapshotDecision } from '../engine/decision.js';
import { seedFrom, xorshift32 } from '../shared/poker-eval.js';
import { distributionV3 } from '../training/policies/strategy-v3.js';
import { PERSONA_ARCHETYPES_V3, personaConfigV3 } from '../training/policies/personas-v3.js';
import { spectatorView, viewFor } from '../engine/views.js';
import { gameEpochOf, payloadSha256, proofBearingCoachNote, publicProofId } from '../publish-contract.js';
import { normalizeSetup } from '../shared/game-setup.js';
import { PACE_PRESETS } from '../shared/pace.js';
import { HOST_ID } from '../shared/seat-roles.js';
import { selectCoachTarget } from '../tools/coach-prompt.js';
import { engineInitFlags } from '../tools/game-loop.js';
import { buildProcessInput } from '../training/process-review.js';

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

// The retry's label (server/public/index.html).
const RETRY_LABEL = '같은 액션 다시 보내기';
// The fold button's label (server/public/index.html), and its label while armed on a free check, the first
// press asking for the second (server/public/app.js, the fold button's click handler).
const FOLD_LABEL = '폴드', ARMED_FOLD_LABEL = '체크 가능 — 다시 누르면 폴드';
// The connection mark's words beside it (app.js setConn): connected, or reconnecting, with the attempt
// the transport is on once it has failed one ('재접속 중… (N번째)'). shownAttempt: that number, null
// where the words show none; reconnectingAttempt: the same, 0 for none.
const CONNECTED_WORDS = '연결됨', RECONNECTING_WORDS = /^재접속 중…(?: \((\d+)번째\))?$/;
const shownAttempt = (app) => { const shown = RECONNECTING_WORDS.exec(app.connText())?.[1]; return shown === undefined ? null : Number(shown); };
const reconnectingAttempt = (app) => shownAttempt(app) ?? 0;
// A table frame for the poll's browser expression. The expression reads only these elements.
function fakeTable(initial = {}) {
  const clicks = [];
  // The dock as server/public/index.html nests it: the feedback row (`.action-feedback`) holds the status
  // and the retry; the action area (`.action-area`) holds that row, the notice and the bar; the root
  // stands for every ancestor above the area (the stage, the body). `closest` walks up as the DOM's does
  // and gives the root for a selector nothing here matches. Each node keeps what can hide it from the
  // player or take it from the player's hand: `hidden` (table.css makes it win), `inert`, and its style;
  // the row also its class: app.js marks it `is-routine` for a plain "your turn" line, and
  // table-mobile.css clips a routine row on a phone, the retry with it.
  const styles = () => {
    const props = new Map();
    return { props, setProperty(name, value) { props.set(name, String(value)); }, removeProperty(name) { props.delete(name); }, getPropertyValue: (name) => props.get(name) ?? '',
      get cssText() { return [...props].map(([name, value]) => `${name}: ${value};`).join(' '); },
      set cssText(text) { props.clear(); for (const rule of String(text).split(';')) { const at = rule.indexOf(':'); if (at > 0) props.set(rule.slice(0, at).trim(), rule.slice(at + 1).trim()); } } };
  };
  // The attributes app.js could set on these nodes, as the DOM reflects them on the node's properties.
  const ATTRIBUTES = { hidden: 'hidden', inert: 'inert', disabled: 'disabled' };
  const box = (fields) => {
    const node = { id: '', hidden: false, inert: false, disabled: false, textContent: '', classes: [], style: styles(), parentElement: null, ...fields };
    node.classList = {
      toggle(name, on = !node.classes.includes(name)) { node.classes = node.classes.filter((c) => c !== name).concat(on ? [name] : []); return on; },
      add(name) { this.toggle(name, true); }, remove(name) { this.toggle(name, false); }, contains: (name) => node.classes.includes(name),
    };
    node.setAttribute = (name, value = '') => {
      if (Object.hasOwn(ATTRIBUTES, name)) node[ATTRIBUTES[name]] = true;
      else if (name === 'class') node.classes = String(value).split(/\s+/).filter(Boolean);
      else if (name === 'style') node.style.cssText = value;
    };
    node.removeAttribute = (name) => {
      if (Object.hasOwn(ATTRIBUTES, name)) node[ATTRIBUTES[name]] = false;
      else if (name === 'class') node.classes = [];
      else if (name === 'style') node.style.cssText = '';
    };
    node.toggleAttribute = (name, force) => { const on = force ?? !node.hasAttribute(name); if (on) node.setAttribute(name); else node.removeAttribute(name); return on; };
    node.hasAttribute = (name) => (Object.hasOwn(ATTRIBUTES, name) ? Boolean(node[ATTRIBUTES[name]]) : name === 'class' ? node.classes.length > 0 : false);
    node.getAttribute = (name) => (node.hasAttribute(name) ? (name === 'class' ? node.classes.join(' ') : '') : null);
    node.closest = (selector) => {
      for (let at = node; at; at = at.parentElement) {
        if (selector.startsWith('.') ? at.classes.includes(selector.slice(1)) : selector === `#${at.id}`) return at;
      }
      return root;
    };
    return node;
  };
  const root = box({ classes: ['stage'] });
  const area = box({ classes: ['action-area'], parentElement: root });
  const feedback = box({ classes: ['action-feedback'], parentElement: area });
  // A click as HTMLElement.click() makes it: none at all on a disabled button.
  const el = (id, parentElement, fields) => { const node = box({ id, parentElement, ...fields }); node.click = () => { if (!node.disabled) clicks.push(id); }; return node; };
  const value = (node, name) => node.style[name.replace(/-(\w)/g, (_, c) => c.toUpperCase())] || node.style.props.get(name) || '';
  // table.css's classes that take a node off the screen (`.sr-only`, `.sprite`) hide it too.
  const hides = (node) => node.hidden || node.inert || value(node, 'display') === 'none' || value(node, 'visibility') === 'hidden'
    || value(node, 'opacity') === '0' || value(node, 'pointer-events') === 'none' || node.classes.some((name) => ['sr-only', 'sprite'].includes(name));
  // Whether the player sees the node and can reach it: neither it nor any node it sits in is hidden.
  const shown = (node) => { for (let at = node; at; at = at.parentElement) if (hides(at)) return false; return true; };
  const bar = el('action-bar', area, { hidden: true });
  // The bar's action buttons as server/public/index.html nests and ships them: fold, check and call in its
  // `.act-group`, then raise, and all-in (for a short all-in), hidden.
  const group = box({ classes: ['act-group'], parentElement: bar });
  const nodes = {
    '#action-bar': bar, '#btn-fold': el('btn-fold', group, { textContent: FOLD_LABEL }), '#conn': el('conn', root, { classes: ['off'] }),
    '#btn-check': el('btn-check', group, { textContent: '체크' }), '#btn-call': el('btn-call', group, { textContent: '콜' }),
    '#btn-raise': el('btn-raise', bar, { textContent: '레이즈' }), '#btn-allin-only': el('btn-allin-only', bar, { hidden: true, textContent: '올인' }),
    // The intent note's field, empty as server/public/index.html ships it and as the journey leaves it.
    '#intent-note': el('intent-note', bar, { value: '' }),
    '#action-notice': el('action-notice', area, { hidden: true }),
    '#action-retry': el('action-retry', feedback, { hidden: true, disabled: true, textContent: RETRY_LABEL }),
    '#action-status': el('action-status', feedback, { textContent: '현재 차례를 확인하는 중…' }),
  };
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
  return { document, clicks, set, routine: () => feedback.classes.includes('is-routine'), shown: (id) => shown(nodes[`#${id}`]) };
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
// The notices are the words the player reads (server/public/action-controller.js NOTICE_MESSAGES),
// written out here rather than taken from formatActionNotice, so that a notice given another code's
// words fails these tests, the journey's closed-decision notices included.
const PAUSED = '일시정지로 이 액션을 보내지 못했을 수 있어요. 재개되면 같은 액션을 다시 보내거나 상태를 확인하세요.';
const REFUSED = { bar: true, fold: false, connected: true, retry: true, notice: PAUSED };
const STALE = '차례가 바뀌었습니다. 현재 화면을 확인하세요.', CLOSED = '이 차례는 이미 끝났습니다. 다음 차례를 기다려 주세요.';
const CANCELLED = '일시정지로 이 액션은 취소됐어요. 재개되면 다시 고를 수 있어요.';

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

// Paths 1 and 3 through app.js's own code. `appTable` slices from server/public/app.js, and runs
// together in one VM context (as test/hand-result.test.js and test/spectator-client.test.js run their
// slices), everything on the way from the network and the event stream to the nodes the poll reads
// (#action-bar, #btn-fold, #conn, #action-notice, #action-retry, #action-status):
//   - the stream's handlers as app.js sets them (onopen, onmessage, onerror, onretry, hint-clear) and
//     its 2.5 s poll; applyMessage, render, renderSnapshot, paint and paintFrame, setConn;
//   - initializeController, so the real action controller gets app.js's postAction, getSnapshot,
//     getStatus, onSnapshot and onState (with paintActionBar), and app.js's appFetch;
//   - the retry button's click listener.
// The event stream is app-transport.js's own eventStream (its source run once in a VM context of its
// own, as test/app-transport.test.js runs it), with the case's timers: it requests the stream, calls onopen
// and reads the body only once onopen has resolved, calls onerror and onretry when an attempt ends
// (onopen's rejection included), and tries again when its back-off timer fires.
// In app.js, what the poll reads of those nodes (hidden, disabled, the 'on' class, the notice's and the
// status's text) is written only by setConn, paintActionBar, onState, onopen's failure and the
// ended-session painters (paintEndedControls and the terminal record, never reached here); the fold
// button's arming changes its label and class only. The rest is stubbed: the other painters
// paintFrame calls (seats, pots, log, coach, hint, motion), the shell embed, and paintActionBar's
// summary and amount helpers, none of which writes what the poll reads. What a case controls:
//   - the network: `network(endpoint, options, serve)` answers every request as the app server does,
//     with the recorded relay's answer or the app server's own refusal; for the event stream it returns
//     `serve(...)` while the relay is up, and otherwise the app server's refusal;
//   - when the relay's outputs reach the table: `commit` keeps the frame of a publication the recorded relay
//     committed, a newly attached stream gets what the relay writes on that attach at once, `broadcast(n)`
//     sends the next n frames to the attached stream, `hintClear` the 'hint-clear' the relay wrote, `drop`
//     breaks the stream as a dying relay's connection does, and `end` ends it cleanly;
//   - when the transport reconnects: `reconnect()` fires its pending back-off timer. Its timers
//     otherwise run on the case's clock: its 35 s watchdog always, its back-off only once `automatic()`
//     has been called (the case's script is over);
//   - the clock of the 2.5 s poll, and the fold's press (the controller's send, as app.js's
//     sendAction calls it; the fold button is the journey's ordinary path, pressed in every run).
// #397: the relay is the real one, recorded (test/helpers/relay-oracle.mjs; relayRecording below): every
// relay output a case hands the table (a frame, a 'hint-clear', a heartbeat, what a stream's attach writes,
// a snapshot, an action status, an action's answer) is what server/server.js wrote for the inputs the case
// gave it so far, in a solo lobby game's store with hints off and control protocol 1, as in the lobby
// journey (#403's spectator cases: that of a tournament with a participant, SPECTATOR_VIEWS). The case gives
// the relay:
//   - the loop's publications, as tools/publish.js buildBody makes them: the engine's own projection of the
//     host's seat (engine/views.js viewFor; FOLD_VIEW, APPLIED_VIEW, NEXT_VIEW below) in a game with the
//     journey's setup (its 20 hands and strong deal among them), with `legal.stateVersion` the saved
//     version, one up per engine command that changes the state (engine/state.js:63-64,
//     engine/cli.js:171-182), the button, the cards and the AI seats' names one of production's random
//     draws; each new view with the public events of the engine step that produced it, a view published
//     again view-only (tools/publish.js:263-268); APPLIED_VIEW with the fold's acknowledgement, consumed,
//     when the loop applies the fold (tools/game-loop.js:8675; path 3 in the pause barrier, path 1 once its
//     wait has taken the retry), and NEXT_VIEW after it; coach notes of a finished hand with no view
//     (sideNote below);
//   - the loop's waits on the host's decision: parked at the relay (the action then delivered to it at
//     once) or taken from the relay's receipt between two of its polls;
//   - the gate (the loop's control writes): closed from resume until the loop resumes play, its control
//     write 'playing' (tools/game-loop.js:8441), open from then. That comes after the pause barrier has
//     applied a fold the loop had taken (path 3; tools/game-loop.js:8537-8548), before the manager reports
//     playing (tools/session-manager.js:779-781), and before the loop publishes any new view (it unparks at
//     tools/game-loop.js:8458). The journey starts its poll once playing is reported
//     (test/browser/lobby-session-journey.mjs:302), so the poll's presses meet an open gate. The control
//     file is unreadable across its replacement once (readActionGatePaused then answers null,
//     tools/session-control.js:19-20, 40-46), in path 3's named order 'reconnect before the fold applied,
//     the gate opening across its read';
//   - the resumed session's relay, started on the same store;
//   - the table's actions and reads that reach it (an action without `seat`, as the app server forwards it).
// What stays a model is when these happen and when each output reaches the table (the loop's and the app
// server's timing), and the app server's own refusals (APP_REFUSALS below), whose body is `{ code }` alone:
// 409 GAME_PAUSED while the loop is down (tools/app-server.js:721-726), 503 SESSION_UNAVAILABLE while no
// session runs (:749 there), 503 RELAY_UNAVAILABLE while the relay it would pin is replaced (:760, :793 and
// :825 there), the last two also to snapshot reads and stream requests, and 409 APP_UNAVAILABLE when its
// upstream connection is lost before the relay's headers.
// Not recorded: a non-null `hint` and what a hint proof's mismatch writes (hints are off), `review`,
// `training`, `trainingAnnotations` and `handReplays`, the frames and snapshots of participants, and the relay's
// 503s of a recovery (server/server.js:1264, :1797). Nor, in the #383 cases and runs, the loop's views between
// APPLIED_VIEW and NEXT_VIEW (the rest of the hand, its result, and the next hand up to the host): they say nothing
// of the table while the AI seats play (`abridged`, relayRecording's publish). The cases of #397 and #403 that go on
// to the next decision publish each of those.
// Nor is the browser's behaviour in general (CSS, hiding through the DOM, fetch), beyond what the fake
// table and the page's fetch model: the dock's nesting and what hides its nodes (fakeTable), and a request
// built as fetch builds it (a Request on the page's origin). A change that hides the retry or the notice,
// or spoils a request, only through CSS selectors and layout, other DOM, or fetch's other rules is left to
// the browser journey (test/browser/lobby-session-journey.mjs).
// The named cases (`pathOne`, `pathThree`) run each path in orders their headers list, with every
// answer of the poll checked; `#383 app orders` runs every order of the events after resume at that
// grain (its header states the alphabet and bounds), checked as the journey needs.
// #397: what the case's network answers a request with, as the table's fetch receives it: an envelope
// issued (ISSUED) by what the answer comes from, turned into the page's response by the fetch below (a body read
// once, in the table's realm; over HTTP/1.1 `statusText` is the reason phrase, Node's default for the
// status, as the app server and the relay set none of their own).
//   - the relay's answer: what the recorded relay answered that very request (relayRecording, below:
//     `answer`, `read`), bound to it, of its endpoint's kind (RELAY_KIND), read where the relay stood
//     once it had arrived, and as the relay gave it (frozen);
//   - the app server's own refusal (appRefusal): a code of APP_REFUSALS, whose body is `{ code }` alone as
//     each producer writes it, for a request the relay never saw;
//   - the event stream the recorded relay attaches (appTable's serve), for the request it answers.
// Anything else a case's network returns (an object made by hand, a copy of an envelope), an envelope
// issued for another request, or an app server refusal of a request the relay answered, is a provenance
// violation: the table's fetch fails, and the case's next settle reports it.
// #397 b2: each envelope as it was issued, frozen: its source, and the request it answers.
const ISSUED = new WeakMap();
const issue = (source, exchange, fields) => { const envelope = Object.freeze({ ...fields }); ISSUED.set(envelope, { source, exchange }); return envelope; };
// #397 b2: a violation that comes once its table has gone (close, below): the file's last case reports them.
const STRAY = [];
// #397 b3: the answers on their way to the tables of this file, each until its source has been checked.
const ON_THEIR_WAY = new Set();
// Which of the recorded relay's answers each endpoint gets.
const JSON_CONTENT_TYPE = 'application/json; charset=utf-8';
const RELAY_KIND = { snapshot: 'snapshot', 'action-status': 'status', action: 'action' };
// The app server's refusals (tools/app-server.js), each code with its status: proxyGame's method check
// (405), its token and epoch checks (401, 409 STALE_GAME), its query check (400 BAD_QUERY), bodyOf's
// size and JSON checks (413, 400 BAD_JSON) and the `token` field's refusal (400 BAD_COMMAND), the action
// refused while the loop is down (409 GAME_PAUSED, :721-726), no session (503 SESSION_UNAVAILABLE,
// :749), the relay it would pin replaced (503 RELAY_UNAVAILABLE, :760, :793 and :825), and the
// upstream connection lost before the relay's headers (409 APP_UNAVAILABLE, openUpstream :71 and
// hostError :1018-1030).
const APP_REFUSALS = { METHOD_NOT_ALLOWED: 405, UNAUTHORIZED: 401, STALE_GAME: 409, BAD_QUERY: 400, PAYLOAD_TOO_LARGE: 413, BAD_JSON: 400,
  BAD_COMMAND: 400, GAME_PAUSED: 409, SESSION_UNAVAILABLE: 503, RELAY_UNAVAILABLE: 503, APP_UNAVAILABLE: 409 };
const appRefusal = (code, exchange = null) => {
  assert.ok(Object.hasOwn(APP_REFUSALS, code), `an app server refusal: ${code}`);
  return issue('app', exchange, { status: APP_REFUSALS[code], contentType: 'application/json', text: JSON.stringify({ code }) });
};
const settled = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
let appScripts = null;
function appSources() {
  if (appScripts) return appScripts;
  const source = fs.readFileSync(new URL('../server/public/app.js', import.meta.url), 'utf8');
  const part = (from, to, { through = true } = {}) => {
    const start = source.indexOf(from), end = source.indexOf(to, start + from.length);
    assert.ok(start >= 0 && end > start, `server/public/app.js still has ${from.trim()}`);
    return source.slice(start, through ? end + to.length : end);
  };
  // The one dynamic import (initializeController's uuid) goes through the context: a VM script has no
  // module loader.
  const uuidImport = "const { uuid } = await import('./uuid.js');";
  const stream = part('const token = appGameId ? authToken()', "window.addEventListener('pagehide', () => { clearInterval(poll); es.close(); });\n}");
  assert.equal(stream.split(uuidImport).length, 2, 'initializeController imports uuid.js once');
  const code = [
    part('const ui = {', '\n'),
    part('let revisionAtHintClear=-1;', '\nfunction paintHint()', { through: false }),
    part('function paintHint() {', '\n}'),
    part('function remoteSessionLost() {', 'return response;\n}'),
    part('function setConn(on, text = null) {', '\n}'),
    part('function paintActionBar(view) {', '  syncStepper(legal);\n}'),
    // The painter's adoption of a new decision as it runs: it disarms fold and clears the intent note (its
    // amount editor and display helpers are stubs).
    part('function adoptDecision(legal, view = ui.view) {', '\n  }\n}'),
    // The view the table last painted its action bar from, as the case reads it (the painter runs as is).
    'const paintBar = paintActionBar; paintActionBar = (view) => { globalThis.paintedView = view; return paintBar(view); };',
    // The revision of the last publication the table applied, as the case reads it.
    'globalThis.appliedRevision = () => revision;',
    // The view the table holds (ui.view), as the case reads it.
    'globalThis.heldView = () => ui.view;',
    // The table's log (ui.log), as the case reads it.
    'globalThis.tableLog = () => ui.log;',
    // The result hold and the level clock the table holds, as the case reads them.
    'globalThis.tableTimes = () => ({ resultHold: ui.resultHold ?? null, levelClock: ui.levelClock ?? null });',
    part('function paint({ keepMotion = false } = {}) {', '\nfunction upsertHandReplays(', { through: false }),
    part('function renderSnapshot(snap) {', '\nasync function sendAction(', { through: false }),
    part("$('action-retry').addEventListener('click',", '\n'),
    // The fold button's own path: its click handler (armed first when a check is free), sendAction, which
    // reads the intent note from its field, then the controller.
    part('async function sendAction(action, amount) {', '\n}'),
    part('let foldArmedFor = null;', '\n}'),
    part("$('btn-fold').addEventListener('click', () => {", '\n});'),
    part("$('btn-call').addEventListener('click',", '\n'),
    stream.replace(uuidImport, "const { uuid } = await importModule('./uuid.js');"),
  ].join('\n');
  const transport = fs.readFileSync(new URL('../server/public/app-transport.js', import.meta.url), 'utf8').replace(/^export /gm, '');
  appScripts = {
    app: new vm.Script(`this.loading = (async () => {\n'use strict';\n${code}\n})();`),
    // app-transport.js, run in each table's own context, as the page loads it into the table's realm, and
// strict, as a module runs:
    // the events it hands app.js are that realm's objects. Its module scope becomes a function's, so its
    // declarations stay apart from app.js's.
    transport: new vm.Script(`(() => {\n'use strict';\n${transport}\nreturn { eventStream, appFetch, appGameId, appEpoch, participantMode, authToken };\n})()`),
  };
  return appScripts;
}
// The game's epoch, the SHA-256 hex of its session token, as the relay derives it (publish-contract.js
// gameEpochOf :155; server/server.js:1216) and the manager does (tools/session-manager.js:351-355): the
// lobby's table link carries it as `epoch` (server/public/lobby.js:260, read at app-transport.js:4) and
// the relay's hint-clear payload as `gameEpoch` (server/server.js:1237).
const GAME_EPOCH = gameEpochOf('session-token-383');
// The table's own copies of the server/public modules app.js imports that run for real here, as the
// page loads them into the table's realm: each module's source as the body of a strict function (a
// module is strict), its imports that function's parameters (from the modules loaded before it), its
// exports returned.
const TABLE_MODULES = ['replay-format.js', 'action-controller.js', 'hint-format.js', 'seat-format.js', 'table-controls.js', 'uuid.js'];
let tableModuleScripts = null;
function tableModules(context) {
  tableModuleScripts ??= TABLE_MODULES.map((file) => {
    const source = fs.readFileSync(new URL(`../server/public/${file}`, import.meta.url), 'utf8');
    const imports = [...source.matchAll(/^import \{([^}]+)\} from '\.\/([\w-]+\.js)';$/gm)]
      .map((match) => ({ names: match[1].split(',').map((name) => name.trim()), from: match[2] }));
    assert.equal((source.match(/^import /gm) ?? []).length, imports.length, `${file} imports only names from modules here`);
    const exports = [...source.matchAll(/^export (?:async )?(?:function|const) ([\w$]+)/gm)].map((match) => match[1]);
    assert.equal((source.match(/^export /gm) ?? []).length, exports.length, `${file} exports only functions and constants`);
    const params = imports.flatMap(({ names }) => names);
    const body = source.replace(/^import .*$/gm, '').replace(/^export /gm, '');
    return { file, imports, script: new vm.Script(`((${params.join(', ')}) => {\n'use strict';\n${body}\nreturn { ${exports.join(', ')} };\n})`, { filename: file }) };
  });
  const loaded = {};
  for (const { file, imports, script } of tableModuleScripts) {
    const args = imports.flatMap(({ names, from }) => names.map((name) => {
      assert.ok(loaded[from] && Object.hasOwn(loaded[from], name), `${file} imports ${name} from ${from}, loaded before it`);
      return loaded[from][name];
    }));
    loaded[file] = script.runInContext(context)(...args);
  }
  return Object.assign({}, ...Object.values(loaded));
}
// The controller's notice, an object of the table's realm, copied into the test's, where strict deep
// equality compares prototypes too.
// The host's table's game route (app-transport.js gamePrefix), and the app server's checks of a request on
// it before the relay sees it (tools/app-server.js): the method (an action is a POST, every read a GET,
// proxyGame), the host's token, the game's epoch, the query (only `after` and `ref`), and an action's
// body (bodyOf: at most 16 KiB of JSON; the app server refuses a `token` in it, and the relay a body that
// is not an object, server/server.js readJsonBody). Null when the request passes.
const GAME_ROUTE = '/api/game/g-383/', PAGE_ORIGIN = 'http://127.0.0.1:8899/';
function appServerGate(endpoint, search, init, exchange) {
  const headers = new Headers(init.headers);
  if ((init.method ?? 'GET').toUpperCase() !== (endpoint === 'action' ? 'POST' : 'GET')) return appRefusal('METHOD_NOT_ALLOWED', exchange);
  if (headers.get('authorization') !== 'Bearer token-383') return appRefusal('UNAUTHORIZED', exchange);
  if (headers.get('x-game-epoch') !== GAME_EPOCH) return appRefusal('STALE_GAME', exchange);
  if ([...new URLSearchParams(search).keys()].some((key) => !['after', 'ref'].includes(key))) return appRefusal('BAD_QUERY', exchange);
  if (endpoint !== 'action') return init.body == null ? null : appRefusal('BAD_QUERY', exchange);
  if (typeof init.body !== 'string' || Buffer.byteLength(init.body) > 16384) return appRefusal('PAYLOAD_TOO_LARGE', exchange);
  let body;
  try { body = JSON.parse(init.body); } catch { return appRefusal('BAD_JSON', exchange); }
  // proxyGame's `'token' in parsed` throws on JSON that is not an object or an array (hostError answers
  // the thrown error's missing code as APP_UNAVAILABLE); an array passes, and the relay refuses it.
  if (body === null || typeof body !== 'object') return appRefusal('APP_UNAVAILABLE', exchange);
  if ('token' in body) return appRefusal('BAD_COMMAND', exchange);
  return null;
}
const noticeOf = (app) => { const { notice } = app.controller.state; return notice === null ? null : { ...notice }; };
function appTable(network, clock, relay) {
  const { now } = clock;
  assert.ok(relay && typeof relay.attach === 'function', 'the case\'s relay is the recorded relay');
  const scripts = appSources();
  const table = fakeTable({ bar: false, connected: false });
  const tableNode = (id) => table.document.querySelector('#table').contentDocument.querySelector(`#${id}`);
  // The fake retry, fold and call buttons dispatch a click to the listeners added to them, as a button does.
  const listeners = {};
  for (const id of ['action-retry', 'btn-fold', 'btn-call']) {
    const button = tableNode(id), added = listeners[id] = [], press = button.click;
    button.addEventListener = (type, listener) => { if (type === 'click') added.push(listener); };
    button.click = function () { if (this.disabled) return; press.call(this); for (const listener of added) listener({ type: 'click' }); };
  }
  const others = new Map();
  const other = () => { const node = { hidden: false, disabled: false, textContent: '', value: '', dataset: {}, scrollTop: 0,
    classList: { toggle() {}, add() {}, remove() {}, contains: () => false }, querySelectorAll: () => [], removeAttribute() {}, replaceChildren() {}, append() {} };
  node.closest = () => node; return node; };
  const $ = (id) => tableNode(id) ?? others.get(id) ?? others.set(id, other()).get(id);
  const noop = () => {};
  // The host's app token, where the lobby leaves it for the table (app-transport.js authToken).
  const values = new Map([['holdem-app-token', 'token-383']]), posts = [], intervals = [];
  let ticks = 0, es = null, connWords = false, attemptShown = 0;
  // The relay's event stream: the frames of the publications the recorded relay committed, in order
  // (`commit`), each as the relay wrote it.
  const encoder = new TextEncoder(), history = [];
  // Every answer the table's fetch got, as its network gave it: its endpoint, status and body text.
  const answers = [];
  // #397: where the case's answers break provenance (ISSUED above, and stream records the relay did not
  // write), noted when it happens and reported at the case's next settle: the table's own code may catch
  // the failure it causes.
  const provenance = [];
  let reported = 0, closed = false;
  const violation = (text) => { (closed ? STRAY : provenance).push(text); };
  const reportProvenance = () => {
    reported = provenance.length;
    assert.deepEqual(provenance, [], 'every answer and stream record the table got came from the recorded relay or the app server\'s own refusals');
  };
  // #397 b1: a relay record app.js fails to apply (es.onmessage, app.js:2501: it says so on the console, and
  // shuts the connection) is noted the same way: no case here means one, and what it would show is the
  // harness's missing part, not the table.
  const pageConsole = { ...console, error: (...args) => { violation(`the page reported an error: ${args.join(' ').slice(0, 300)}`); } };
  let attached = null, attaches = 0, hintClears = 0;
  // The attached stream the table last showed itself connected on (settled()).
  let connectedOn = null;
  // The decision the relay last accepted an action for (answered the POST 200), and the decisions of the
  // action POSTs on their way (sent, not yet answered), as the case's network sees them: independent of
  // what the controller makes of them.
  let acceptedFor = null;
  const onTheWay = [];
  // The last answer the table's network gave an action it sent, other than an acceptance: its decision and
  // either the refusal's code or the error that lost the answer, and whether it came while a
  // reconciliation's read of the table's was on its way (`joined`). A later action replaces it.
  let refusal = null;
  // Each decision whose last answered action the network refused, or lost the answer to (none once an
  // action of it is accepted).
  const refusedDecisions = new Set();
  let probes = 0;
  // A case's still-held answer to an earlier action, let through the first time the table, showing itself
  // connected, has its controller in a given phase while it holds another decision (lateAt, below):
  // checked at every read the table starts, before it goes out, and at every settle.
  let late = null, lateReleased = null;
  const lateDue = () => {
    if (!late || !late.held() || !tableNode('conn').classList.contains('on')) return false;
    const { phase, decisionId } = context.actionController?.state ?? {};
    if (phase !== late.phase || decisionId === late.decisionId) return false;
    const { release } = late; late = null; lateReleased = { phase, decisionId }; release();
    return true;
  };
  // Set when the relay accepts an action the table sent, or answers a read of the action's status with the
  // game paused: app.js's interval then fires once at the next settle on a connected table, in the window
  // before anything else moves (see settled below).
  let intervalWindow = false;
  // Off while a case places each of the fold's events itself (lostFold's schedules): the case's clock does
  // not move then, so app.js's interval does not fire.
  let probing = true;
  // The first read the probe below holds on its way (the snapshot or the status), so the interval's
  // reconciliation is still pending when the table is read.
  let readHold = null;
  // While the stream opens slowly (the boot's opening and each reconnect, below), each read of the
  // table's waits here until it is let go. The boot's opening starts held. `openingDue` is set when the
  // transport's back-off fires on the case's clock (tick, below): the next settle lets that opening through.
  // `openingNext`: the first of the opening's held reads not yet let through.
  let opening = [], openingNext = 0, openingDue = false, reopenings = 0, editsNote = false;
  // The table's reads (its snapshot and status requests) on their way; and of them, those other than an
  // opening's own reads (on a stream just attached, its first read, the snapshot, and the status read that
  // follows it, which app.js's onopen sends before it hands the controller anything): the
  // reconciliations' reads.
  let reading = 0, reconciling = 0;
  const readsStartedOn = new WeakMap(), openedWithSnapshot = new WeakSet();
  // The attached stream on which a snapshot read the table started after that attach was last answered.
  let answeredOn = null;
  // Each time app.js puts the connection mark on: whether a stream was attached, how many of the table's
  // reads were on their way, and whether a snapshot read started on that stream had been answered, at
  // that instant. And what the table held then (`marked`): the transport reads the stream only after.
  const markings = [];
  let marked = null;
  {
    const conn = tableNode('conn'), toggle = conn.classList.toggle;
    conn.classList.toggle = function (name, on) {
      const was = conn.classes.includes('on'), now = toggle.call(this, name, on);
      if (name === 'on' && now && !was) {
        markings.push({ attached: attached !== null, reading, answered: attached !== null && answeredOn === attached });
        marked = { role: context.heldView()?.viewerRole, notice: { hidden: tableNode('action-notice').hidden, text: tableNode('action-notice').textContent } };
      }
      return now;
    };
  }
  // A record of the relay's on the attached stream (the blank line that ends it added): one the recorded
  // relay wrote.
  // #397 b1: and in the order the relay wrote it on that connection (what its attach wrote, then each record
  // it wrote to its host streams since, relayRecording's `writes`): one connection delivers its records in
  // order, late or not at all, never one before another the relay wrote before it. The relay's heartbeat
  // is its own timer's, on each connection (server/server.js:1718-1722), and has no place in that order.
  const written = () => [...attached.opened, ...relay.writesSince(attached.writtenFrom)];
  const send = (record) => {
    if (!relay.wrote(record)) violation(`a stream record the relay did not write: ${record.slice(0, 120)}`);
    else if (!relay.isHeartbeat(record)) {
      const order = written();
      const at = order.indexOf(record, attached.delivered);
      if (at === -1) violation(`a stream record the relay did not write on this connection: ${record.slice(0, 120)}`);
      else {
        if (at !== attached.delivered) violation(`a stream record delivered before ${at - attached.delivered} the relay wrote before it on this connection: ${record.slice(0, 120)}`);
        attached.delivered = at + 1;
      }
    }
    try { attached.controller.enqueue(encoder.encode(`${record}\n\n`)); } catch { /* the transport has let it go */ }
  };
  // #397 b2: `count` counts the frames of a new view: a view-only republication is delivered on the way to
  // the next of them.
  const broadcast = (count = Infinity) => {
    for (const entry of history) {
      if (!attached || count <= 0) break;
      if (entry.revision <= attached.lastRevision) continue;
      send(entry.record);
      attached.lastRevision = entry.revision; if (!entry.viewOnly) count -= 1;
    }
  };
  // The table realm's own TypeError and the page's DOMException: what the page's fetch and streams fail
  // with (a network failure, a dropped stream; an abort).
  let TableTypeError = null;
  const aborted = () => new DOMException('This operation was aborted', 'AbortError');
  // The stream the recorded relay serves the table's request for it: its cursor is the request's own.
  const serve = (exchange, signal) => {
    if (signal?.aborted) throw aborted();
    const after = Number(new URLSearchParams(exchange.endpoint.split('?')[1] ?? '').get('after')) || 0;
    exchange.forwarded = true;
    // What the recorded relay writes on attach with that cursor (attachSse): 'retry: 3000', then each
    // frame its history holds after the cursor (relayRecording's `attach` checks them against the frames
    // its byte budget keeps, computed apart).
    const opened = relay.attach(after);
    assert.deepEqual({ status: opened.status, contentType: opened.contentType, retry: opened.records[0] }, { status: 200, contentType: 'text/event-stream', retry: 'retry: 3000' });
    let controller;
    attaches += 1;
    const body = new ReadableStream({ start(c) { controller = c; } });
    // Each attached stream has its own heartbeat, every 15 s from its attach (server/server.js:1718-1722),
    // which ends with the stream.
    const mine = { controller, lastRevision: Math.min(Math.max(after, 0), relay.revision), nextBeat: now() + 15000,
      opened: opened.records, writtenFrom: relay.writeCount, delivered: 0 };
    attached = mine;
    // The page's abort of the request errors the body it is reading (an AbortError), as a browser's does.
    signal?.addEventListener('abort', () => { if (attached === mine) attached = null; try { controller.error(aborted()); } catch { /* already ended */ } }, { once: true });
    for (const record of opened.records) {
      send(record);
      const id = /^id: (\d+)\n/.exec(record)?.[1];
      if (id !== undefined) mine.lastRevision = Number(id);
    }
    return issue('stream', exchange, { status: 200, contentType: opened.contentType, body });
  };
  // #397 b1: the network's `serve`, bound to the request it answers: a stream served for it is its own.
  const serveFor = (exchange) => (asked, signal) => {
    if (asked !== exchange.endpoint) violation(`a stream served for ${asked} on the request for ${exchange.endpoint}`);
    return serve(exchange, signal);
  };
  // The page's response to an envelope: its body (the text, or the stream's) read once, and its content type
  // as the relay or the app server sent it (the app server passes the relay's on, tools/app-server.js:828).
  // #397 b1: as a browser's, a read of the body once the request's signal has aborted rejects with an
  // AbortError.
  const pageResponse = ({ status, text = null, body = null, contentType = null }, signal) => {
    let used = false;
    const consume = async () => {
      if (signal?.aborted) throw aborted();
      if (used || body?.locked) throw new TableTypeError('Body is unusable: Body has already been read');
      used = true;
      return body ? new Response(body).text() : text;
    };
    return { ok: status >= 200 && status < 300, status, statusText: STATUS_CODES[status], body,
      headers: { get: (name) => (String(name).toLowerCase() === 'content-type' ? contentType : null) },
      get bodyUsed() { return used || Boolean(body?.locked); }, text: consume, json: async () => tableJSON.parse(await consume()) };
  };
  // The transport's timers (app-transport.js schedules its 35 s watchdog and its back-off).
  const WATCHDOG = 35000, timers = new Map();
  let timerId = 0, automatic = false;
  const schedule = (fn, ms) => { timers.set(++timerId, { fn, ms, at: now() + ms }); return timerId; };
  const cancel = (id) => { timers.delete(id); };
  // The page's fetch. It first builds the request as fetch does (a Request on the page's own origin: what
  // the browser refuses to send, it rejects with a TypeError, and the server never sees it), then applies
  // the app server's gate before the relay sees it (tools/app-server.js proxyGame and bodyOf), as it would
  // refuse what the table sends; then the case's network answers as the relay or the app server does.
  // #397: and as a browser's fetch answers: an abort rejects it with an AbortError; the response's body is
  // read once (text() and json() share it: a second read throws the table realm's TypeError), and json()
  // builds the body's objects in the table's own realm. The case's network answers with an envelope
  // (ISSUED): an answer of no known source fails the fetch and is reported at the next settle.
  // #397 b1: the abort is heard from the call on. Aborted before the request leaves (while it is prepared,
  // or held on its way), the fetch rejects at once and the request is never sent, which is checked again
  // just before it leaves; once the relay has received it its effect stays (a POST keeps its receipt) and
  // only the answer is lost; after the answer, a read of its body rejects. #397 b2: on its way between the
  // two (held before the relay), an abort ends it: the app server ends its own request to the relay when the
  // page's connection closes (tools/app-server.js:767), and the relay never receives it (`admit`).
  // The code the controller gives a lost answer: the error's message. Only the controller aborts an action,
  // when its time runs out, and it then says so itself (action-controller.js bounded).
  const lostAs = (error) => (error?.name === 'AbortError' ? 'TIMEOUT' : String(error?.message));
  const browserRefusals = new WeakSet(), noted = new WeakSet();
  let arrivals = 0;
  // A failure inside the page's fetch that the case did not mean (a harness assertion, the oracle's failure,
  // an unexpected request), noted once with the provenance violations: app.js may catch it, or have left the
  // request to its abort before it came. Only a browser's failures are the page's to handle: the table
  // realm's TypeError, an AbortError, and what the Request constructor refuses.
  const noteUnmeant = (error) => {
    if (error instanceof TableTypeError || error?.name === 'AbortError' || browserRefusals.has(error) || noted.has(error)) return;
    if (error !== null && typeof error === 'object') noted.add(error);
    violation(`a failure inside the page's fetch: ${String(error?.message ?? error).slice(0, 300)}`);
  };
  // What the case's network answers a request with, its source checked (ISSUED), whether or not the page
  // still waits for it.
  const answerOf = (answerer, exchange, init) => {
    const answering = (async () => {
      const { endpoint } = exchange, response = await answerer(endpoint, { ...init, exchange }, serveFor(exchange));
      const { source, exchange: answers } = ISSUED.get(response) ?? {};
      const broken = source === undefined ? 'an answer of no known source'
        : source === 'relay' && answers !== exchange ? 'a relay answer recorded for another request'
          : source === 'relay' && response.kind !== RELAY_KIND[endpoint] ? `a relay ${response.kind} answer to a request for ${endpoint}`
            : source === 'app' && answers !== exchange ? 'an app server refusal made for another request'
              : source === 'app' && exchange.forwarded ? 'an app server refusal of a request the relay saw'
                : source === 'stream' && (answers !== exchange || !endpoint.startsWith('events?')) ? 'a stream for a request that is not the stream\'s' : null;
      if (broken) { violation(`${broken} (${endpoint})`); throw new TableTypeError('Failed to fetch'); }
      return response;
    })();
    const checked = () => { ON_THEIR_WAY.delete(answering); };
    ON_THEIR_WAY.add(answering);
    answering.catch(noteUnmeant).then(checked);
    return answering;
  };
  const pageFetch = async (url, init = {}) => {
    const { signal } = init;
    if (signal?.aborted) throw aborted();
    let abortion = null;
    if (signal) {
      abortion = new Promise((resolve, reject) => { signal.addEventListener('abort', () => reject(aborted()), { once: true }); });
      abortion.catch(() => {});
    }
    const untilAborted = (promise) => (abortion ? Promise.race([promise, abortion]) : promise);
    let request;
    try { request = new Request(new URL(String(url), PAGE_ORIGIN), init); } catch (error) { browserRefusals.add(error); throw error; }
    const [route, search = ''] = String(url).split('?');
    assert.ok(route.startsWith(GAME_ROUTE), `a request on the game's route: ${url}`);
    const endpoint = route.slice(GAME_ROUTE.length) + (search ? `?${search}` : '');
    const body = request.body === null ? null : await untilAborted(request.text());
    const isRead = endpoint === 'snapshot' || endpoint === 'action-status';
    if (endpoint === 'action') { try { posts.push(JSON.parse(body)); } catch { posts.push(body); } }
    // The request as the case's network sees it: what it answers it with is bound to it. #397 b2: its
    // endpoint and its body are the page's own, and stay so: what reaches the relay is this body.
    const exchange = Object.defineProperties({ forwarded: false, admit: () => { if (signal?.aborted) throw aborted(); } },
      { endpoint: { value: endpoint, enumerable: true }, body: { value: body, enumerable: true } });
    const refused = appServerGate(route.slice(GAME_ROUTE.length), search, { method: request.method, headers: request.headers, body }, exchange);
    let sent = null, sentRequest = null;
    if (endpoint === 'action') { try { ({ decisionId: sent = null, requestId: sentRequest = null } = JSON.parse(body)); } catch { /* not the table's body */ } }
    if (sent !== null) onTheWay.push(sent);
    let response;
    const readOn = attached;
    const started = isRead && attached !== null ? (readsStartedOn.get(attached) ?? 0) : null;
    if (started === 0 && endpoint === 'snapshot') openedWithSnapshot.add(attached);
    const preliminary = (started === 0 && endpoint === 'snapshot') || (started === 1 && endpoint === 'action-status' && openedWithSnapshot.has(attached));
    if (started !== null) readsStartedOn.set(attached, started + 1);
    if (isRead) reading += 1;
    if (isRead && !preliminary) reconciling += 1;
    try {
      if (isRead && lateDue()) await untilAborted(settled());
      if (isRead && readHold) { const hold = readHold; readHold = null; hold.taken = true; await untilAborted(hold.promise); }
      // An opening's reads are those the table starts before it shows itself connected: one started
      // once the mark is on (a status read a hint-clear starts, say) is not held as the opening's.
      if (isRead && opening && !tableNode('conn').classList.contains('on')) { const hold = deferred(); opening.push(hold); await untilAborted(hold.promise); }
      // Held or not, a request whose signal aborted before it left is not sent.
      if (signal?.aborted) throw aborted();
      exchange.arrivedAt = relay.node;
      arrivals += 1;
      response = await untilAborted(refused ?? answerOf(network, exchange, { ...init, body }));
      if (ISSUED.get(response).source !== 'stream') answers.push({ endpoint, status: response.status, text: response.text });
    } catch (error) { if (sent !== null) { refusal = { decisionId: sent, lost: lostAs(error), joined: reconciling > 0 }; refusedDecisions.add(sent); } throw error; }
    finally { if (sent !== null) onTheWay.splice(onTheWay.indexOf(sent), 1); if (isRead) reading -= 1; if (isRead && !preliminary) reconciling -= 1; }
    const ok = response.status >= 200 && response.status < 300;
    const answered = () => { try { return JSON.parse(response.text); } catch { return undefined; } };
    if (endpoint === 'snapshot' && ok && readOn !== null && readOn === attached) answeredOn = readOn;
    if (endpoint === 'action-status' && ok && answered()?.paused === true) intervalWindow = true;
    // #397: the relay's receipt of a request the table sent, which the engine rejected (the loop's
    // acknowledgement, server/action-receipts.js status): the answer to that action, as a refusal is,
    // learned from the status. The decision is open again.
    const rejected = endpoint === 'action-status' && ok && answered()?.phase === 'rejected' ? answered() : null;
    if (rejected && posts.some((post) => post?.requestId === rejected.requestId)) {
      if (acceptedFor === rejected.decisionId) acceptedFor = null;
      refusedDecisions.add(rejected.decisionId);
      const code = rejected.reason ?? 'ACTION_REJECTED';
      if (refusal?.decisionId !== rejected.decisionId || refusal.code !== code) refusal = { decisionId: rejected.decisionId, code, cancelled: false, joined: false };
    }
    if (sent !== null && ok) { acceptedFor = sent; intervalWindow = true; }
    // #397: a GAME_PAUSED the relay answered with the proof of the request's cancellation (server/server.js
    // :1689-1701, server/action-receipts.js cancel: that request's decision and id) is not the app
    // server's (which the relay never saw): the request is cancelled.
    const cancelled = ISSUED.get(response).source === 'relay' && answered()?.code === 'GAME_PAUSED'
      && answered()?.cancelled?.decisionId === sent && answered()?.cancelled?.requestId === sentRequest;
    if (sent !== null) refusal = ok ? null : { decisionId: sent, code: answered()?.code ?? null, cancelled, joined: reconciling > 0 };
    if (sent !== null) { if (ok) refusedDecisions.delete(sent); else refusedDecisions.add(sent); }
    return pageResponse(response, signal);
  };
  const context = vm.createContext({
    $, console: pageConsole, URLSearchParams, Date,
    // The browser APIs app-transport.js uses besides those, and the timers of the controller's 8 s
    // deadline (action-controller.js bounded; app.js's own timers are outside the parts run here).
    Headers, AbortController, DOMException, TextDecoderStream, setTimeout, clearTimeout,
    // The page's fetch, which app-transport.js's own appFetch calls for app.js (pageFetch, above); a failure
    // in it the case did not mean is noted as it passes (noteUnmeant).
    fetch: (url, init = {}) => pageFetch(url, init).catch((error) => { noteUnmeant(error); throw error; }),
    eventStream: (endpoint, options) => (es = tableEventStream(endpoint, { ...options, schedule, cancel, random: () => 0.5 })),
    recoverFinalSnapshot: async () => null, goToLogin: noop, HOST_TOKEN_KEY: 'holdem-host-token',
    // initializeController's dynamic import: uuid.js itself, from the table's modules, with the page's crypto
    // whose random bytes (#397) are a counter of the case's own: each case's requests carry the same ids
    // run after run, so the relay's recorded histories of two cases that act alike are one. #397 b5: the pages of
    // one case share it, so that no two of their requests carry one id.
    importModule: async (specifier) => { assert.equal(specifier, './uuid.js'); return { uuid: tableUuid }; },
    crypto: { getRandomValues: (bytes) => { const entropy = relay.nextEntropy(); for (let i = 0; i < bytes.length; i += 1) bytes[i] = (entropy * 31 + i * 7) & 0xff; return bytes; } },
    location: { search: `?appGame=g-383&epoch=${GAME_EPOCH}` }, window: { addEventListener: noop },
    sessionStorage: { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) },
    document: { body: { classList: { toggle: noop, add: noop } }, querySelectorAll: () => [], createElement: () => other() },
    setInterval: (fn, ms) => { intervals.push({ fn, ms, next: now() + ms }); return intervals.length; }, clearInterval: noop,
    // app.js's own state outside these slices, at its initial values.
    actionController: null, pendingAction: true, actionEditable: false, sheetStatusText: '', stepperOff: false,
    motionInput: null, awardBaseline: null, painting: false, keepingMotion: false, pendingAward: null, motionFrame: null,
    shellConn: 'retry', shellRetries: 0, serverOffsetMs: 0, lastDecisionId: null, authenticatedStudyUrl: null,
    selectedTab: 'log', sideOpen: false, openReplayHandNo: null, unread: { coach: 0, training: 0 }, remoteHostTable: false,
    // Stubs: painters that write none of the nodes the poll reads.
    shellEmbed: { send: noop }, shellContext: () => null, paintHint: noop, loadInsights: noop, captureHandPrior: () => null,
    updateHandResult: () => null, trackLatestResult: () => null, selectTab: noop, paintTop: noop, paintPots: noop, paintSeats: noop,
    paintHandResult: noop, paintTurnDeadline: noop, paintThinking: noop, paintPlateThinking: noop, settleSheet: noop,
    compactLayout: () => false, setSideOpen: noop, settleLastResult: noop, paintLog: noop, paintCoach: noop, paintTraining: noop,
    paintUnread: noop, paintReview: noop, paintReplay: noop, revealedCards: () => ({ map: {} }), diffViews: () => null,
    motion: { play: noop, playAward: noop }, onboarding: { offer: noop }, mergeAnnotationOntoCards: noop, upsertHandReplays: noop,
    panelInView: () => true, showCoachToast: noop, showBootError: noop,
    turnPrompt: () => null, paintEndedControls: noop, setOptionsExpanded: noop, paintSheetStatus: noop,
    aggregatePot: () => ({ kind: 'ready', total: 0 }), cardLabel: (value) => value, formatCard: (value) => value,
    amountText: (value) => String(value), paintDecisionAid: noop, syncAmountUnit: noop, setBtnLabel: noop,
    amountEditor: { adopt: () => ({ value: 0 }), state: { text: '' } }, defaultRaiseTo: () => 0, markAmountValid: noop, bigDecision: () => false, raiseTo: 0,
    bbRaiseTo: () => null, POSTFLOP_PRESETS: new Set(), syncRaisePanel: noop, syncStepper: noop,
  });
  // The table realm's own JSON, which builds the objects a browser's response.json() would, and its TypeError.
  const tableJSON = vm.runInContext('JSON', context);
  TableTypeError = vm.runInContext('TypeError', context);
  // What app.js imports: the real modules where the table's state depends on them, in the table's realm.
  const { createActionController: realController, formatActionNotice, createHintState, formatHint, hintPotPercent, isSpectating, viewerId, retainTurnDeadline, serverClockOffset, studyLink, uuid: tableUuid } = tableModules(context);
  // The state the attached controller last gave app.js to paint (its onState), which is what the table
  // should show. (#403: a controller app.js detached, the seat having become a spectator's, paints nothing
  // more, also once a reconnect attached another.)
  let painted = null;
  // And the controller's last send, as app.js's own press started it, so that a case can wait for it.
  let lastSend = null;
  const createActionController = (options) => {
    const controller = realController({ ...options, onState: (state) => {
      if (context.actionController === controller) painted = state;
      return options.onState?.(state);
    } });
    const send = controller.send;
    controller.send = (...args) => (lastSend = send(...args));
    return controller;
  };
  Object.assign(context, { createActionController, formatActionNotice, createHintState, formatHint, hintPotPercent, isSpectating, viewerId, retainTurnDeadline, serverClockOffset, studyLink });
  // app.js's imports from app-transport.js: that module's own, run in the table's context.
  const { eventStream: tableEventStream, appFetch: transportFetch, appGameId, appEpoch, participantMode, authToken } = scripts.transport.runInContext(context);
  assert.deepEqual({ appGameId, appEpoch, participantMode, token: authToken() }, { appGameId: 'g-383', appEpoch: GAME_EPOCH, participantMode: false, token: 'token-383' });
  Object.assign(context, { transportFetch, appGameId, appEpoch, participantMode, authToken });
  scripts.app.runInContext(context);
  assert.ok(es, 'app.js opens the event stream');
  assert.deepEqual({ retry: listeners['action-retry'].length, fold: listeners['btn-fold'].length, call: listeners['btn-call'].length }, { retry: 1, fold: 1, call: 1 }, 'app.js adds one click listener to the retry button, one to fold and one to call');
  return {
    table, posts, loading: context.loading,
    get controller() { return context.actionController; },
    // Arm the late answer above: `release` lets it through, `held` tells whether one is still held.
    lateAt: (phase, decisionId, { held, release }) => { late = { phase, decisionId, held, release }; },
    // Where it was let through: the controller's phase and the decision it held then.
    get lateReleased() { return lateReleased; },
    // Each time app.js has run to quiescence, the table shows what the controller painted and the dock
    // as the journey's predicate reads it (assertShown), and it has sent no action the player did not
    // press: a press of fold or of the retry sends one at most. Every case checks it wherever it waits.
    async settled() {
      await settled();
      reportProvenance();
      assert.deepEqual(relayOracle().violations, [], 'every recorded relay output replays byte for byte');
      if (lateDue()) await settled();
      // An attempt the transport's back-off started on the case's clock opens as reconnect()'s does.
      if (openingDue) { openingDue = false; await this.opened({ reopening: true }); }
      // app.js's interval, fired once more on a connected table at every settle where one of its requests
      // is on its way (an action, or a read), and at the settle after the relay accepted an action or
      // answered a status read with the game paused, before anything else moves: its phase against the case's events is arbitrary, so it runs as it is, off the
      // case's clock, and the checks below then hold after it as well. (Elsewhere the cases' own timing is
      // what they check: a notice shown until the interval's next read, say.) These runs are left out of
      // `ticks`, the poll's own runs.
      const window = intervalWindow || onTheWay.length > 0 || reading > 0;
      intervalWindow = false;
      if (window && probing && this.connected() && intervals.length === 1) { ticks += 1; probes += 1; intervals[0].fn(); await settled(); }
      assertShown(this);
      assert.ok(posts.length <= table.clicks.length, `no action without a press: ${posts.length} POSTs for the presses ${JSON.stringify(table.clicks)}`);
      // Once the table shows itself connected on a stream, it stays so while that stream is attached: only
      // the stream's end (or a later one's attach) takes the mark off.
      // And it puts the mark on only on an attached stream, once a snapshot read started on that stream
      // has been answered and with none of its reads on their way: until then, the stream's opening has not
      // settled what the table shows.
      for (const marking of markings.splice(0)) {
        assert.deepEqual(marking, { attached: true, reading: 0, answered: true }, 'the table shows itself connected only on an attached stream, its opening read answered and no read on its way');
      }
      if (this.connected()) connectedOn = attached;
      else assert.ok(attached === null || attached !== connectedOn, 'the table shows itself disconnected on the live stream it was connected on');
      // The mark carries one of its two states, never both: `off` exactly while it is not `on` (table.css
      // colours each), through an outage and once a reopening connects it again.
      assert.equal(tableNode('conn').classList.contains('off'), !this.connected(), `the mark is either on or off: ${tableNode('conn').classes}`);
      // The mark's words say what its class does: connected, or reconnecting (with the transport's attempt
      // once it has failed one), from the first time the table sets them. The attempts count from the
      // first after the table was last connected: none the words show is below the 1st, or below one they
      // showed since (the transport's attempts between two settles go uncounted here; outageAttempt and
      // refusedAttempt check each one).
      const words = this.connText();
      if (words !== '' || connWords) {
        connWords = true;
        if (this.connected()) { assert.equal(words, CONNECTED_WORDS, 'the connected mark says it is connected'); attemptShown = 0; }
        else {
          assert.match(words, RECONNECTING_WORDS, 'the disconnected mark says it is reconnecting');
          const attempt = shownAttempt(this);
          if (attempt !== null) {
            assert.ok(attempt >= Math.max(1, attemptShown), `the reconnecting mark counts attempts up from the 1st since connected: ${attemptShown} then ${attempt}`);
            attemptShown = attempt;
          }
        }
      }
      // From the moment an action for the decision the table shows is on its way to the relay, and once the
      // relay has accepted one, the dock takes no more input, and no retry is offered, until a later view
      // replaces that decision, whatever the controller's state says.
      const shownDecision = context.heldView()?.legal?.decisionId;
      const sending = shownDecision !== undefined && onTheWay.includes(shownDecision);
      // While a reconciliation's read of the table's is on its way, it has not settled whether the relay
      // holds the shown decision's action: no retry is offered. (An opening's own reads settle nothing
      // about the action: until the controller has the opening's snapshot the table offers what it offered
      // disconnected, and a press of the retry sends the refused request again.)
      if (reconciling > 0) assert.equal(this.offered('action-retry'), false, 'no retry is offered while a reconciliation\'s read of the table\'s is on its way');
      if (sending || (acceptedFor !== null && shownDecision === acceptedFor)) {
        assert.deepEqual({ fold: this.dock().fold, check: this.offered('btn-check'), call: this.offered('btn-call'), raise: this.offered('btn-raise'), allIn: this.offered('btn-allin-only'), retry: this.offered('action-retry') },
          { fold: false, check: false, call: false, raise: false, allIn: false, retry: false },
          `${sending ? 'an action for the decision the table shows is on its way' : 'the relay accepted an action for the decision the table shows'}: its dock takes no more input`);
      }
      // While the table shows a decision whose last action the app server refused as paused (409
      // GAME_PAUSED: the relay never saw it, so it has no receipt for it), with nothing sent since and no
      // read of the table's on its way (a pending reconciliation withholds the retry), the player sees
      // that refusal's notice and is offered the retry. A 503 RELAY_UNAVAILABLE is not such a refusal for
      // the table, which cannot tell whether the relay saw the action.
      if (refusal?.code === 'GAME_PAUSED' && !refusal.cancelled && shownDecision === refusal.decisionId && !sending && reading === 0) {
        assert.deepEqual({ notice: this.notice(), retry: this.offered('action-retry') },
          { notice: { hidden: false, text: NOTICE_WORDS[refusal.code] }, retry: true }, `the refusal (${refusal.code}) of the shown decision's action stays on the table`);
      }
      // #397: one the relay refused with the proof of its cancellation is settled: the player sees that it
      // was cancelled, and no retry is offered (a new choice of the decision is a new request).
      if (refusal?.cancelled && shownDecision === refusal.decisionId && !sending && reading === 0) {
        assert.deepEqual({ notice: this.notice(), retry: this.offered('action-retry') },
          { notice: { hidden: false, text: CANCELLED }, retry: false }, 'the proven cancellation of the shown decision\'s action stays on the table');
      }
      // While the table shows a decision whose last action was refused (any code: the retry is left to the
      // controller's reconciliation, but for GAME_PAUSED above) or whose answer the network lost, with
      // nothing sent since, the player sees that answer's notice.
      // A notice is shown only on a decision whose own last answered action the network refused or lost
      // the answer to: on no host decision, on one the table sent no action for, on one whose action is
      // still on its way with no answer yet, or on one whose action the relay accepted, none is shown. The
      // answers to actions for other decisions (a late STALE_DECISION, say) have nothing to report on it.
      if (!refusedDecisions.has(shownDecision)) {
        assert.equal(this.notice().hidden, true, `no action for the decision the table shows (${shownDecision ?? 'none'}) was refused or lost: no notice is shown (${JSON.stringify(this.notice())})`);
      }
      // While the table shows a decision whose action the relay accepted, with nothing sent since and no
      // later refusal of it, no notice is shown: an accepted action has no refusal to report.
      if (acceptedFor !== null && shownDecision === acceptedFor && !sending && refusal?.decisionId !== shownDecision) {
        assert.equal(this.notice().hidden, true, `the relay accepted the shown decision's action: no notice is shown (${JSON.stringify(this.notice())})`);
      }
      // An answer that came while a reconciliation's read was on its way is reported with that
      // reconciliation: it is on the table once no such read is on its way, or once shown.
      if (refusal && shownDecision === refusal.decisionId && !sending && (!refusal.joined || reconciling === 0 || refusal.shown)) {
        const said = refusal.lost ?? (refusal.cancelled ? 'ACTION_CANCELLED' : refusal.code);
        assert.ok(Object.hasOwn(NOTICE_WORDS, said), `an answer these cases know the words of: ${said}`);
        assert.deepEqual(this.notice(), { hidden: false, text: NOTICE_WORDS[said] },
          `the answer (${said}) to the shown decision's action stays on the table`);
        refusal.shown = true;
      }
      reportProvenance();
    },
    // The journey's drive (test/browser/lobby-session-journey.mjs FOLD_DRIVE): with the bar up and fold
    // enabled, it clicks fold, and once more if the button armed itself (a check was free). app.js's
    // handler sends the fold with the intent note in its field: `note` typed into it first, or the field
    // left as the table holds it (`note` null). Fold arms itself exactly when a check is free, and that
    // first press sends nothing. Resolves to `{ sent }`, the send the press started (each caller then
    // requires the one fold POST it made).
    async pressFold(note = '') {
      const fold = tableNode('btn-fold');
      assert.ok(table.shown('btn-fold') && !fold.disabled, 'the fold the journey presses is shown and enabled');
      const legal = [FOLD, NEXT].find(({ decisionId }) => decisionId === context.actionController.state.decisionId);
      assert.ok(legal, 'the press is on the fold\'s decision or the next');
      if (note !== null) tableNode('intent-note').value = note;
      lastSend = null;
      const before = posts.length;
      // Both clicks in one evaluation, as FOLD_DRIVE dispatches them: nothing runs between them.
      fold.click();
      const armed = fold.classList.contains('is-armed');
      assert.equal(armed, Boolean(legal.canCheck), 'fold arms itself first exactly when a check is free');
      if (armed) {
        assert.deepEqual({ posts: posts.length, sent: lastSend }, { posts: before, sent: null }, 'the first press of an armed fold sends nothing');
        assert.equal(fold.textContent, ARMED_FOLD_LABEL, 'the armed fold says the next press folds');
        assert.ok(table.shown('btn-fold') && !fold.disabled, 'the armed fold stays shown and enabled for the drive\'s second click');
        // Arming is not a choice: between the clicks the dock still offers the decision's legal actions, the
        // free check among them.
        assertOffers(this, legal, ' while fold is armed');
        fold.click();
      }
      assert.ok(lastSend, 'the press sent an action');
      return { sent: lastSend };
    },
    // #397 b6: the host's call of the open decision, from the bar's button: `{ sent }`, as pressFold's.
    async pressCall() {
      assert.equal(this.offered('btn-call'), true, 'the call is shown and enabled');
      lastSend = null;
      tableNode('btn-call').click();
      assert.ok(lastSend, 'the press sent an action');
      return { sent: lastSend };
    },
    // A plain click on fold, or on the retry, as a player's: no checks of its own (a disabled button
    // ignores it).
    clickFold: () => tableNode('btn-fold').click(),
    clickRetry: () => tableNode('action-retry').click(),
    // The intent note's field.
    noteField: () => tableNode('intent-note'),
    // The journey's two clicks on fold without its checks: once, and again if it armed itself.
    driveFold: () => { const fold = tableNode('btn-fold'); fold.click(); if (fold.classList.contains('is-armed')) fold.click(); },
    // The recorded relay committed a publication: its frame (relayRecording's publish), sent to the attached
    // stream by `broadcast`, and to a stream that attaches later by the relay's own attach.
    commit: (frame) => {
      assert.ok(frame.revision > (history.at(-1)?.revision ?? 0) && relay.wrote(frame.record), 'a frame the recorded relay committed');
      history.push(frame);
    },
    broadcast,
    // #397 b5: a stream that lagged catches up: each record the relay wrote on this connection that the table has
    // not had, in the relay's order, the 'hint-clear' of an action from another page among them.
    catchUp: () => {
      for (const record of written().slice(attached.delivered)) {
        send(record);
        const id = /^id: (\d+)\n/.exec(record)?.[1];
        if (id !== undefined) attached.lastRevision = Number(id);
        else hintClears += 1;
      }
    },
    // The records of the relay's the attached stream has brought the table (its heartbeats apart).
    delivered: () => written().slice(0, attached.delivered),
    // Whether a committed frame is still on its way to the attached stream.
    get behind() { return attached !== null && history.some(({ revision }) => revision > attached.lastRevision); },
    // The relay accepted an action: the 'hint-clear' it wrote to every host stream (server/server.js
    // clearHintClients, called at :1694), from the recording, reaches the attached stream.
    hintClear: (records) => {
      if (!attached) return;
      const clears = records.filter((record) => record.startsWith('event: hint-clear\n'));
      assert.equal(clears.length, 1, 'the relay wrote one hint-clear when it accepted the action');
      hintClears += 1;
      send(clears[0]);
    },
    get hintClears() { return hintClears; },
    // The dying relay's stream fails as the page's fetch body does when its connection breaks: with the
    // table realm's TypeError.
    drop: () => { if (!attached) return; const { controller } = attached; attached = null; try { controller.error(new TableTypeError('network error')); } catch { /* already gone */ } },
    // #397: a relay that stops (server/server.js close) ends each stream cleanly: the body's end, with no
    // error, after the frames it sent.
    end: () => { if (!attached) return; const { controller } = attached; attached = null; try { controller.close(); } catch { /* already gone */ } },
    // A network failure as the page's fetch rejects with it.
    networkError: () => new TableTypeError('Failed to fetch'),
    // The view the loop published again for `decisionId` at a newer saved version, once the table has it.
    resyncedView: (decisionId) => relay.resyncedView(decisionId, context.appliedRevision()),
    // The provenance violations noted so far (each settle reports them).
    get provenance() { return provenance.slice(); },
    // The answers the table's fetch got (other than a stream's), in order.
    get answers() { return answers.slice(); },
    // How many requests left for the network (answered by it or by the app server's gate, or lost on the
    // way back), so that one never sent is seen not to have been.
    get arrivals() { return arrivals; },
    // The table's own fetch (the page's, through the app server's gate), for a request no control of
    // app.js sends.
    pageFetch: (...args) => context.fetch(...args),
    // A record put on the attached stream as the relay's (a negative control: see the provenance tests).
    forge: (record) => { if (attached) send(record); },
    // One of the table's painters throwing from now on (a negative control too).
    breakPaint: () => { context.paintPots = () => { throw new Error('a painter broken by the case'); }; },
    // Whether a stream is attached to the relay (the transport is reading or about to read it), and
    // how many times the relay has attached one.
    get attached() { return attached !== null; },
    get attaches() { return attaches; },
    // From now on the player edits the intent note each time the table reopens (not at the boot): adds
    // text to it ('append') or clears it ('clear').
    editNoteOnReopening(mode = 'append') { editsNote = mode; },
    // The stream's opening, let through slowly: each read the table starts is held until the one before
    // it is answered, and while one is on its way the table must not show itself connected: the mark
    // goes on only once the opening's reads are all answered. The boot's opening, once app.js has loaded.
    async opened({ reopening = false } = {}) {
      const held = opening;
      assert.ok(held !== null, 'an opening is held');
      try {
        await settled();
        for (; openingNext < held.length; openingNext += 1) {
          // A held answer a case lets through at a reopening ('opening:<phase>') reaches the table while
          // one of the opening's reads is on its way, the first at which the controller is in that phase:
          // the mark stays off until the opening's reads are all answered.
          const during = late?.phase.startsWith('opening:') ? late.phase.slice('opening:'.length) : null;
          if (reopening && during !== null && late.held() && context.actionController?.state?.phase === during) {
            const { release } = late; late = null;
            lateReleased = { phase: `opening:${during}`, decisionId: context.actionController?.state?.decisionId ?? null };
            release(); await settled();
          }
          assert.equal(this.connected(), false, `the table shows itself connected while its opening read ${openingNext + 1} is on its way`);
          held[openingNext].resolve();
          await settled();
        }
      } finally { opening = null; for (const hold of held) hold.resolve(); }
      // Once the table has reopened, the player edits the intent note, where a case asks for it (each
      // named order runs with the field left as the fold found it, with text added to it, and with a
      // typed note cleared): an action sent again (the retry) is still the request the table first sent,
      // note included, whatever the field holds now, and is sent whatever it holds.
      if (reopening && editsNote) {
        const field = tableNode('intent-note');
        field.value = editsNote === 'clear' ? '' : `${field.value} (edited after reopening ${++reopenings})`;
        await settled();
      }
    },
    // The transport's next attempt, now: its pending back-off timer fires, its opening let through as the
    // boot's is. False when none is pending (its stream is still attached).
    async reconnect() {
      if (!await this.beginReopening()) return false;
      await this.opened({ reopening: true });
      return true;
    },
    // The transport's next attempt begun, its opening's reads (once its stream opens) held on their way
    // until the case lets the opening through (opened), its first `through` of them let through one by
    // one now. False as reconnect.
    async beginReopening({ through = 0 } = {}) {
      const pending = [...timers].find(([, timer]) => timer.ms < WATCHDOG);
      if (!pending) return false;
      opening = []; openingNext = 0;
      timers.delete(pending[0]); pending[1].fn();
      await settled();
      for (let read = 0; read < through; read += 1) await this.letOpeningRead();
      return true;
    },
    // The opening's next held read let through, the table not showing itself connected while it was on
    // its way.
    async letOpeningRead() {
      assert.ok(opening !== null && openingNext < opening.length, 'an opening read is held');
      assert.equal(this.connected(), false, `the table shows itself connected while its opening read ${openingNext + 1} is on its way`);
      opening[openingNext].resolve(); openingNext += 1;
      await settled();
    },
    // The opening's reads on their way, held and not yet let through (0 when no opening is held).
    get openingHeld() { return opening === null ? 0 : opening.length - openingNext; },
    automatic: () => { automatic = true; },
    // The table goes away. A violation noted since the last settle is reported here; one that comes later (an
    // answer still on its way, checked once it comes) goes to STRAY.
    close: () => { es.close(); closed = true; if (provenance.length > reported) reportProvenance(); },
    // The relay's heartbeat on an attached stream, the transport's timers that are due, and app.js's
    // 2.5 s poll, on the case's clock.
    tick: () => {
      while (attached && attached.nextBeat <= now()) { attached.nextBeat += 15000; send(relay.heartbeat()); }
      for (const [id, timer] of [...timers].sort((a, b) => a[1].at - b[1].at)) {
        if (timer.at > now() || (timer.ms < WATCHDOG && !automatic)) continue;
        timers.delete(id);
        if (timer.ms < WATCHDOG && opening === null) { opening = []; openingNext = 0; openingDue = true; }
        timer.fn();
      }
      for (const interval of intervals) while (interval.next <= now()) { interval.next += interval.ms; ticks += 1; interval.fn(); }
    },
    get ticks() { return ticks - probes; },
    set probing(on) { probing = on; },
    // app.js's 2.5 s interval firing now, while the connected table (the interval does nothing on a
    // detached one) shows a decision whose last action the network refused or lost the answer to: the
    // settle's checks then require that answer's notice, both while the first read the interval starts (if
    // it starts one) is still on its way and once it is answered. The interval's phase against the case's
    // events is arbitrary, so it runs as it is, off the case's clock: the transport's timers and the
    // interval's own schedule stay where they are. These runs are left out of `ticks`, the poll's own runs.
    async intervalOnAnswer() {
      const shown = context.heldView()?.legal?.decisionId ?? null;
      assert.ok(refusal !== null && refusal.decisionId === shown && !onTheWay.includes(shown) && this.connected(),
        'the connected table shows the decision whose last action the network refused or lost the answer to');
      assert.equal(intervals.length, 1, 'app.js runs one interval');
      const hold = deferred();
      readHold = hold;
      ticks += 1; probes += 1; intervals[0].fn();
      await this.settled();
      readHold = null; hold.resolve();
      await this.settled();
    },
    // #397 b1: the next read the table starts is held on its way until `release()` (if none starts, release
    // only disarms the hold).
    holdRead() {
      const hold = deferred();
      readHold = hold;
      return {
        get taken() { return hold.taken === true; },
        release: async () => { if (readHold === hold) readHold = null; hold.resolve(); await this.settled(); },
      };
    },
    // What the table held as it last put its connection mark on.
    get marked() { return marked; },
    // What the poll reads of the connection and the notice.
    connected: () => tableNode('conn').classList.contains('on'),
    // The words the connection mark shows beside it (#conn-text).
    connText: () => $('conn-text').textContent,
    // The dock as the journey's predicate reads it (HOST_TURN_OPEN: the bar's `hidden`, the fold
    // button's `disabled`), and as the player sees it, the nodes the fold button sits in included.
    dock: () => ({ bar: !tableNode('action-bar').hidden, shown: table.shown('btn-fold'), fold: !tableNode('btn-fold').disabled }),
    // Whether the player can take the action a bar button offers: it is shown and enabled.
    offered: (id) => table.shown(id) && !tableNode(id).disabled,
    // The fold button as the player reads it: its label, and whether it is armed.
    foldButton: () => ({ label: tableNode('btn-fold').textContent, armed: tableNode('btn-fold').classList.contains('is-armed') }),
    // The view the table last painted its action bar from, as JSON (it is the table realm's object).
    paintedView: () => JSON.stringify(context.paintedView ?? null),
    // The revision of the last publication the table applied.
    revision: () => context.appliedRevision(),
    // The view the table holds, as JSON, and whether it is the host's decision (it has legal actions and
    // the game goes on): the dock is up exactly then, whatever its controls allow.
    heldView: () => JSON.stringify(context.heldView() ?? null),
    // The table's log, its objects copied into the test's realm.
    log: () => JSON.parse(JSON.stringify(context.tableLog())),
    times: () => JSON.parse(JSON.stringify(context.tableTimes())),
    // What the controller keeps in the page's session storage, beside the host's token: the request it holds.
    stored: () => Object.fromEntries([...values].filter(([key]) => key !== 'holdem-app-token')),
    holdsDecision: () => { const view = context.heldView(); return Boolean(view?.legal) && !view?.gameOver; },
    // `hidden`: whether the player does not see it, the nodes it sits in included.
    notice: () => { const node = tableNode('action-notice'); return { hidden: !table.shown('action-notice'), text: node.textContent }; },
    get painted() { return painted; },
    // The retry as the player meets it: shown, enabled, and in a feedback row a phone does not clip.
    retry: () => { const node = tableNode('action-retry'); return { hidden: !table.shown('action-retry'), disabled: node.disabled, routine: table.routine(), label: node.textContent }; },
  };
}
const settle = () => new Promise((resolve) => setImmediate(resolve));
// #397 b2: the views whose engine step ended a hand (engine/cli.js applyEnvelope, `handOver`): the loop
// publishes such a step with the hold of its result (resultHoldOf, below). #397 b8: each with the settings of its
// game the hold goes by: the lobby's form sends a normal pace and four seconds of a result (server/public/lobby.html
// :218-219); the journey starts its game at an instant pace (test/browser/lobby-session-journey.mjs:145), in which no
// street is held. #397 b9: the journey's games other than the policy's (journeyViews with no policySeed) are of LLM
// players: their AI seats check or call wherever they can, which the lobby's policy does not (a v3 persona folds 8♦3♥
// under the gun), and an LLM player may (the loop publishes the legal action the engine takes, tools/game-loop.js
// :10176-10186). The runtime changes no byte the relay is given in a solo game (tools/publish.js buildBody has no field
// of it), nor the hold: an instant pace waits for no AI seat either way.
const HAND_OVER = new Map(), LOBBY_HOLD = { pace: 'normal', resultHoldSec: 4 }, JOURNEY_HOLD = { pace: 'instant', resultHoldSec: 4 };
// #397 b8: a game as the engine plays it for the host: each of its steps, in order, with the host's view after it and
// who acted in it (none: a hand's start), and, by that view, where it stands among them (STEP_OF) and its public
// events. Each engine command that changes the state saves it one version up. The loop publishes every one of them
// (tools/game-loop.js runAtomicStepPublish; `publish` of relayRecording, and playTo, below).
const STEP_OF = new WeakMap();
function enginePlay(hold) {
  const steps = [], EVENTS_OF = new Map();
  const step = (result, by = null) => {
    const state = { ...result.state, stateVersion: result.state.stateVersion + 1 }, view = viewFor(state, HOST_ID);
    const events = result.events.filter(({ visibility }) => visibility === 'public');
    if (legalFor(state).handOver) HAND_OVER.set(view, hold);
    STEP_OF.set(view, { steps, at: steps.length }); EVENTS_OF.set(view, events);
    steps.push({ view, by });
    return { state, events };
  };
  return { EVENTS_OF, step, shown: () => steps.at(-1).view };
}
// The host's view after the engine's `count`-th step from the one after which it was `view`.
const viewAfter = (view, count = 1) => { const { steps, at } = STEP_OF.get(view); return steps[at + count].view; };
// The host's views as the engine projects them (engine/views.js viewFor, as engine/cli.js:402-413 hands
// them to the loop), in a game set up as the lobby journey's is: the settings the journey starts with
// (test/browser/lobby-session-journey.mjs:190-220; the lobby's defaults, shared/game-setup.js, with the
// strong deal) passed as the loop passes them to the engine's init (tools/game-loop.js:8840-8847,
// engineInitFlags) and as init builds the game (engine/cli.js cmdInit, engine/game-archive.js
// initGameDir: cash training, the host '나' and five AI seats named from the personas, 100 BB, 20 hands,
// open showdown, replays revealing all, hints off, the strong deal). The button is seat 1 (random in
// production), and the cards come from the engine's biased deal driven by a seeded generator (the engine
// refuses an explicit deck with the deal bias on, engine/hand.js:357). FOLD_VIEW, hand 1's decision the host folds
// (one AI seat acts first); APPLIED_VIEW, the view right after that fold (hand 1 goes on, with no host
// decision); NEXT_VIEW, hand 2's first view, the host's next decision (the host acts first in hand 2,
// so the first frame of the new hand opens it). With each, EVENTS_OF holds the public events of the
// engine step that produced it, as the publisher sends them (tools/publish.js:267): the AI seat's
// action, the host's fold, and hand 2's start (hand_start, blinds_posted). Each engine command that
// changes the state saves it one version up (engine/state.js:63-64, saveState; init saves the new game,
// engine/game-archive.js), and a view's `legal` carries that saved version (engine/cli.js:178-189; the
// loop's peeks change nothing and carry the same one): so `save` follows each call here.
// `button` places the host: on seat 1 the host acts second in hand 1 and first in hand 2; on seat 3 the
// host is hand 1's big blind, every AI seat calls, and the fold's decision is a free check; on seat 2 the
// host acts first in hand 1 and is hand 2's big blind, every AI seat calls, and the next decision is a
// free check. When AI seats act before the host in hand 2, NEXT_VIEW is the host's decision after them,
// with the events of the step that opened it. (#397 b8: the steps between are kept too, STEP_OF.)
// `raises` ({ 1: shape, 2: shape }): in that hand the first AI seat to act before the host raises, as the
// lobby's policy may, and the seats after it fold: the host's decision there faces that raise. Its shape:
// 'least', the least raise the engine allows (the host can call or raise over a range); 'short', a raise
// past half the host's stack (the host can call, or raise only all-in); 'all-in', the raiser's whole
// stack, covering the host's (the host can fold or call, and not raise).
const RAISE_SHAPES = {
  least: (legal) => legal.canRaise && legal.minRaiseTo <= legal.maxRaiseTo,
  short: (legal) => legal.canRaise && legal.minRaiseTo > legal.maxRaiseTo,
  'all-in': (legal) => !legal.canRaise && legal.callAmount > 0,
};
// `walkIn` (hand 1 or 2): that hand ends without a decision of the host's, every AI seat folding to its
// big blind. In hand 1 the fold's decision (the host's first) is then in hand 2, the recovered next
// decision in hand 3; in hand 2 the fold's decision is in hand 1 and the recovered decision in hand 3.
// `policySeed`: instead, the AI seats act as the lobby's policy v3 personas do (one archetype a seat,
// rotated by the seed), each action sampled from the persona's distribution by a stream seeded by the
// seed and the button, the deck dealt by the seed; the fold's decision is the host's first, in whatever
// hand it comes, and the recovered decision the host's next. `played`: that many hands before these, each
// folded to its big blind; where that is the host, who would win it with no decision, the small blind calls
// and the host folds its free check (#397 b3: the coach writes a note of its own only for a hand with a
// decision of the host's, tools/game-loop.js:6276-6281).
function journeyViews(button, { raises = {}, strictShapes = true, walkIn = null, policySeed = null, played = 0 } = {}) {
  // The AI actions are ones the game's setup can make: an LLM player's, or with policySeed the lobby's policy's.
  const { EVENTS_OF, step, shown } = enginePlay({ ...JOURNEY_HOLD, opponentRuntime: policySeed === null ? 'llm' : 'policy' }), saved = (state) => ({ ...state, stateVersion: state.stateVersion + 1 });
  const raised = new Set(), before = { 1: 0, 2: 0, 3: 0 };
  // The hand the host wins without a decision: its big blind, every AI seat folding to it.
  const walkOver = (state, hand) => {
    assert.deepEqual([state.handNo, state.hand.bets[HOST_ID]], [hand, 50], `the host posts the big blind in hand ${hand}`);
    while (state.hand && legalFor(state).toAct) {
      assert.notEqual(legalFor(state).toAct, HOST_ID, `hand ${hand} ends without a decision of the host's`);
      ({ state } = step(applyAction(state, legalFor(state).toAct, 'fold')));
    }
    assert.deepEqual([state.handNo, state.hand, state.lastHand?.handNo], [hand, null, hand], `hand ${hand} is over, won by the host's big blind`);
    return step(startHand(state, { rng }));
  };
  const aiActs = (state, hand = null) => {
    if (hand !== null) before[hand] += 1;
    const legal = legalFor(state);
    const shape = hand === null ? undefined : raises[hand];
    if (shape && !raised.has(hand) && legal.canRaise) {
      raised.add(hand);
      const hostTotal = state.seats.find(({ playerId }) => playerId === HOST_ID).stack + (state.hand.bets[HOST_ID] ?? 0);
      const to = { least: legal.minRaiseTo, 'all-in': legal.maxRaiseTo,
        short: Math.min(legal.maxRaiseTo, Math.max(legal.minRaiseTo, Math.ceil((hostTotal + state.hand.currentBet) / 2) + state.hand.currentBet)) }[shape];
      return step(applyAction(state, legal.toAct, 'raise', to));
    }
    if (shape && raised.has(hand) && !legal.canCheck && legal.toAct !== HOST_ID) return step(applyAction(state, legal.toAct, 'fold'));
    return step(applyAction(state, legal.toAct, legal.canCheck ? 'check' : 'call'));
  };
  const rng = mulberry32(policySeed ?? 383);
  const policy = policySeed === null ? null : (() => {
    const next = xorshift32(seedFrom(`catalogue:${policySeed}:${button}`));
    const personas = Object.fromEntries([1, 2, 3, 4, 5].map((i) => [`p${i}`, personaConfigV3(PERSONA_ARCHETYPES_V3[(i + policySeed) % PERSONA_ARCHETYPES_V3.length])]));
    return (state) => {
      const legal = legalFor(state), pid = legal.toAct;
      assert.notEqual(pid, HOST_ID, 'the policy acts for the AI seats only');
      const items = distributionV3(snapshotDecision(state, pid, null, { blinds: state.config.blinds0, legal }), legal, personas[pid]);
      const unit = next() / 4294967296;
      let sum = 0;
      const picked = items.find(({ frequency }) => unit < (sum += frequency)) ?? items.at(-1);
      return step(applyAction(state, pid, picked.action, picked.action === 'raise' ? picked.amount : undefined));
    };
  })();
  // With the policy: AI seats act until the host is to act, a hand that ends first (a walk to the host's
  // big blind) followed by the next. Whether the host's decision opened with its hand's start.
  let opened = false;
  const untilHost = (state, events) => {
    for (opened = false; ;) {
      if (!state.hand || !legalFor(state).toAct) { ({ state, events } = step(startHand(state, { rng }))); opened = true; continue; }
      if (legalFor(state).toAct === HOST_ID) return { state, events };
      ({ state, events } = policy(state)); opened = false;
    }
  };
  const names = generatePersonas(5, { excludeNames: ['나'] }).map((persona) => persona.name);
  // Hand 1's start, the step that opens the host's decision when the host acts first.
  let { state, events } = step(startHand(saved(createGame({ aiCount: 5, startStack: 5000, blinds0: [25, 50], levelEvery: null, names,
    mode: 'cash-training', startStackBb: 100, handLimit: 20, showdownPolicy: 'open', replayReveal: 'all', hints: 'off',
    dealBias: 'strong', hostName: '나', button })), { rng }));
  for (let hand = 1; hand <= played; hand += 1) {
    while (state.hand && legalFor(state).toAct) {
      const { toAct } = legalFor(state), { bets } = state.hand;
      ({ state } = step(applyAction(state, toAct, bets[HOST_ID] === 50 && bets[toAct] === 25 ? 'call' : 'fold')));
    }
    assert.deepEqual([state.handNo, state.hand], [hand, null], `hand ${hand} is over`);
    assert.ok(selectCoachTarget(buildProcessInput([state.lastHand]), hand), `the coach has a decision of the host's to write on in hand ${hand}`);
    ({ state, events } = step(startHand(state, { rng })));
  }
  if (walkIn === 1) ({ state, events } = walkOver(state, 1));
  if (policy) ({ state, events } = untilHost(state, events));
  const foldHand = policy ? state.handNo : walkIn === 1 ? 2 : 1;
  while (legalFor(state).toAct !== HOST_ID) ({ state, events } = aiActs(state, foldHand));
  const fold = shown(), foldEvents = events;
  ({ state, events } = step(applyAction(state, HOST_ID, 'fold')));
  const applied = shown(), appliedEvents = events;
  while (state.hand && legalFor(state).toAct) ({ state, events } = policy ? policy(state) : aiActs(state));
  let opensNext;
  if (policy) {
    ({ state, events } = untilHost(state, events));
    opensNext = opened;
  } else {
    ({ state, events } = step(startHand(state, { rng })));
    if (walkIn === 2) ({ state, events } = walkOver(state, 2));
    opensNext = legalFor(state).toAct === HOST_ID;
  }
  const nextHand = policy ? state.handNo : walkIn === null ? 2 : 3;
  while (legalFor(state).toAct !== HOST_ID) ({ state, events } = aiActs(state, nextHand));
  const next = shown(), nextEvents = events;
  assert.ok(nextHand > foldHand && nextHand <= foldHand + 2, `the recovered decision is in the hand after the fold's, or the one after a walk: hands ${foldHand} and ${nextHand}`);
  // A hand whose first action is the host's has no raise before it.
  assert.deepEqual([foldHand, nextHand].map((hand) => raised.has(hand)), [foldHand, nextHand].map((hand) => Boolean(raises[hand]) && before[hand] > 0), 'an AI seat raised before the host where one acted first');
  if (strictShapes) {
    assert.deepEqual([fold, next].map((view) => (raised.has(view.handNo) ? RAISE_SHAPES[raises[view.handNo]](view.legal) : 'none')),
      [fold, next].map((view) => (raised.has(view.handNo) ? true : 'none')), `the host faces the raises ${JSON.stringify(raises)}: ${JSON.stringify([fold.legal, next.legal])}`);
  }
  // NEXT_APPLIED_VIEW: the view right after the host folds the next decision too (no host decision).
  ({ state, events } = step(applyAction(state, HOST_ID, 'fold')));
  const nextApplied = shown();
  assert.deepEqual([nextApplied.handNo, nextApplied.legal], [nextHand, undefined], `the host folds the next decision in hand ${nextHand}`);
  assert.deepEqual([fold.handNo, fold.legal?.toAct, applied.handNo, applied.legal, next.handNo, next.legal?.toAct],
    [foldHand, HOST_ID, foldHand, undefined, nextHand, HOST_ID], `the host folds in hand ${foldHand}, and hand ${nextHand} opens on the host`);
  assert.deepEqual([foldEvents, appliedEvents, nextEvents].map((list) => list.length > 0), [true, true, true], 'each step has public events');
  assert.deepEqual([fold, applied, next].map((view) => [view.mode, view.handLimit, view.dealBias]),
    Array(3).fill(['cash-training', 20, 'strong']), 'the views carry the journey\'s setup');
  assert.ok(fold.legal.stateVersion >= 2 && next.legal.stateVersion > fold.legal.stateVersion + 1,
    `the saved versions: the fold's decision ${fold.legal.stateVersion}, the next ${next.legal.stateVersion}`);
  if (opensNext) assert.ok(['hand_start', 'blinds_posted'].every((type) => nextEvents.some((event) => event.type === type)), `hand ${nextHand} starts with its events`);
  return { FOLD_VIEW: fold, APPLIED_VIEW: applied, NEXT_VIEW: next, NEXT_APPLIED_VIEW: nextApplied, EVENTS_OF };
}
// #397 b7: a tournament as the lobby starts one, before its first hand: the setup with the lobby's own defaults
// (shared/game-setup.js normalizeSetup: the fair deal, hints off, an open showdown), the engine's init flags the loop
// makes of it (engineInitFlags), init's reading of those (resolveInitOptions), and the game init builds and saves
// (engine/cli.js cmdInit, engine/game-archive.js initGameDir). `table`: what init draws, fixed here: the AI seats'
// names, the button, the seats' order. #397 b8: the AI seats are LLM players', the host's choice on that form: the
// loop publishes whatever legal action of theirs the engine took (tools/game-loop.js decideWithWatchdog), where the
// lobby's default, the local policy, never takes some of those the cases have (an all-in of a hundred big blinds).
const lobbyTournament = (input, table) => {
  const setup = normalizeSetup({ mode: 'tournament', opponentRuntime: 'llm', ...LOBBY_HOLD, ...input }), { aiCount, participants, hostName = '나' } = setup, args = engineInitFlags(setup);
  const flags = Object.fromEntries(Array.from({ length: args.length / 2 }, (_, i) => [args[2 * i].slice('--'.length), args[2 * i + 1]]));
  const state = createGame({ aiCount, participants, hostName, hints: flags.hints, dealBias: flags['deal-bias'], showdownPolicy: flags['showdown-policy'],
    replayReveal: flags['replay-reveal'], ...resolveInitOptions(flags, { aiCount, participants }), ...table });
  state.config.opponentRuntime = flags['opponent-runtime'];
  assert.deepEqual([state.config.opponentRuntime, state.config.dealBias, state.config.hints], ['llm', 'off', 'off'], 'LLM players, and the lobby\'s defaults');
  return { ...state, sessionToken: 'session-token-383', stateVersion: 1 };
};
// What a host's view says once a hand is over, or the game: nobody's turn, and no decision. (Looked at here, apart
// from the recorded relay, which is given the view and cannot tell.)
const assertNoTurn = (view, what) => assert.deepEqual([view.toAct, view.legal, view.handInProgress], [null, undefined, false], `${what}: no turn, no decision`);
// #397: the views of a timed tournament, as the lobby starts one (levels by minutes of play, engine/hand.js
// :81-95), heads-up with the host on the button: the host's decision that opens hand 1; the view the host's
// fold ends that hand with (APPLIED_VIEW); the start of hand 2, whose level two minutes of play have raised
// and whose big blind is the host's last chip (HAND2_VIEW); and the view after the AI seat calls it: the
// board runs out, the host is out, and the game is over (OVER_VIEW).
// #397 b6: when the case has the loop do these (timedAt, in milliseconds from hand 1's start), and the time
// played by then, which the level's clock goes by: the play clock stands still from a pause until play resumes
// (tools/game-loop.js closePlayClock, openPlayClock), and hand 2 starts as it resumes, the level's minutes played.
const TIMED_LEVEL_MINUTES = 2, TIMED_PAUSED_AT = 121_000, TIMED_RESUMED_AT = 125_000;
const timedPlayMs = (ms) => (ms < TIMED_PAUSED_AT ? ms : ms < TIMED_RESUMED_AT ? TIMED_PAUSED_AT : ms - (TIMED_RESUMED_AT - TIMED_PAUSED_AT));
const TIMED_VIEWS = (() => {
  const { EVENTS_OF, step, shown } = enginePlay(LOBBY_HOLD);
  const rng = mulberry32(383), [{ name }] = generatePersonas(1, { excludeNames: ['나'] });
  let events, { state } = step(startHand(lobbyTournament({ aiCount: 1, stack: 125, levelMinutes: TIMED_LEVEL_MINUTES }, { names: [name], button: 1 }), { rng, playMs: 0 }));
  const fold = shown();
  ({ state } = step(applyAction(state, HOST_ID, 'fold')));
  const applied = shown();
  ({ state, events } = step(startHand(state, { rng, playMs: timedPlayMs(TIMED_RESUMED_AT) })));
  const hand2 = shown(), hand2Events = events;
  step(applyAction(state, legalFor(state).toAct, 'call'));
  const over = shown();
  assert.deepEqual([fold.handNo, fold.legal?.toAct, applied.handNo, applied.handInProgress, applied.legal, hand2.handNo, hand2.level, hand2.legal, over.handNo, over.gameOver],
    [1, HOST_ID, 1, false, undefined, 2, 1, undefined, 2, true], 'the host\'s fold ends hand 1, hand 2 starts a level up, and the AI\'s call ends the game');
  assert.ok(hand2Events.some((event) => event.type === 'level_up'), 'hand 2\'s start raises the level');
  return { FOLD_VIEW: fold, APPLIED_VIEW: applied, HAND2_VIEW: hand2, OVER_VIEW: over, NEXT_VIEW: hand2, NEXT_APPLIED_VIEW: undefined, EVENTS_OF };
})();
// #397 b6: the views of a tournament with a participant, as the engine plays it (levels by hands): the host's
// decision that opens hand 1, which it folds (APPLIED_VIEW: the participant's turn); its decision in hand 2, on an
// all-in that covers it (NEXT_VIEW); the view its call ends that hand with, the host out and the game going on
// (OUT_VIEW); the participant's turn in hand 3 (TURN_VIEW), which the host watches; and the view the AI seat's
// call of its all-in ends the game with, the participant out (OVER_VIEW).
// SAVED: what the relay reads of the game as it takes each: the state the engine saved with it, the roster its init
// wrote (engine/game-archive.js:437-454), and each human seat's view (engine/cli.js:346-355).
const SAVED = new Map();
// #397 b6: a human's turn in a game with a participant has a limit (the room's, at most ten minutes:
// shared/game-setup.js:180-184), and the loop sends its end with the view that opens the decision (tools/
// game-loop.js humanDeadline, publishEnvelope :4759-4763). The limit here, so that each long poll of the loop's is
// as long as a solo game's (waitOnlyForUser :8396-8399).
const ACTION_TIMEOUT_MS = 600_000;
const SPECTATOR_VIEWS = (() => {
  const hostName = '호스트', participant = { playerId: 'h1', name: '민준', participantId: 'part-1' }, [persona] = generatePersonas(1, { excludeNames: [hostName, participant.name] });
  const rng = mulberry32(406), play = enginePlay(LOBBY_HOLD);
  let state = lobbyTournament({ totalSeats: 3, participants: [participant], hostName, actionTimeoutSec: ACTION_TIMEOUT_MS / 1000, stack: 5000, levelEvery: 8 },
    { names: [persona.name], button: 2, seatOrder: [HOST_ID, participant.playerId, persona.playerId] });
  const players = [{ playerId: HOST_ID, name: hostName, kind: 'human' }, { ...participant, kind: 'human' }, { ...persona, kind: 'ai' }]
    .map((row) => ({ ...row, seat: state.seats.findIndex(({ playerId }) => playerId === row.playerId) }));
  const step = (result, by) => {
    ({ state } = play.step(result, by));
    const view = play.shown();
    SAVED.set(view, { state, players, views: { [HOST_ID]: view, [participant.playerId]: viewFor(state, participant.playerId) } });
    return view;
  };
  const deal = () => step(startHand(state, { rng }));
  const act = (playerId, action, amount) => { assert.equal(legalFor(state).toAct, playerId, `the turn is ${playerId}'s`); return step(applyAction(state, playerId, action, amount), { playerId, action, amount }); };
  const allIn = (playerId) => act(playerId, 'raise', legalFor(state).maxRaiseTo);
  const FOLD_VIEW = deal(), APPLIED_VIEW = act(HOST_ID, 'fold');
  act('h1', 'fold'); deal(); act('h1', 'fold');
  const NEXT_VIEW = allIn(persona.playerId), OUT_VIEW = act(HOST_ID, 'call');
  deal();
  const TURN_VIEW = act(persona.playerId, 'call');
  allIn('h1');
  const OVER_VIEW = act(persona.playerId, 'call');
  assert.deepEqual([FOLD_VIEW.legal?.toAct, APPLIED_VIEW.toAct, NEXT_VIEW.legal?.toAct, NEXT_VIEW.legal?.canRaise, NEXT_VIEW.legal?.canCheck], [HOST_ID, 'h1', HOST_ID, false, false], 'whose turn each view shows');
  assert.equal(TURN_VIEW.toAct, 'h1', 'the host watches the participant\'s turn');
  assert.deepEqual([OUT_VIEW, TURN_VIEW, OVER_VIEW].map(({ handNo, handInProgress, gameOver, seats }) => [handNo, handInProgress, gameOver, seats.filter(({ out }) => out).map(({ playerId }) => playerId)]),
    [[2, false, false, [HOST_ID]], [3, true, false, [HOST_ID]], [3, false, true, [HOST_ID, 'h1']]], 'the host goes out of a game that goes on, and then the game ends');
  return { FOLD_VIEW, APPLIED_VIEW, NEXT_VIEW, NEXT_APPLIED_VIEW: OUT_VIEW, OUT_VIEW, TURN_VIEW, OVER_VIEW, EVENTS_OF: play.EVENTS_OF };
})();
// Late in the session: the fold's decision in hand 19 and the recovered one in hand 20, its last.
const LATE_VIEWS = journeyViews(1, { policySeed: 1, strictShapes: false, played: 18 });
assert.deepEqual([LATE_VIEWS.FOLD_VIEW.handNo, LATE_VIEWS.NEXT_VIEW.handNo], [19, 20]);
const JOURNEY_VIEWS = journeyViews(1), FREE_CHECK_VIEWS = journeyViews(3), FREE_CHECK_NEXT_VIEWS = journeyViews(2);
// A raise to face on both decisions (button on seat 4: AI seats act before the host in both hands), each
// shape on the fold's decision and on the recovered next decision.
const RAISE_SETS = [
  ['the least raise on the fold\'s decision, an all-in on the next', journeyViews(4, { raises: { 1: 'least', 2: 'all-in' } })],
  ['an all-in on the fold\'s decision, a raise answered all-in only on the next', journeyViews(4, { raises: { 1: 'all-in', 2: 'short' } })],
  ['a raise answered all-in only on the fold\'s decision, the least raise on the next', journeyViews(4, { raises: { 1: 'short', 2: 'least' } })]];
assert.deepEqual([JOURNEY_VIEWS, FREE_CHECK_VIEWS, FREE_CHECK_NEXT_VIEWS].map(({ FOLD_VIEW, NEXT_VIEW }) => [FOLD_VIEW, NEXT_VIEW].map(({ legal }) => legal.canCheck)),
  [[false, false], [true, false], [false, true]], 'a free check: on neither decision, on the fold\'s, on the next');
assert.deepEqual(RAISE_SETS.map(([, { FOLD_VIEW, NEXT_VIEW }]) => [FOLD_VIEW, NEXT_VIEW].map((view) => view.legal.callAmount > view.blinds[1])),
  [[true, true], [true, true], [true, true]], 'a raise to face on both decisions');
// The views the cases run on: the journey's (button on seat 1), or another set for the length of a case.
let { FOLD_VIEW, APPLIED_VIEW, NEXT_VIEW, NEXT_APPLIED_VIEW } = JOURNEY_VIEWS, FOLD = FOLD_VIEW.legal, NEXT = NEXT_VIEW.legal;
// Every first preflop decision the host can meet in the journey's game, the one it folds in hand 1 and the
// one the table recovers in hand 2: the button on each seat (so the host in each position, the blinds
// included, in each hand), and before the host either calls only or a raise of each shape (the raise as
// the stacks after hand 1 allow it). SHAPES_MET checks the catalogue holds each position against each
// thing it can face.
// The host gets no decision in a hand only when every AI seat folds to its big blind, which it posts once
// in six hands. The journey folds the host's first decision and recovers its next, so the two are in
// hands 1 and 2, or one hand further on past such a walk: in hand 1 (the button on seat 3 puts the host's
// big blind there; the fold's decision is then in hand 2, in the small blind, and the recovered one in
// hand 3, on the button), or in hand 2 (the button on seat 2; the recovered decision is in hand 3, in the
// small blind).
const SHAPE_SETS = [...[0, 1, 2, 3, 4, 5].map((button) => [button, null]), [3, 1], [2, 2]].flatMap(([button, walkIn]) => [null, 'least', 'short', 'all-in'].map((facing) => [
  `the button on seat ${button}${walkIn ? `, hand ${walkIn} won by the host's big blind without a decision` : ''}, ${facing ? `a raise (${facing}) before the host` : 'calls before the host'}`,
  journeyViews(button, { raises: facing ? { 1: facing, 2: facing, 3: facing } : {}, strictShapes: false, walkIn })]));
const decisionShape = (view) => {
  // The host has not acted in the hand yet: its bet is the blind it posted, if any.
  const { legal, blinds: [small, big] } = view, posted = view.seats.find(({ playerId }) => playerId === HOST_ID).bet;
  const position = posted === big ? 'big blind' : posted === small ? 'small blind' : 'no blind';
  const facing = legal.canCheck ? 'a free check' : !legal.canRaise ? 'an all-in covering the host'
    : legal.minRaiseTo > legal.maxRaiseTo ? 'a raise answered all-in only' : legal.callAmount + posted > big ? 'a raise' : 'the blind to call';
  return `${position}, ${facing}`;
};
const SHAPES_MET = new Set(SHAPE_SETS.flatMap(([, { FOLD_VIEW, NEXT_VIEW }]) => [FOLD_VIEW, NEXT_VIEW].map(decisionShape)));
assert.deepEqual([...SHAPES_MET].sort(), ['big blind', 'small blind', 'no blind'].flatMap((position) => [
  ...(position === 'big blind' ? ['a free check'] : ['the blind to call']), 'a raise', 'a raise answered all-in only', 'an all-in covering the host']
  .map((facing) => `${position}, ${facing}`)).sort(), 'every position meets every thing it can face');
// Past a walk, the two decisions' hands and the host's positions in them, each decision against everything
// that position can face (with the button on seat 2 the host acts first in hand 1: only the blind before it).
const FACINGS = ['the blind to call', 'a raise', 'a raise answered all-in only', 'an all-in covering the host'];
assert.deepEqual(SHAPE_SETS.filter(([, { NEXT_VIEW }]) => NEXT_VIEW.handNo === 3)
  .map(([, { FOLD_VIEW, NEXT_VIEW }]) => `hands ${FOLD_VIEW.handNo} and ${NEXT_VIEW.handNo}: ${decisionShape(FOLD_VIEW)}; ${decisionShape(NEXT_VIEW)}`).sort(),
  [...FACINGS.map((facing) => `hands 2 and 3: small blind, ${facing}; no blind, ${facing}`),
    ...FACINGS.map((facing) => `hands 1 and 3: no blind, the blind to call; small blind, ${facing}`)].sort(),
  'past a walk in hand 1 or hand 2, each decision meets each thing its position can face');
// The decisions the lobby's own policy brings the host to. A decision's shape is what the host's view of
// the table shows: the host's position, each other seat by its state (folded, all-in, its bet: none, the
// small blind, the big blind, the most bet, or less than the most), and what the host can raise. A sweep
// of 1000 policy seeds, the button on each seat (journeyViews with policySeed; the sweep itself is in the
// review notes), found 33 shapes of the fold's decision and 34 of the recovered one, among them a raise
// with flat callers, a 3-bet, limpers, and an all-in the host cannot raise over; POLICY_RUNS is the runs
// that first met each, and POLICY_SHAPES each shape, marked f where a fold's decision has it and n where
// a recovered one does.
const tableShape = (view) => {
  const [small, big] = view.blinds, most = Math.max(...view.seats.map(({ bet }) => bet));
  const host = view.seats.find(({ playerId }) => playerId === HOST_ID);
  const state = (seat) => (seat.folded ? 'folded' : seat.allIn ? 'all-in' : seat.bet === 0 ? '0' : seat.bet === small ? 'sb'
    : seat.bet === big ? 'bb' : seat.bet === most ? 'max' : 'below-max');
  const position = host.bet === big ? 'BB' : host.bet === small ? 'SB' : 'none';
  return `${position} | ${view.seats.filter(({ playerId }) => playerId !== HOST_ID).map(state).sort().join(',')} | canRaise=${view.legal.canRaise} short=${view.legal.minRaiseTo > view.legal.maxRaiseTo}`;
};
const POLICY_RUNS = [[0, 1], [1, 1], [2, 1], [3, 1], [4, 1], [5, 1], [3, 2], [4, 2], [5, 2], [0, 3], [3, 4], [1, 5], [2, 5], [3, 5], [3, 7], [2, 8], [4, 8], [0, 10], [5, 10], [0, 11], [2, 12], [3, 12], [4, 12], [5, 12], [3, 13], [0, 16], [3, 17], [4, 17], [4, 18], [1, 22], [5, 23], [2, 36], [4, 37], [4, 46], [3, 47], [3, 48], [4, 52], [0, 60], [4, 60], [2, 76], [2, 79], [5, 79], [5, 106], [2, 113], [3, 113], [4, 113], [5, 126], [3, 136], [4, 163], [5, 169], [0, 171], [3, 188], [4, 241], [2, 244], [4, 311], [0, 371], [3, 410], [2, 419], [5, 851], [5, 900]];
const POLICY_SHAPES = [
  ["fn", "BB | all-in,below-max,below-max,folded,folded | canRaise=false short=true"],
  ["fn", "BB | bb,bb,bb,folded,folded | canRaise=true short=false"],
  ["fn", "BB | bb,bb,folded,folded,folded | canRaise=true short=false"],
  ["fn", "BB | bb,folded,folded,folded,folded | canRaise=true short=false"],
  ["fn", "BB | bb,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "BB | below-max,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "BB | folded,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "BB | folded,folded,folded,max,max | canRaise=true short=false"],
  ["fn", "BB | folded,folded,max,max,max | canRaise=true short=false"],
  ["n", "BB | folded,max,max,max,max | canRaise=true short=false"],
  ["f", "SB | bb,bb,bb,bb,folded | canRaise=true short=false"],
  ["fn", "SB | bb,bb,bb,folded,folded | canRaise=true short=false"],
  ["fn", "SB | bb,bb,folded,folded,folded | canRaise=true short=false"],
  ["fn", "SB | bb,below-max,folded,folded,max | canRaise=true short=false"],
  ["fn", "SB | bb,folded,folded,folded,folded | canRaise=true short=false"],
  ["fn", "SB | bb,folded,folded,folded,max | canRaise=true short=false"],
  ["fn", "SB | bb,folded,folded,max,max | canRaise=true short=false"],
  ["fn", "SB | bb,folded,max,max,max | canRaise=true short=false"],
  ["fn", "none | 0,0,0,bb,sb | canRaise=true short=false"],
  ["fn", "none | 0,0,bb,bb,sb | canRaise=true short=false"],
  ["fn", "none | 0,0,bb,folded,sb | canRaise=true short=false"],
  ["fn", "none | 0,0,bb,max,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,bb,bb,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,bb,folded,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,below-max,max,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,folded,folded,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,folded,max,sb | canRaise=true short=false"],
  ["fn", "none | 0,bb,max,max,sb | canRaise=true short=false"],
  ["n", "none | all-in,bb,below-max,below-max,sb | canRaise=false short=true"],
  ["fn", "none | bb,bb,bb,folded,sb | canRaise=true short=false"],
  ["fn", "none | bb,bb,folded,folded,sb | canRaise=true short=false"],
  ["fn", "none | bb,below-max,folded,max,sb | canRaise=true short=false"],
  ["fn", "none | bb,folded,folded,folded,sb | canRaise=true short=false"],
  ["fn", "none | bb,folded,folded,max,sb | canRaise=true short=false"],
  ["fn", "none | bb,folded,max,max,sb | canRaise=true short=false"],
];
const POLICY_SETS = POLICY_RUNS.map(([button, seed]) => [`the button on seat ${button}, the lobby's policy (seed ${seed})`,
  journeyViews(button, { policySeed: seed, strictShapes: false })]);
assert.deepEqual(['f', 'n'].map((mark) => [...new Set(POLICY_SETS.map(([, views]) => tableShape(mark === 'f' ? views.FOLD_VIEW : views.NEXT_VIEW)))].sort()),
  ['f', 'n'].map((mark) => POLICY_SHAPES.filter(([marks]) => marks.includes(mark)).map(([, shape]) => shape)),
  'the policy runs meet each shape the sweep found, on the fold\'s decision and on the recovered one');
const EVENTS_OF = new Map([JOURNEY_VIEWS, FREE_CHECK_VIEWS, FREE_CHECK_NEXT_VIEWS, ...RAISE_SETS.map(([, views]) => views), ...SHAPE_SETS.map(([, views]) => views),
  ...POLICY_SETS.map(([, views]) => views), TIMED_VIEWS, SPECTATOR_VIEWS, LATE_VIEWS].flatMap((views) => [...views.EVENTS_OF]));
// The drive's clicks of fold on the fold's decision: two when the first arms it.
const driveClicks = () => (FOLD.canCheck ? ['btn-fold', 'btn-fold'] : ['btn-fold']);
async function withViews(views, run) {
  const use = (set) => { ({ FOLD_VIEW, APPLIED_VIEW, NEXT_VIEW, NEXT_APPLIED_VIEW } = set); FOLD = FOLD_VIEW.legal; NEXT = NEXT_VIEW.legal; };
  use(views);
  try { return await run(); } finally { use(JOURNEY_VIEWS); }
}
// #397: each case's relay is the real relay, recorded (test/helpers/relay-oracle.mjs): every relay output a
// case hands the table (a frame, a 'hint-clear', a heartbeat, the records of an attach, the answer to a
// snapshot or status read and to an action) is what server/server.js wrote for the history of inputs the
// case has given it so far, in the solo lobby game's store (the journey's session token, hints off,
// control protocol 1), or in that of a game with a participant, whose saves are inputs too (SAVED). The inputs are the loop's (its publications, its waits, the gate it opens) and the
// actions and reads that reach the relay; what stays a model is when they happen and when the outputs
// reach the table, and the app server's own refusals (appRefusal). One recording oracle serves the file:
// a history two cases share is recorded once.
let RELAY_ORACLE = null;
// #397 b1: the frames the relay's replay history keeps of `frames` (each `{ revision, record }`, in order),
// computed apart from the relay: it keeps the newest entries `{ revision, at, payload }` whose JSON fits
// HISTORY_BUDGET_BYTES, 1 MiB, and always the newest (server/server.js:60, trimHistoryBudget :357-364,
// :1617). `at` is an ISO time, 24 characters; the payload is the frame's data less the hint the relay adds
// when it writes it (sendCommitted). (`kept`: the frame as the relay writes it to the host from that history. #397
// b6: while the host watches as a spectator it wrote something else, the snapshot `record`: rec.publish.)
const HISTORY_BUDGET_BYTES = 1024 * 1024;
function heldFrames(frames) {
  const sizes = frames.map(({ revision, kept }) => {
    const { hint, ...payload } = frameData(kept);
    assert.equal(hint, null, 'a frame of a game with hints off');
    return Buffer.byteLength(JSON.stringify({ revision, at: '2000-01-01T00:00:00.000Z', payload }));
  });
  // The JSON of the kept entries: theirs, a comma between two, and the brackets.
  const bytes = (from) => sizes.slice(from).reduce((sum, size) => sum + size, 0) + Math.max(sizes.length - from - 1, 0) + 2;
  let from = 0;
  while (frames.length - from > 1 && bytes(from) > HISTORY_BUDGET_BYTES) from += 1;
  return { held: frames.slice(from), bytes: bytes(from), withOneMore: from > 0 ? bytes(from - 1) : null };
}
const relayOracle = () => (RELAY_ORACLE ??= createRelayOracle({ token: 'session-token-383', label: 'lobby-engine-fault relay' }));
// The loop's hold of a hand its step ended (tools/game-loop.js publishEnvelope :4739-4751), from `startAt`: the
// seconds the game's setup gives a result, and its pace's step for each street that step ran out (HAND_OVER).
const resultHoldOf = (view, startAt) => {
  const events = EVENTS_OF.get(view), { pace, resultHoldSec } = HAND_OVER.get(view), { runoutStepMs } = PACE_PRESETS[pace];
  const runoutStreets = events.some(({ type }) => type === 'showdown' || type === 'pot_award') ? events.filter(({ type }) => type === 'street').length : 0;
  return { handNo: view.handNo, startAt, until: new Date(Date.parse(startAt) + resultHoldSec * 1000 + runoutStreets * runoutStepMs).toISOString(), runoutStepMs, runoutStreets };
};
// The loop's long poll of the relay for the host's action (tools/game-loop.js waitMs :1101, waitOnlyForUser
// :8395; with no turn deadline in a solo game it is always this long), and its drain's, which waits for nothing.
const LOOP_WAIT_MS = 60000, DRAIN_WAIT_MS = 0;
// #397 b7: what the relay's host snapshot is to be at each node of the recorded histories, worked out apart from the
// relay (`snapshotNow`, below), and whether the host watches there; and the nodes whose answers have been looked at.
const HELD_AT = new WeakMap(), LOOKED_AT = { snapshot: new WeakSet(), status: new WeakSet() };
// The time of a history's first publication; each later one comes a second after the one before it, a new hand's once
// the result of the last has been shown, unless the case says when.
const FIRST_PUBLICATION_AT = Date.parse('2026-12-15T00:00:42.000Z'), PUBLICATIONS_APART_MS = 1000;
function relayRecording(oracle = relayOracle()) {
  let node = oracle.root, publishId = 0, revision = 0, view;
  // The loop's control (tools/session-control.js): its play state, whether the pause it is in has drained
  // the host's decision, and whether that pause is a resumed session's (restart, below).
  let gate = 'playing', drained = false, recovering = false;
  // The actions the loop took (its wait's answers), by decision; the decisions it waits on with no action
  // yet (a long poll parked at the relay); and the request the relay last accepted for each decision.
  const taken = new Map(), parked = new Set(), accepted = new Map();
  // #397 b3: each decision the loop published again at a newer saved version: from which revision, its view.
  const resynced = new Map();
  // The finished hands whose coach note the loop has published, and whether its session is a resumed one.
  const coached = new Set();
  let resumed = false;
  // Every record the case has met the recorded relay write.
  const records = new Set(), heartbeats = new Set();
  // #397 b1: the frames the relay committed, and every record it wrote to its host streams, in the order it
  // wrote them (a frame, a 'hint-clear').
  const frames = [], writes = [];
  let entropy = 0;
  // #397 b5: the control file's replacement the relay has met and the loop's write has not finished (`unreadable`).
  let replacing = false;
  // What the relay holds of the last view it took beside it: the hold of its result, and the level's clock; what
  // the engine saved with that view (SAVED), and the table's log, of every publication.
  let hold = null, clock = null, saved, log = [];
  // #397 b7: and the end of the turn it opened, and the coach's notes.
  let ends = null, notes = [];
  // #397 b7: when the loop last published, and whether a pause, or the loop's failure, has ended its wait of the
  // result it holds (tools/game-loop.js pause :8426; a resumed loop has none to wait for).
  let publishedAt = null, cut = false;
  // #397 b3: an op the recording fails leaves the history, and what is kept of it here, where they were: each
  // method below asks for the op first and notes what it changes after. #397 b4: so does one whose output is
  // not what the loop goes on from: `check` sees it first.
  const step = (op, check = () => {}) => {
    assert.ok(!replacing || op.type === 'gate', 'the loop\'s write of the control file that replaces it comes next');
    const next = oracle.child(node, op), output = oracle.output(next);
    check(output);
    // (What a snapshot holds changes only with a publication: `publish` says what.)
    if (!HELD_AT.has(next)) HELD_AT.set(next, HELD_AT.get(node));
    node = next;
    for (const record of output.records) { records.add(record); writes.push(record); }
    return output;
  };
  // Whether `at` is `node` or one of its ancestors.
  const before = (at, later) => { for (let walk = later; walk; walk = walk.parent) if (walk === at) return true; return false; };
  const respond = (exchange, answer, kind, at = node) => {
    assert.ok(exchange && typeof exchange === 'object', 'a relay answer is bound to the request it answers');
    // A read is answered where the relay stood when it read it: once the request had arrived, and not later
    // than now.
    if (exchange.arrivedAt !== undefined) {
      assert.ok(before(exchange.arrivedAt, at) && before(at, node), `the relay answered ${exchange.endpoint} where it stood after the request arrived`);
    }
    exchange.forwarded = true;
    return issue('relay', exchange, { kind, status: answer.status, contentType: answer.contentType, text: answer.text });
  };
  // #397 b4: the loop's write of the control file, as the recording made it: each moves its revision by one.
  let controlRevision = 0;
  const controlled = ({ control }, playState, moves = 1) => assert.deepEqual(pick(control, ['playState', 'controlRevision']),
    { playState, controlRevision: controlRevision + moves }, 'the control file as the loop\'s writes leave it');
  const setGate = (state, patch) => {
    step({ type: 'gate', state, ...(patch ? { patch } : {}) }, (output) => controlled(output, state));
    gate = state; controlRevision += 1; replacing = false;
  };
  // What a wait of the loop's on `decisionId` gave it: the action the relay holds for the decision, with what
  // the table sent in it (`request`; server/action-receipts.js deliver), or null with the timeout, exactly
  // (server/server.js attachWait).
  const carried = (decisionId, { status, text }, request = accepted.get(decisionId)) => {
    const answer = JSON.parse(text);
    assert.equal(status, 200);
    if (answer.timeout !== undefined) { assert.deepEqual(answer, { timeout: true }, 'a wait that ran out says so, and nothing else'); return null; }
    const { requestId, action, amount, note } = request;
    assert.deepEqual(answer, { gameEpoch: GAME_EPOCH, decisionId, requestId, action, ...(amount === undefined ? {} : { amount }),
      digest: createHash('sha256').update(JSON.stringify({ action, amount: amount ?? null })).digest('hex'), ...(note ? { note } : {}) },
      'the relay hands the loop the action the table sent, and no other');
    return answer;
  };
  // The loop publishes the view it holds again, with no event (tools/publish.js buildBody, --view-only).
  const republish = (levelClock) => rec.publish(view, { levelClock });
  // #397 b7: the human's turn the view the relay holds has opened: the host's, or, in a game with a participant,
  // whichever human seat's it is (engine/cli.js stepEnvelope's `next`, of kind 'user'). Null: none.
  const openTurn = () => {
    const legal = saved === undefined ? view?.legal : legalFor(saved.state);
    return legal?.toAct && (saved === undefined || Object.hasOwn(saved.views, legal.toAct)) ? legal : null;
  };
  // What the host is read as a snapshot now (server/server.js publicSnapshot), each key of it and no other, in
  // order: while the host watches, the engine's own projection for a spectator; else its seat's, with no hint, no
  // training and no replay of a hand, none of which a case publishes.
  const snapshotNow = () => (watches(view, saved)
    ? { revision, view: spectatorView(saved.state), viewerRole: 'spectator', log, turnDeadline: ends, resultHold: hold, ...(clock === null ? {} : { levelClock: clock }) }
    : { revision, view: view ?? null, hint: null, log, coach: notes, training: [], trainingAnnotations: [], turnDeadline: ends, resultHold: hold,
      ...(clock === null ? {} : { levelClock: clock }), viewerRole: view === undefined ? 'unavailable' : view.gameOver ? 'finished' : 'player', handReplays: [] });
  // The relay's answer to a read of the host's where its history stood at `at`: the snapshot it is to give there,
  // whole; and no action status to a host who watches (server/server.js :1787).
  const readAt = (type, at) => {
    const answer = oracle.read(at, { type });
    if (!LOOKED_AT[type].has(at)) {
      const held = HELD_AT.get(at) ?? { watching: false, text: JSON.stringify({ revision: 0, view: null, hint: null, log: [], coach: [], training: [], trainingAnnotations: [], turnDeadline: null, resultHold: null, viewerRole: 'unavailable', handReplays: [] }) };
      if (type === 'snapshot') assert.deepEqual(pick(answer, ['status', 'text']), { status: 200, text: held.text }, 'the relay\'s snapshot');
      else if (held.watching) assert.deepEqual(pick(answer, ['status', 'text']), { status: 403, text: '{"ok":false,"code":"SPECTATOR_READ_ONLY"}' }, 'the relay gives a host who watches no status of an action');
      else assert.equal(answer.status, 200, 'the relay gives the host the status of its action');
      LOOKED_AT[type].add(at);
    }
    return answer;
  };
  // An action reaching the relay from `seat`'s page, as the app server forwards it (`body`): what the relay answered
  // and wrote, and the loop's parked poll, which an accepted action answers.
  const reaches = (seat, request, body) => {
    let action = null;
    // #397 b8: the relay writes the host's stream one record as it accepts an action, whichever seat's: the decision
    // it held open closes (server/server.js handleAction :1694, clearHintClients); and none as it refuses one.
    const closes = `event: hint-clear\ndata: ${JSON.stringify({ gameEpoch: GAME_EPOCH, decisionId: openTurn()?.decisionId ?? null })}`;
    const output = step({ type: 'action', seat, decisionId: request.decisionId ?? null, body }, ({ answer, records: written, waitAnswer }) => {
      assert.deepEqual(written, answer.status === 200 ? [closes] : [], `what the relay writes as it ${answer.status === 200 ? 'accepts' : 'refuses'} an action`);
      if (!waitAnswer) return;
      action = carried(request.decisionId, waitAnswer, request);
      assert.ok(action !== null, 'the accepted action answers the parked poll');
    });
    if (output.answer.status === 200) accepted.set(request.decisionId, request);
    if (action !== null) { parked.delete(request.decisionId); taken.set(request.decisionId, action); }
    return output;
  };
  // Whether the host watches `shown` as a spectator: its seat out of a game that goes on (shared/viewer-access.js
  // viewerRole; `game`: what the engine saved with it, none in a solo game).
  const watches = (shown, game) => game !== undefined && !shown.gameOver && shown.seats.find(({ playerId }) => playerId === HOST_ID).out;
  const rec = {
    get node() { return node; },
    // The next of the case's own random bytes' seeds: one counter for every page on this relay.
    nextEntropy: () => (entropy += 1),
    get revision() { return revision; },
    // The view the relay holds (the last the loop published), and its decision.
    get view() { return view; },
    get decisionId() { return view?.legal?.decisionId ?? null; },
    // The human's turn it holds open (its decision, and whose), or null.
    get turn() { return openTurn(); },
    // The view of `decisionId` the loop published again at a newer saved version, at revision `at` or later.
    resyncedView(decisionId, at) { const again = resynced.get(decisionId); return again && at >= again.revision ? again.view : null; },
    wrote: (record) => records.has(record),
    // The records the relay wrote to its host streams after the first `count` (`writeCount` of them so far).
    get writeCount() { return writes.length; },
    writesSince: (count) => writes.slice(count),
    isHeartbeat: (record) => heartbeats.has(record),
    // The frames the relay committed, and those its history keeps (heldFrames).
    get frames() { return frames.slice(); },
    held: () => heldFrames(frames),
    // The relay's action status now, as the case reads it (no request of the table's).
    receipt: () => JSON.parse(readAt('status', node).text),
    // The relay's host snapshot now, as the case reads it.
    current: () => JSON.parse(readAt('snapshot', node).text),
    // Whether the loop took an action of `decisionId`.
    took: (decisionId) => taken.has(decisionId),
    // The loop publishes `next` (the engine's view, with the public events of the step that produced it;
    // or, when it is the view the loop published last, again with none: a view-only republication), or
    // with no view, a side publication, `coach` here: tools/publish.js buildBody). With `applied`, it has
    // applied the action of that decision it took: the publication carries its acknowledgement, consumed
    // (tools/game-loop.js:8675, userActionAck). With `rejected` ({ decisionId, reason }), the engine
    // refused the action of that decision it took, and the loop publishes the decision again, not view-only,
    // with the acknowledgement rejected (republishAfterRejectedUserAction, :8592-8599). `levelClock` is the
    // loop's own (buildBody), and `messages` its narrations, codes with their params (:8598, :8639, :10146;
    // buildBody). #397 b2: a view whose step ended a hand (HAND_OVER) goes out with the hold of its result,
    // which starts `at` the publication (resultHoldOf). #397 b7: `at` is the publication's time, also of the clock it
    // carries and of the turn it opens: none comes before the one before it, and a new hand starts once the loop has
    // held the result of the last (:10136), which nothing ends sooner here but a pause (`cut`). #397 b8: `abridged`:
    // this publication follows the last with the engine's steps between them left out, which the loop publishes too:
    // the #383 cases and runs go so from the host's fold to its next decision, as they did before the recording.
    // #397 b1: the body as the loop's publisher builds it (buildBody's fields, in its order; the engine's step names the view in `views` as well, engine/cli.js:346-355),
    // and only what it sends: a publication with no view is a side one (`coach` here; checkEnvelope,
    // tools/publish.js:219-229), and a narration comes with a view. The frame the relay committed for it.
    publish(next, { messages, applied, rejected, levelClock, coach, abridged = false, at: when = levelClock?.at } = {}) {
      assert.ok(next !== undefined || coach !== undefined, 'a publication carries a view or a side publication');
      assert.ok(messages === undefined || next !== undefined, 'the loop narrates with a view');
      // #397 b5: each view of a timed level (a tournament whose levels go by no count of hands: engine/hand.js:287)
      // goes out with its clock, until the game is over (levelClockFlagFor).
      assert.ok(next === undefined || next.mode === 'cash-training' || next.levelEvery !== null || levelClock !== undefined || next.gameOver === true, 'a timed level\'s view carries its clock');
      const body = { publishId: publishId + 1 }, viewOnly = next !== undefined && next === view && rejected === undefined;
      const earliest = publishedAt === null ? -Infinity : next !== undefined && next.handNo > view.handNo && hold !== null && !cut ? Math.max(publishedAt, Date.parse(hold.until)) : publishedAt;
      const time = when === undefined ? Math.max(publishedAt === null ? FIRST_PUBLICATION_AT : publishedAt + PUBLICATIONS_APART_MS, earliest) : Date.parse(when), at = new Date(time).toISOString();
      if (time < earliest) assert.fail(`the loop publishes at ${new Date(earliest).toISOString()} or later, not at ${at}`);
      // #397 b4: in a game with no turn deadline (tools/session-manager.js actionTimeoutMsFor) an open decision
      // of the host's ends only with the host's action, which the loop took and acknowledges: an empty wait is
      // followed by the next (tools/game-loop.js handleUserTurn :8618-8629, userActionAck :8675). (In a game with
      // one, no case here lets a turn run out.) #397 b7: and a participant's, with the participant's.
      const open = openTurn();
      if (next !== undefined && next !== view && open !== null) {
        assert.equal(applied ?? rejected?.decisionId, open.decisionId, `the loop leaves the decision ${open.decisionId} of ${open.toAct} only with that seat's action`);
      }
      // #397 b6: in a game with a participant, the engine's step has saved its state, and the publication has each
      // human seat's view, and the end of the turn where it is a human's. No case publishes such a view twice, or
      // has in such a game a publication with no view or a timed level: what the relay then keeps or says of the
      // turn's end, and of the clock to a spectator, is not worked out here.
      const game = SAVED.get(next);
      // #397 b7: the loop publishes what each of the engine's steps saved, the AI seats' too (runAtomicStepPublish).
      if (next !== undefined && view !== undefined && next !== view && rejected === undefined && !abridged) {
        const { steps, at: place } = STEP_OF.get(next);
        assert.ok(place > 0 && steps[place - 1].view === view, 'the loop publishes the engine\'s next step, none left out');
      }
      assert.ok(next === undefined ? saved === undefined : game === undefined || !viewOnly && levelClock === undefined, 'a game with a participant publishes each view once, with no side publication and no level\'s clock');
      if (next !== undefined) { body.view = next; body.views = game?.views ?? { [HOST_ID]: next }; }
      const turn = game === undefined ? null : legalFor(game.state);
      if (turn?.toAct && Object.hasOwn(game.views, turn.toAct)) body.turnDeadline = { decisionId: turn.decisionId, at: new Date(time + ACTION_TIMEOUT_MS).toISOString() };
      if (HAND_OVER.has(next) && !viewOnly) body.resultHold = resultHoldOf(next, at);
      if (levelClock !== undefined) { body.levelClock = levelClock; if (levelClock.at !== undefined) assert.equal(levelClock.at, at, 'the clock is of the publication\'s time'); }
      if (viewOnly) body.viewOnly = true;
      for (const [decided, phase, reason] of [[applied, 'consumed', 'ACTION_APPLIED'], [rejected?.decisionId, 'rejected', rejected?.reason]]) {
        if (decided === undefined) continue;
        assert.ok(taken.has(decided), `the loop took the action of ${decided} it acknowledges`);
        const { gameEpoch, decisionId, requestId, digest } = taken.get(decided);
        body.actionAck = { gameEpoch, decisionId, requestId, digest, phase, reason };
      }
      // #397 b3: a VERSION_MISMATCH is the engine's state saved since the view the host acted on: what the loop
      // reads and publishes again is the same decision at another saved version.
      if (rejected?.reason === 'VERSION_MISMATCH') {
        assert.equal(next.legal.decisionId, rejected.decisionId, 'the refused action\'s decision is still open');
        assert.notEqual(next.legal.stateVersion, view.legal.stateVersion, 'and its state was saved since');
      }
      if (next !== undefined && next !== view && EVENTS_OF.get(next)?.length) body.events = EVENTS_OF.get(next);
      if (messages !== undefined) {
        assert.ok(messages.every((row) => row.type === 'narration' && typeof row.code === 'string' && row.params !== null && typeof row.params === 'object'),
          'a narration the loop sends: a code with its params');
        body.messages = messages;
      }
      if (coach !== undefined) {
        // #397 b2: a hand is coached once it is over, and its note is published once (tools/coach-control.js
        // reserve :1059-1060, the hand's seal). #397 b5: the notes here are proved with the hand's first
        // generation (sideNote), which a resumed session's coach does not give a hand it reserves again.
        assert.equal(resumed, false, 'a first-generation note comes before the loop fails');
        for (const { handNo } of coach) {
          assert.ok((handNo < view.handNo || handNo === view.handNo && !view.handInProgress) && !coached.has(handNo), `a finished hand's note, published once: hand ${handNo} in hand ${view.handNo}`);
        }
        body.coach = coach;
      }
      // #397 b5: the frame the relay makes of it for the host, each key of it and no other (server/server.js
      // :1496-1523 and sendCommitted): the view; the hold the publication brings, or the one the relay still
      // holds of the same ended hand; the clock with a view, or null where the last view had one and this has none,
      // and no such key in a game with no timed level; the end of a human's turn, in a game that has one; what else
      // the publication carries; and the hint, none here. Not among them: the acknowledgement.
      const held = next === undefined ? hold : body.resultHold ?? (hold?.handNo === next.handNo && next.handInProgress === false ? hold : null);
      const ticking = next === undefined ? clock : levelClock ?? null;
      const ending = body.turnDeadline ?? null;
      const { events } = body, frameOfIt = { ...(next === undefined ? {} : { view: next }), ...(ending === null ? {} : { turnDeadline: ending }), ...(held === null ? {} : { resultHold: held }),
        ...(next !== undefined && (ticking !== null || clock !== null) ? { levelClock: ticking } : {}),
        ...(events ? { events } : {}), ...(messages?.length ? { messages } : {}), ...(coach ? { coach } : {}), hint: null };
      if (game !== undefined) step({ type: 'save', state: game.state, players: game.players }, ({ records: written }) => assert.deepEqual(written, [], 'the relay writes nothing of what the engine saves'));
      // #397 b6: while the host watches as a spectator, the relay writes, in place of that frame (which it keeps in
      // its history), the snapshot of what a spectator sees at each new revision (sendCommitted :1273-1278,
      // publicSnapshot :984-990): the engine's own projection of it, the log, the turn's end and the hold.
      const logged = [...log, ...(events ?? []), ...(messages ?? [])], kept = `id: ${revision + 1}\ndata: ${JSON.stringify(frameOfIt)}`;
      const wrote = !watches(next, game) ? kept : `id: ${revision + 1}\ndata: ${JSON.stringify({ snapshot: { revision: revision + 1, view: spectatorView(game.state),
        viewerRole: 'spectator', log: logged, turnDeadline: ending, resultHold: held } })}`;
      const { records: [record] } = step({ type: 'publish', body: JSON.stringify(body) }, ({ answer, records: written }) => {
        assert.deepEqual({ status: answer.status, body: JSON.parse(answer.text) }, { status: 200, body: { ok: true, revision: revision + 1, applied: true } }, 'the relay commits the loop\'s publication');
        assert.deepEqual(written, [wrote], 'the relay wrote the publication\'s frame, and nothing else');
      });
      if (body.resultHold !== undefined) cut = false;
      hold = held; clock = ticking; log = logged; publishedAt = time;
      revision += 1; publishId = body.publishId;
      if (next !== undefined) { view = next; saved = game; ends = ending; }
      if (coach !== undefined) notes = [...notes, ...coach].sort((a, b) => a.handNo - b.handNo);
      HELD_AT.set(node, { watching: watches(view, saved), text: JSON.stringify(snapshotNow()) });
      // A rejected action leaves the decision open: the loop waits on it again.
      if (rejected !== undefined) taken.delete(rejected.decisionId);
      if (rejected?.reason === 'VERSION_MISMATCH') resynced.set(rejected.decisionId, { revision, view });
      for (const { handNo } of coach ?? []) coached.add(handNo);
      const frame = { revision, record, kept, viewOnly };
      frames.push(frame);
      return frame;
    },
    // The loop's control writes, each with the loop's own patch and in the loop's own order. #397 b2: a pause
    // closes the gate ('pausing', tools/game-loop.js pause :8422), then its barrier (pauseBarrier
    // :8526-8578) drains the host's open decision (drain) and writes 'paused' (:8562); play resumes
    // ('playing', resumePlay :8441). A resumed session starts in such a pause (restart).
    get playState() { return gate; },
    pausing() {
      assert.equal(gate, 'playing', 'a pause closes the gate of a game in play');
      setGate('pausing', { pauseIntent: true });
      drained = false; recovering = false; cut = true;
    },
    // The barrier's wait on the host's open decision, which gives it no time: whether it took an action.
    drain() {
      assert.ok(gate === 'pausing' && !drained, 'the barrier drains the decision once, the gate closed');
      const { decisionId } = rec;
      let action = null;
      if (decisionId !== null) step({ type: 'wait', decisionId, timeoutMs: DRAIN_WAIT_MS }, ({ answer }) => { action = carried(decisionId, answer); });
      drained = true;
      if (action !== null) taken.set(decisionId, action);
      return action !== null;
    },
    paused() {
      assert.ok(gate === 'pausing' && (drained || rec.decisionId === null), 'the barrier writes paused once it has drained the decision');
      setGate('paused');
    },
    // Play resumes: the gate opens, and the loop publishes the view it holds again, view-only: resumePlay
    // (:8444), then the barrier it lets go (:8575), and in a resumed session its run's entry (:10054), which
    // then goes on to the loop's long poll. The entry does so also when the barrier drained a fold that ended
    // the hand: the engine state it looks at for a hand in play is the one it read before the barrier (:10011,
    // :10053). The frames of those publications. In a timed game each brings the level's clock (`levelClocks`).
    resumePlay(levelClocks = []) {
      assert.equal(gate, 'paused', 'play resumes from a pause');
      setGate('playing', { pauseIntent: false, closedDecisionId: null });
      return Array.from({ length: recovering ? 3 : 2 }, (_, i) => republish(levelClocks[i]));
    },
    // The control file as readActionGatePaused finds it while the loop replaces it (the descriptor the
    // relay opened has no link left, its contents valid: tools/session-control.js:19-20, so the read is
    // unavailable, :40-46), until that write has put the new one in its place.
    // #397 b5: that is the loop's next write of it, which follows (setGate).
    unreadable() { step({ type: 'unreadable' }); replacing = true; },
    // The loop in play waits on `decisionId`, with its long poll: the relay answers it at once with an action
    // it holds for the decision; otherwise the poll is parked until an action arrives (server/server.js
    // attachWait, deliverSlot). A poll that runs out is followed by the next, the same to the relay: none
    // runs out here.
    wait(decisionId) {
      if (parked.has(decisionId) || taken.has(decisionId)) return;
      assert.equal(gate, 'playing', 'the loop polls the relay only in play');
      let action = null;
      step({ type: 'wait', decisionId, timeoutMs: LOOP_WAIT_MS }, ({ answer }) => {
        if (answer === null) return;
        action = carried(decisionId, answer);
        assert.ok(action !== null, 'a long poll the relay answers at once carries an action');
      });
      if (action === null) parked.add(decisionId);
      else taken.set(decisionId, action);
    },
    // The failed loop's relay replaced by the resumed session's, on the same store: what it restores (the
    // receipt, the revision, the frames) is what the old relay held. #397 b1: the failed loop's own state
    // (the actions it took, its waits) goes with it: the resumed loop takes what the relay holds again
    // (server/action-receipts.js deliver hands a delivered action over once more). #397 b2: the resumed
    // session starts in a pause (tools/session-manager.js recoverPaused, startPaused): its gate is closed
    // ('pausing') before its relay starts, and once more by the manager's pause (#397 b4: two writes of the
    // control file), and its loop publishes the engine's view again, view-only
    // (tools/game-loop.js:10025-10032), then drains (drain) and pauses (paused), until play resumes. The frame
    // of that publication.
    restart() {
      assert.equal(parked.size, 0, 'no wait of the failed loop is parked');
      const restored = ({ status, backlog }) => ({ backlog, status: { ...status, text: undefined }, receipt: { ...JSON.parse(status.text), paused: undefined } });
      step({ type: 'restart' }, (output) => {
        // #397 b5: each of the two writes, and the replacement relay's own answer between them.
        controlled(output.started, 'pausing');
        assert.equal(JSON.parse(output.started.status.text).paused, true, 'the resumed session\'s relay starts with its gate closed');
        controlled(output, 'pausing', 2);
        assert.deepEqual(restored(output.after), restored(output.before), 'the relay restarted on the same store restores its receipt, revision and history');
        assert.equal(JSON.parse(output.after.status.text).paused, true, 'and the manager\'s pause keeps it closed');
      });
      controlRevision += 2;
      taken.clear();
      gate = 'pausing'; drained = false; recovering = true; resumed = true; cut = true;
      return republish();
    },
    // An action reaching the relay, as the app server forwards it (the table's object without `seat`,
    // tools/app-server.js:773-779): the relay's answer, bound to the request, and what it wrote. #397 b2:
    // the body is the request's own; and a request the page gave up on its way never reaches the relay. #397
    // b4: nor does one sent while a resumed session starts, until its pause holds: the app server answers it
    // itself (its manager is 'starting', tools/session-manager.js:767-770; tools/app-server.js:721-727).
    action(exchange) {
      exchange.admit();
      assert.ok(!(recovering && gate === 'pausing'), 'the app server refuses an action itself while a resumed session starts');
      const request = JSON.parse(exchange.body);
      const forwarded = JSON.stringify(Object.fromEntries(Object.entries(request).filter(([key]) => key !== 'seat')));
      const output = reaches(HOST_ID, request, forwarded);
      return { answer: respond(exchange, output.answer, 'action'), records: output.records, ok: output.answer.status === 200 };
    },
    // #397 b7: the participant's action on its open turn, from its own page (server/public/app.js postAction, which
    // sends a participant's with no note): the relay accepts it, and the loop, whose long poll is parked there, takes it.
    participantActs({ playerId, action, amount }) {
      const { decisionId, toAct } = openTurn();
      assert.ok(toAct === playerId && playerId !== HOST_ID && parked.has(decisionId), 'the loop waits on the participant');
      const digest = createHash('sha256').update(decisionId).digest('hex'), requestId = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
      const request = { decisionId, requestId, action, ...(amount === undefined ? {} : { amount }) };
      const { answer } = reaches(playerId, request, JSON.stringify(request));
      assert.deepEqual({ status: answer.status, body: JSON.parse(answer.text), took: rec.took(decisionId) }, { status: 200, body: { ok: true }, took: true }, 'the relay accepts the participant\'s action, and the loop takes it');
    },
    // A read reaching the relay: its answer as the relay stood when it arrived (`at`, a node the case took
    // then, for a read held on its way back). #397 b3: one that arrives now, the page having given it up on
    // its way, never reaches the relay, as an action does not (the app server's request to the relay goes with
    // the page's connection, whatever it asks, tools/app-server.js:767, :792).
    read(type, exchange, at = node) {
      if (at === node) exchange.admit();
      return respond(exchange, readAt(type, at), type, at);
    },
    snapshot: (exchange, at) => rec.read('snapshot', exchange, at),
    status: (exchange, at) => rec.read('status', exchange, at),
    // A stream attaching with cursor `after`: what the relay writes on it. #397 b1: its backlog is every frame
    // the relay's history keeps after the cursor (heldFrames, computed apart), no fewer and no more. #397 b6: and
    // while the host watches as a spectator, the snapshot of the relay's revision alone, whatever the cursor.
    attach(after) {
      const opened = oracle.read(node, { type: 'attach', after });
      for (const record of opened.records) records.add(record);
      const cursor = Math.min(Math.max(after, 0), revision);
      assert.deepEqual(opened.records.slice(1), watches(view, saved) ? [frames.at(-1).record] : heldFrames(frames).held.filter((frame) => frame.revision > cursor).map(({ kept }) => kept),
        `the attach after ${after} replays every frame the relay's history keeps after it`);
      return opened;
    },
    // A stream's heartbeat, as the relay writes it.
    heartbeat() {
      const { records: beat } = oracle.read(oracle.root, { type: 'heartbeat' });
      assert.equal(beat.length, 1);
      records.add(beat[0]); heartbeats.add(beat[0]);
      return beat[0];
    },
  };
  return rec;
}
// #397 b2: play resumes: the gate opens, and the loop's view-only publications (rec.resumePlay) go out on the
// table's stream, at once unless a frame before them is still on its way (one connection delivers them in
// order).
function resumePlay(app, rec) {
  const { behind } = app;
  for (const frame of rec.resumePlay()) app.commit(frame);
  if (!behind) app.broadcast();
}
// #397 b2: the resumed session's barrier, the gate closed: it drains the fold the relay holds, the loop
// applies it and publishes the view after it, with no host decision, and writes 'paused'. The frame is the
// case's to deliver.
function applyDrained(app, rec) {
  assert.equal(rec.drain(), true, 'the relay holds the fold for the resumed loop');
  app.commit(rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId }));
  rec.paused();
}
// The journey's predicate on app.js's table, read as the player sees it: the table is first checked
// against what the controller painted and the dock against what the predicate reads (assertShown).
const readTable = (app, expression, clock) => { assertShown(app); return run(expression, app.table.document, clock.now); };
// A later publication of the same decision (the loop republishing its view, with no events) changes no
// controller state, so app.js's paint after render() is the last to paint the action bar: the decision
// stays open, and the player still sees it as the next decision opened (assertCleared). Then the player
// acts on it: the journey's drive presses fold there, and app.js sends one new request, for that decision.
// An earlier action's answer still held on its way (the poll opened the next decision before a case let it
// through) reaches the table at one point of the next decision's fold: while that fold is on its way
// ('sending'), once the relay has accepted it ('accepted'), or once the view after it is applied
// ('applied'). The order sweep lets it through earlier, in a phase of the controller's (LATE_PHASES).
const LATE_ANSWER_POINTS = ['sending', 'accepted', 'applied'];
// The order sweep's orders, spread by their letters over the controller's phases: each lets a held answer
// to the fold's decision through the first time the connected table's controller is in that phase holding
// another decision (the view with none, or the next), at a settle or as a read goes out; or
// ('opening:<phase>') while a read of the table's reopening is on its way, the first at which the
// controller is in that phase (the phases met there). One never met is let through once the view after
// the next decision's fold is applied.
const LATE_PHASES = ['sending', 'accepted', 'reconciling', 'idle', 'paused', 'unknown', 'unreceived', 'delivered', 'consumed',
  'opening:unknown', 'opening:reconciling', 'opening:sending', 'opening:accepted', 'opening:idle'];
// `nextNote`: the note the player types for the next decision before pressing fold ('' clears the field),
// or null: the player leaves the field as the table holds it, which is empty, the table having cleared
// the fold's note when it adopted the next decision (app.js adoptDecision), whatever route that decision
// took to the table and however many times it reopened.
const stillOpen = async (app, relay, clock, { lateAnswer = 'sending', nextNote = null } = {}) => {
  assert.ok(LATE_ANSWER_POINTS.includes(lateAnswer));
  // At that point the stream stays live, and a press of fold or the retry sends nothing.
  const late = async (point, step) => {
    if (lateAnswer !== point || relay.answers.length === 0) return;
    const posts = app.posts.length;
    assert.equal(await releaseAnswers(app, relay), true);
    live(`when an earlier action's answer arrives ${step}`);
    app.clickFold(); app.clickRetry(); await app.settled();
    assert.equal(app.posts.length, posts, `a press after the earlier answer, ${step}, sends nothing`);
  };
  // The stream stays live from here to the end: at every step the table shows itself connected.
  const live = (step) => assert.equal(app.connected(), true, `the table on the live stream shows itself connected ${step}`);
  const { rec } = relay;
  app.commit(rec.publish(rec.view)); app.broadcast();
  await app.settled();
  live('after a later view');
  assert.equal(app.revision(), rec.revision, 'the table applies the later view');
  assert.equal(readTable(app, resumePollScript(clock.now() + 60000), clock), 'open', 'a later view of the same decision keeps it open');
  assertCleared(app);
  // app.js's 2.5 s poll runs on the open decision before the player acts: it sends nothing, and the
  // decision stays open to the press.
  const before = app.posts.slice();
  clock.advance(2500); app.tick(); await app.settled();
  live('after the poll');
  assert.equal(app.posts.length, before.length, 'the poll on the open decision sends no action');
  assert.equal(readTable(app, resumePollScript(clock.now() + 60000), clock), 'open', 'the decision is still open after the poll');
  assertCleared(app);
  // The press's fold is held on its way to the relay first: the dock takes no input meanwhile (settled()
  // checks it against the fixture's own record of the POST on its way), and a second press sends nothing.
  // Its answer is not held on its way back, though an earlier one may still be (late, above).
  const arrival = deferred(); relay.gate = arrival.promise; relay.holdAnswers = false;
  if (nextNote === null) assert.equal(app.noteField().value, '', 'the next decision\'s note field is empty: the table cleared the fold\'s note when it adopted it');
  const { sent } = await app.pressFold(nextNote); await app.settled();
  live('while the fold is on its way');
  const onItsWay = app.posts.length;
  app.clickFold(); await app.settled();
  assert.equal(app.posts.length, onItsWay, 'a second press while the fold is on its way sends nothing');
  await late('sending', 'while the fold is on its way');
  arrival.resolve(); relay.gate = null;
  // The send itself is not awaited: only its POST is checked here, whatever the relay answers it.
  void sent; await app.settled();
  live('after the press');
  // Answered, with the decision still on the table: neither fold nor the retry sends it again.
  const answered = app.posts.length;
  app.clickFold(); app.clickRetry(); await app.settled();
  assert.equal(app.posts.length, answered, 'a press of fold or the retry after the answer sends nothing');
  const next = app.posts.slice(before.length);
  assert.deepEqual(next.map(({ action, decisionId, amount, note }) => ({ action, decisionId, amount, note })),
    [{ action: 'fold', decisionId: NEXT.decisionId, amount: undefined, note: nextNote ?? '' }],
    `the next decision takes the press: one fold, for it, with the note in its field (${nextNote === null ? 'left as the table holds it' : JSON.stringify(nextNote)})`);
  assert.ok(before.every(({ requestId }) => requestId !== next[0].requestId), 'a new request, not the fold\'s');
  await late('accepted', 'after the relay accepted the fold');
  // The loop takes and applies that fold: the relay commits the engine's view after it, on the same stream.
  // The table applies it, and the next decision's bar closes with nothing left pending.
  rec.wait(NEXT.decisionId);
  app.commit(rec.publish(NEXT_APPLIED_VIEW, { applied: NEXT.decisionId })); app.broadcast();
  await app.settled();
  live('after the view that follows the fold');
  await late('applied', 'after the view that follows the fold');
  // And the poll after it, with nothing pending, leaves it connected too.
  clock.advance(2500); app.tick(); await app.settled();
  live('after the poll that follows the fold');
  assert.deepEqual({ revision: app.revision(), painted: app.paintedView(), bar: app.dock().bar, decisionId: app.controller.state.decisionId },
    { revision: rec.revision, painted: JSON.stringify(rec.view), bar: false, decisionId: null }, 'the table applies the view after the next decision\'s fold, and its bar closes');
};
const deferred = () => { const d = {}; d.promise = new Promise((resolve) => { d.resolve = resolve; }); return d; };

// The poll as the journey runs it after resume (pollResumedTurn), on the case's clock. Before its i-th
// evaluation, `steps[i]` (when there is one) moves the relay or the stream; the evaluation then reads the
// table app.js painted. Once the steps are spent the transport reconnects on its own clock. app.js's
// 2.5 s poll runs whenever the clock passes it (every 25 evaluations). pollResumedTurn takes a failed
// evaluation as one more try, so a step that fails is kept and thrown once the poll is over.
async function pollAfterResume(app, clock, steps) {
  const seen = [];
  let index = 0, failedStep = null, result = null, pollError = null;
  try {
    result = await pollResumedTurn({
      now: clock.now, sleep: clock.sleep,
      evaluate: async (expression) => {
        try { await app.settled(); app.tick(); await app.settled(); } catch (error) { failedStep ??= error; }
        const step = steps[index++];
        if (index >= steps.length) app.automatic();
        try { await step?.(); } catch (error) { failedStep ??= error; }
        try { await app.settled(); } catch (error) { failedStep ??= error; }
        const answer = run(expression, app.table.document, clock.now);
        seen.push({ answer, ticks: app.ticks });
        return answer;
      },
    });
  } catch (error) { pollError = error; }
  if (failedStep) throw failedStep;
  if (pollError) throw pollError;
  return { answers: seen.map(({ answer }) => answer), seen, result };
}

// The relay's answer to an action, as it decided it when the request arrived. While `holdAnswers` is
// set the answer is held on its way to the table until `releaseAnswers`.
async function answered(relay, answer) {
  if (!relay.holdAnswers) return answer;
  const arrival = deferred();
  relay.answers.push(arrival);
  await arrival.promise;
  return answer;
}
// The held answers reach the table; later answers are no longer held. False when none was held.
async function releaseAnswers(app, relay) {
  relay.holdAnswers = false;
  const held = relay.answers.splice(0);
  for (const arrival of held) arrival.resolve();
  await app.settled();
  return held.length > 0;
}

// While the loop is down the transport tries again on its back-off, and the app server refuses each
// attempt with a 503 (SESSION_UNAVAILABLE while no session is up, tools/app-server.js:712;
// RELAY_UNAVAILABLE when the relay it would pin is gone, :788). Neither is a terminal code in
// app-transport.js (TERMINAL_CODES), so the transport goes on trying. One such attempt, refused by the
// case's network while the relay is down.
// The fold on the wire: the first POST the table sent is a fold for the fold's decision. The relay
// here keys its receipt on the request and decision ids alone, and the cases compare each retry with
// this POST, so without this a fold sent as another action would pass them.
function assertFoldPosted(app, note) {
  assert.equal(app.posts.length, 1);
  const [{ action, decisionId, amount, note: sent }] = app.posts;
  assert.deepEqual({ action, decisionId, amount, note: sent }, { action: 'fold', decisionId: FOLD.decisionId, amount: undefined, note }, 'the table sent the fold, with the note in its field');
}
// What the player sees follows the state the controller last gave app.js to paint: the retry exactly
// while it offers one (shown, enabled, and in a feedback row a phone does not clip), and the notice, in
// its words, exactly while it holds one. Checked at each of the poll's evaluations, so a later change to
// the table (a reconnect's, say) that hides either fails. The controller can change its state before it
// next paints (connect() clears a notice and joins a read already under way), so this reads what it
// painted, not its state.
// The codes these cases meet: the refusals and answers above, the 503 a retry meets while the engine
// replaces state.json, and the lost answer's network error or its time running out, whose message the
// controller keeps as its code and which has the generic words.
const UNCONFIRMED = '요청 결과를 확인하지 못했습니다. 연결 상태를 확인해 주세요.';
const NOTICE_WORDS = { GAME_PAUSED: PAUSED, STALE_DECISION: STALE, DECISION_CLOSED: CLOSED, ACTION_CANCELLED: CANCELLED,
  RELAY_UNAVAILABLE: '게임 연결을 복구하고 있습니다. 잠시 기다려 주세요.', 'Failed to fetch': UNCONFIRMED, TIMEOUT: UNCONFIRMED,
  VERSION_MISMATCH: '상태가 바뀌어 다시 맞추고 있습니다.', ACTION_ALREADY_RECEIVED: '이미 액션을 접수했습니다. 처리를 기다려 주세요.' };
// An open dock's other buttons offer the decision's legal actions, and only those: check when a check is
// free, call otherwise; when a raise is legal, the raise over its range, or the all-in alone when the stack
// is too short for the minimum raise.
function assertOffers(app, legal, when = '') {
  const short = legal.minRaiseTo > legal.maxRaiseTo;
  assert.deepEqual({ check: app.offered('btn-check'), call: app.offered('btn-call'), raise: app.offered('btn-raise'), allIn: app.offered('btn-allin-only') },
    { check: Boolean(legal.canCheck), call: !legal.canCheck, raise: Boolean(legal.canRaise) && !short, allIn: Boolean(legal.canRaise) && short },
    `the open dock offers the decision's legal actions${when}`);
}
function assertShown(app) {
  // The journey's predicate judges the table by the bar's `hidden` alone: the player sees the fold
  // button exactly when that says the bar is up, so whatever the predicate reads as open the player
  // can act on, and the connection's mark stays in sight.
  const { bar, shown, fold } = app.dock();
  assert.deepEqual({ fold: shown, conn: app.table.shown('conn') }, { fold: bar, conn: true }, 'the player sees the dock as the journey reads it');
  // The dock is up exactly while the table holds the host's decision, blocked or not (a pending or
  // refused request disables its controls; it does not take the dock away), and an up dock is painted
  // from the view the table holds.
  assert.equal(bar, app.holdsDecision(), 'the dock is up exactly while the table holds the host\'s decision');
  if (bar) assert.equal(app.paintedView(), app.heldView(), 'the dock is painted from the view the table holds');
  // An up dock takes input exactly when the controller's painted state allows it: a request in flight or
  // unresolved (accepted, delivered, refused, ...) disables it, and so does a controller that has painted
  // nothing yet.
  if (bar) assert.equal(fold, app.painted ? !app.painted.disabled : false, `the dock takes input exactly when the controller allows it (${app.painted?.phase})`);
  // A dock the journey reads as open is painted from the engine's view of the decision the controller
  // holds, whole (its hand, cards, board and legal actions, as the relay sent it): the player acts on the
  // decision the table shows.
  if (bar && fold) {
    // The button the journey presses says what it does: fold, or, armed on a free check, that the next
    // press folds.
    const { label, armed } = app.foldButton();
    assert.equal(label, armed ? ARMED_FOLD_LABEL : FOLD_LABEL, 'the open dock\'s fold button is labelled as the action it takes');
    // (#397 b3: or from the same decision's view the loop published again at the engine's newer version.)
    const { decisionId } = app.controller.state;
    const view = app.resyncedView(decisionId) ?? [FOLD_VIEW, NEXT_VIEW].find(({ legal }) => legal.decisionId === decisionId);
    assert.ok(view, `the controller holds the fold's decision or the next: ${app.controller.state.decisionId}`);
    assert.equal(app.paintedView(), JSON.stringify(view), 'the open dock is painted from the view of the controller\'s decision');
    assertOffers(app, view.legal);
  } else {
    // A dock that is down, or up with its input blocked (fold disabled while a request is pending or
    // unresolved), offers no action at all.
    assert.deepEqual({ check: app.offered('btn-check'), call: app.offered('btn-call'), raise: app.offered('btn-raise'), allIn: app.offered('btn-allin-only') },
      { check: false, call: false, raise: false, allIn: false }, 'a dock that is down or blocked offers no action');
  }
  // #403: with no controller attached (renderSnapshot detached it: the seat became a spectator) the table
  // shows no notice, since the last one was about a decision the spectator no longer has. (The retry sits in
  // the feedback row that table.css hides in spectator mode, which this table does not model.)
  if (!app.controller) {
    assert.deepEqual(app.notice(), { hidden: true, text: '' }, 'a table with no controller attached shows no notice');
    return;
  }
  const { canRetry, notice } = app.painted;
  if (notice) assert.ok(Object.hasOwn(NOTICE_WORDS, notice.code), `a notice these cases know the words of: ${notice.code}`);
  const retry = app.retry();
  assert.deepEqual({ retry, notice: app.notice() }, {
    retry: canRetry ? { hidden: false, disabled: false, routine: false, label: RETRY_LABEL } : { hidden: true, disabled: true, routine: retry.routine, label: retry.label },
    notice: notice ? { hidden: false, text: NOTICE_WORDS[notice.code] } : { hidden: true, text: '' },
  }, 'the table shows the retry and the notice the controller holds');
}
// What the player sees once the next decision is open: no retry and no notice left from the fold, and
// a fold button they can see and press.
function assertCleared(app) {
  const { hidden, disabled } = app.retry();
  assert.deepEqual({ retry: { hidden, disabled }, notice: app.notice(), dock: app.dock() },
    { retry: { hidden: true, disabled: true }, notice: { hidden: true, text: '' }, dock: { bar: true, shown: true, fold: true } },
    'the retry and the fold\'s notice are gone, and the player can act on the next decision');
}
// The outage refuses the transport's attempts, `attempts` of them in a row: the app server answers each
// stream request 503 SESSION_UNAVAILABLE while the loop is down, for as long as the outage lasts.
async function outageAttempt(app, attempts = 1) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const attaches = app.attaches, before = reconnectingAttempt(app);
    assert.equal(await app.reconnect(), true, `the transport tries again during the outage (attempt ${attempt})`);
    assert.deepEqual({ attached: app.attached, attaches: app.attaches - attaches }, { attached: false, attaches: 0 }, `the outage refuses attempt ${attempt}`);
    assert.equal(reconnectingAttempt(app), before + 1, `the mark counts the refused attempt (${attempt}) as the transport's next: ${app.connText()}`);
  }
}
// How long the outage lasts: the attempts it refuses before resume. Twenty go past the transport's
// back-off cap (15 s from its fifth failure), minutes of a paused game.
const OUTAGES = [['', {}], [', the outage refusing two attempts', { outage: 2 }],
  [', the outage refusing twenty attempts', { outage: 20 }]];
// After the retry, one attempt that does not connect the table: its stream request itself meets the
// app server's 503 while the engine replaces state.json (tools/relay-access.js:122, tools/app-server.js:756
// and :788: RELAY_UNAVAILABLE, no stream), or the stream attaches and onopen's own snapshot read meets
// it (app.js's onopen rejects; its disconnect() shuts input). Either way the transport calls onerror and
// onretry and waits out its back-off. Reads made while no stream is attached are counted from here.
async function refusedAttempt(app, relay, where) {
  if (where === 'stream') relay.streamRefusal = 'RELAY_UNAVAILABLE';
  else relay.failNextRead = true;
  const attaches = app.attaches, before = reconnectingAttempt(app);
  assert.equal(await app.reconnect(), true, 'the transport was waiting to reconnect');
  assert.deepEqual({ refused: relay.streamRefusal, failNextRead: relay.failNextRead, attached: app.attached, connected: app.connected(), attaches: app.attaches - attaches },
    { refused: null, failNextRead: false, attached: false, connected: false, attaches: where === 'stream' ? 0 : 1 }, `the attempt failed in its ${where} and the table stays disconnected`);
  assert.equal(reconnectingAttempt(app), before + 1, `the mark, reconnecting, counts the failed attempt as the transport's next: ${app.connText()}`);
  relay.detachedReads = 0;
}

// Path 1, the refused fold, up to resume: the loop fails while the fold's POST is pending, so the dying
// relay ends the stream, and the app server refuses the POST (409 GAME_PAUSED,
// tools/app-server.js:684-689). The table keeps the fold and offers its retry. After resume the relay
// holds the same decision with no receipt, its gate closed until the loop resumes play, and the loop not
// yet waiting (its resume-entry work, tools/game-loop.js:9586, can outlast the manager's report of
// playing, tools/session-manager.js:738-743): the relay accepts the retry, and the loop takes it once it
// waits.
async function refusedFold({ note = '', dropAt = null, outage = 1 } = {}) {
  const clock = fakeClock();
  const rec = relayRecording();
  const relay = { rec, up: true, gate: null,
    failNextRead: false, streamRefusal: null, detachedReads: 0, holdAnswers: false, answers: [], refuseAction: false, statusReads: [],
    holdDetachedReads: false, heldReads: [], holdRead: null };
  let app = null;
  app = appTable(async (endpoint, { signal, exchange } = {}, serve) => {
    if (endpoint.startsWith('events?') && relay.streamRefusal) { const code = relay.streamRefusal; relay.streamRefusal = null; return appRefusal(code, exchange); }
    if ((endpoint === 'snapshot' || endpoint === 'action-status') && !app?.attached) {
      relay.detachedReads += 1;
      // As in lostFold: a read started while no stream is attached, held on its way to the relay and
      // answered as the relay is when it is let go.
      if (relay.holdDetachedReads) { const arrival = deferred(); relay.heldReads.push(arrival); await arrival.promise; }
    }
    if (endpoint === 'action') {
      if (relay.gate) await relay.gate;
      // app-server.js:706-711 refuses an action while the loop is down; the resumed relay answers it.
      // The app server's refusal while the loop is down: its body is the code alone (tools/app-server.js:689).
      if (!relay.up) return appRefusal('GAME_PAUSED', exchange);
      // The app server's pinned read meets the engine replacing state.json: 503, and the relay never sees it.
      if (relay.refuseAction) { relay.refuseAction = false; return appRefusal('RELAY_UNAVAILABLE', exchange); }
      // The relay's answer; when it accepts the action, the 'hint-clear' it wrote reaches the stream first.
      const { answer, records, ok } = rec.action(exchange);
      if (ok) app.hintClear(records);
      return answered(relay, answer);
    }
    // Where a case asks, the read the refusal's reconciliation starts held on its way until it lets it go.
    if ((endpoint === 'snapshot' || endpoint === 'action-status') && relay.holdRead && !relay.holdRead.taken) {
      relay.holdRead.taken = true; await relay.holdRead.promise;
    }
    if (!relay.up) return appRefusal('SESSION_UNAVAILABLE', exchange);
    if (endpoint.startsWith('events?')) return serve(endpoint, signal);
    if (endpoint === 'snapshot' && relay.failNextRead) { relay.failNextRead = false; return appRefusal('RELAY_UNAVAILABLE', exchange); }
    if (endpoint === 'snapshot') return rec.snapshot(exchange);
    if (endpoint === 'action-status') { const answer = rec.status(exchange); relay.statusReads.push(JSON.parse(answer.text).phase); return answer; }
    throw new Error(`unexpected request ${endpoint}`);
  }, clock, rec);
  app.commit(rec.publish(FOLD_VIEW));
  await app.loading; await app.opened(); await app.settled();
  assert.deepEqual({ decisionId: app.controller.state.decisionId, connected: app.connected() }, { decisionId: FOLD.decisionId, connected: true });
  // The loop fails while the fold's POST is pending: the dying relay ends the stream first, then the
  // app server refuses the POST, and the controller's read fails. The POST and the stream are separate
  // requests, so the refusal can also reach the table first (`dropAt`): the stream then ends once the
  // refusal and its reconciliation have settled ('after the refusal'), or while that reconciliation's
  // read is on its way ('during the reconciliation'), the read failing after the stream has ended.
  relay.up = false;
  if (dropAt === null) {
    const gate = deferred(); relay.gate = gate.promise;
    const { sent: folding } = await app.pressFold(note);
    app.drop(); await app.settled();
    gate.resolve(); relay.gate = null;
    await folding; await app.settled();
  } else {
    assert.ok(['after the refusal', 'during the reconciliation'].includes(dropAt));
    const during = dropAt === 'during the reconciliation';
    if (during) relay.holdRead = deferred();
    const { sent: folding } = await app.pressFold(note);
    if (!during) await folding;
    await app.settled();
    // The relay is down: the refusal's reconciliation reads fail, or one is held on its way.
    assert.deepEqual({ phase: app.controller.state.phase, read: relay.holdRead?.taken === true, notice: noticeOf(app), connected: app.connected() },
      { phase: during ? 'reconciling' : 'unknown', read: during, notice: { code: 'GAME_PAUSED' }, connected: true },
      `the refusal reached the connected table first (${dropAt})`);
    app.drop(); await app.settled();
    if (during) { relay.holdRead.resolve(); await folding; await app.settled(); }
  }
  assertFoldPosted(app, note);
  await outageAttempt(app, outage);
  assert.deepEqual({ canRetry: app.controller.state.canRetry, notice: noticeOf(app), connected: app.connected() },
    { canRetry: true, notice: { code: 'GAME_PAUSED' }, connected: false }, 'the refused fold is kept and offered for a retry');
  assert.deepEqual({ retry: app.retry(), notice: app.notice() }, { retry: { hidden: false, disabled: false, routine: false, label: RETRY_LABEL }, notice: { hidden: false, text: PAUSED } },
    'the player sees the retry and the refusal\'s notice, on a phone too');
  // Resume: the resumed session's relay starts on the same store, its gate closed; its loop publishes the view
  // again, finds no action of the host's to drain, and pauses until play resumes.
  app.commit(rec.restart());
  assert.equal(rec.drain(), false, 'the relay never received the fold');
  rec.paused();
  Object.assign(relay, { up: true, statusReads: [] });
  return { clock, relay, app };
}

// Path 3, the lost response, up to resume: the relay accepted the fold, the loop failed on the damage,
// and the answer never reached the table; the relay's stream ended. After resume, with the relay's gate
// still closed, the loop applies the fold it had taken: the relay commits a view with no host decision.
// The gate opens, and the loop goes on to the next decision. A retry of the fold's request is idempotent while
// the relay holds the fold's decision, and STALE_DECISION after.
// Where the fault's end of the stream falls among the fold's own events in lostFold: the reads its
// 'hint-clear' reconciliation starts answered ('hint reads', or all but the last), its answer lost
// ('loss'), the reads that loss's reconciliation starts answered ('loss reads'); the stream ends before
// event `dropAt`, the controller then in phase `at`. Reads that left before the loss reach the relay
// before the fault and are answered with the fold admitted where `up`; all others meet the failed relay.
// A loss while the 'hint-clear' reconciliation is on its way joins it: no reads of its own.
const READS_FIRST = ['hint reads', 'loss', 'loss reads'];
const LOSS_SCHEDULES = {
  failed: { events: READS_FIRST, up: false, dropAt: 0, at: 'reconciling' },
  answered: { events: READS_FIRST, up: true, dropAt: 0, at: 'reconciling' },
  'failed, the fold on its way': { events: READS_FIRST, up: false, dropAt: 1, at: 'unknown' },
  'lost, its reconciliation on its way': { events: READS_FIRST, up: false, dropAt: 2, at: 'reconciling' },
  delivered: { events: READS_FIRST, up: true, dropAt: 1, at: 'admitted' },
  'delivered, lost, its reconciliation on its way': { events: READS_FIRST, up: true, dropAt: 2, at: 'reconciling' },
  'delivered, lost first': { events: READS_FIRST, up: true, dropAt: 3, at: 'unknown' },
  'delivered after the loss': { events: ['hint reads but the last', 'loss', 'hint reads'], up: true, dropAt: 3, at: 'admitted' },
};

async function lostFold({ admitted = 'delivered', note = '', dropReconciling = null, outage = 1 } = {}) {
  const clock = fakeClock();
  const rec = relayRecording();
  const relay = { rec, mode: 'up', foldReached: false, applyAfterStatus: false, hold: null, failNextRead: false,
    streamRefusal: null, detachedReads: 0, holdAnswers: false, answers: [], refuseAction: false, holdDetachedReads: false, heldReads: [],
    gateOpening: 0, nullReads: 0, gate: null, holdLoss: null, readQueue: null, readsUp: false, lost: false };
  let app = null;
  app = appTable(async (endpoint, { signal, exchange } = {}, serve) => {
    if (endpoint.startsWith('events?') && relay.streamRefusal) { const code = relay.streamRefusal; relay.streamRefusal = null; return appRefusal(code, exchange); }
    if ((endpoint === 'snapshot' || endpoint === 'action-status') && !app?.attached) {
      relay.detachedReads += 1;
      // A read started while no stream is attached, held on its way to the relay (the app server's pinned
      // read waiting out a state.json replacement) and answered as the relay is when it is let go.
      if (relay.holdDetachedReads) { const arrival = deferred(); relay.heldReads.push(arrival); await arrival.promise; }
    }
    if (endpoint === 'action') {
      // As in refusedFold: an action held on its way to the relay until the case lets it go.
      if (relay.gate) await relay.gate;
      // The relay accepts the fold and writes its 'hint-clear'; the loop fails on the damage, and the
      // answer never reaches the table. (The read 'hint-clear' starts meets the failed relay. One that
      // reached the relay first would find the fold admitted, but the stream's end and the lost answer
      // that follow leave the controller where this leaves it: disconnect() and the failed read both
      // end in 'unknown', with the retry offered.)
      // The loop was waiting on the host's decision, so it took the fold at once (delivered); or the fold
      // came between two of its polls, and the relay keeps it accepted (`admitted`) until a loop drains it.
      if (!relay.foldReached) {
        relay.foldReached = true;
        const { records, ok } = rec.action(exchange);
        assert.ok(ok, 'the relay accepted the fold');
        assert.equal(rec.receipt().phase, admitted, `the relay holds the fold ${admitted}`);
        app.hintClear(records);
        relay.mode = 'down';
        // Where a case asks, the loss itself held until it lets it go (see dropReconciling, below).
        if (relay.holdLoss) await relay.holdLoss.promise;
        throw app.networkError();
      }
      // The app server's pinned read meets the engine replacing state.json (tools/relay-access.js:122,
      // tools/app-server.js:756 and :788): 503 RELAY_UNAVAILABLE, and the relay never sees the request.
      if (relay.refuseAction) { relay.refuseAction = false; return appRefusal('RELAY_UNAVAILABLE', exchange); }
      // The relay's answer (server/action-receipts.js: the same request's idempotent answer while the relay
      // holds its decision; STALE_DECISION when it holds another decision or none), with the 'hint-clear'
      // of an acceptance.
      const { answer, records, ok } = rec.action(exchange);
      if (ok) app.hintClear(records);
      return answered(relay, answer);
    }
    // Where a case schedules the fold's own events (`dropReconciling`), every read held on its way until the
    // schedule answers it: by the relay as it stood before the fault, the fold admitted, if the read left
    // before the fold's answer was lost and the case has it reach the relay first (`readsUp`); else by the
    // failed relay.
    let up = false, at = rec.node;
    if ((endpoint === 'snapshot' || endpoint === 'action-status') && relay.readQueue) {
      // The relay as it stood when the read reached it (before the fault): the node then.
      const held = deferred(); held.up = relay.readsUp && !relay.lost; held.endpoint = endpoint; held.at = rec.node; relay.readQueue.push(held);
      await held.promise; up = held.up; at = held.at;
    }
    const mode = up ? 'up' : relay.mode;
    if (mode === 'down') return appRefusal('SESSION_UNAVAILABLE', exchange);
    if (mode === '503') return appRefusal('RELAY_UNAVAILABLE', exchange);
    if (endpoint.startsWith('events?')) return serve(endpoint, signal);
    if (endpoint === 'snapshot' && relay.failNextRead) { relay.failNextRead = false; return appRefusal('RELAY_UNAVAILABLE', exchange); }
    if (endpoint === 'snapshot') {
      // The snapshot the relay holds when the read arrives, answered once a held read is let go.
      const answer = rec.snapshot(exchange, at);
      if (relay.hold) { const hold = relay.hold; relay.hold = null; await hold.promise; }
      return answer;
    }
    if (endpoint === 'action-status') {
      // After onopen's read (its snapshot, then this status), the loop applies the fold: the relay
      // commits the view with no host decision, and reads meet the 503 while state.json is replaced.
      if (relay.applyAfterStatus) {
        const answer = rec.status(exchange, at);
        relay.applyAfterStatus = false;
        applyDrained(app, rec); relay.mode = '503';
        return answer;
      }
      // A read that crosses the gate's opening: the relay opened the control file just before the loop
      // replaced it, so the file it reads has no link left (tools/session-control.js:19-20) and
      // readActionGatePaused answers null (:40-46). The gate is open from then. `gateOpening` counts
      // the status reads up to that one: the reconcile that the applied fold's frame starts reads the
      // status twice, first inside app.js's getSnapshot for the hint (app.js:2356), then the controller's
      // own (action-controller.js:105), and the null goes to the controller's, the first answering
      // before the rename with the gate still closed.
      if (relay.gateOpening && --relay.gateOpening === 0) {
        rec.unreadable();
        const answer = rec.status(exchange);
        assert.equal(JSON.parse(answer.text).paused, null, 'the relay answers the read across the gate\'s opening paused: null');
        for (const frame of rec.resumePlay()) app.commit(frame);
        relay.nullReads += 1;
        return answer;
      }
      return rec.status(exchange, at);
    }
    throw new Error(`unexpected request ${endpoint}`);
  }, clock, rec);
  app.commit(rec.publish(FOLD_VIEW));
  // The loop waits on the host's decision (the fold reaches the relay then, and the loop takes it at once),
  // or (`admitted` 'accepted') polls for it and has not yet.
  if (admitted === 'delivered') rec.wait(FOLD.decisionId);
  await app.loading; await app.opened(); await app.settled();
  assert.deepEqual({ decisionId: app.controller.state.decisionId, connected: app.connected() }, { decisionId: FOLD.decisionId, connected: true });
  // The fault ends the stream after the fold's answer is lost and its reconciliation has failed; or
  // (`dropReconciling`, one of LOSS_SCHEDULES) at a point among the fold's own events, those after it
  // following once the stream has ended. The table learns that the relay took the fold if that
  // reconciliation's answers, the fold admitted, reach it while it is connected (`learned`): it then
  // offers no retry.
  const schedule = dropReconciling === null ? null : LOSS_SCHEDULES[dropReconciling];
  assert.ok(dropReconciling === null || schedule, `a scheduled drop (${dropReconciling})`);
  const learned = schedule !== null && schedule.up && schedule.events.lastIndexOf('hint reads') < schedule.dropAt;
  let folding;
  if (schedule) {
    Object.assign(relay, { holdLoss: deferred(), readQueue: [], readsUp: schedule.up });
    app.probing = false;
    const answerRead = async () => { relay.readQueue.shift().resolve(); await app.settled(); };
    const run = {
      // A reconciliation reads the snapshot, the status for the hint (app.js's getSnapshot), then the
      // controller's own status: all but that last.
      'hint reads but the last': async () => {
        let statuses = 0;
        while (relay.readQueue.length && !(relay.readQueue[0].endpoint === 'action-status' && statuses > 0)) {
          if (relay.readQueue[0].endpoint === 'action-status') statuses += 1;
          await answerRead();
        }
        assert.equal(relay.readQueue[0]?.endpoint, 'action-status', 'the controller\'s own status read is on its way');
      },
      'hint reads': async () => { assert.ok(relay.readQueue.length > 0, 'the reconciliation\'s reads are on their way'); while (relay.readQueue.length) await answerRead(); },
      loss: async () => { relay.lost = true; relay.holdLoss.resolve(); await app.settled(); },
      'loss reads': async () => { assert.ok(relay.readQueue.length > 0, 'the loss\'s reconciliation reads'); while (relay.readQueue.length) await answerRead(); },
    };
    folding = (await app.pressFold(note)).sent;
    await app.settled();
    for (const [index, event] of [...schedule.events, null].entries()) {
      if (index === schedule.dropAt) {
        const at = schedule.at === 'admitted' ? admitted : schedule.at;
        assert.deepEqual({ phase: app.controller.state.phase, reading: relay.readQueue.length > 0, connected: app.connected() },
          { phase: at, reading: at === 'reconciling', connected: true }, `where the stream ends (${dropReconciling})`);
        app.drop(); await app.settled();
      }
      if (event) await run[event]();
    }
    assert.equal(relay.readQueue.length, 0, 'every read the schedule held was answered');
    relay.readQueue = null; relay.readsUp = false;
    app.probing = true;
  } else {
    folding = (await app.pressFold(note)).sent;
  }
  const sent = folding;
  await sent;
  assertFoldPosted(app, note);
  if (!schedule) { app.drop(); await app.settled(); }
  await outageAttempt(app, outage);
  assert.deepEqual({ canRetry: app.controller.state.canRetry, connected: app.connected() }, { canRetry: !learned, connected: false });
  if (learned) assert.equal(app.offered('action-retry'), false, 'no retry of the fold the table read delivered');
  else assert.deepEqual(app.retry(), { hidden: false, disabled: false, routine: false, label: RETRY_LABEL }, 'the player sees the retry, on a phone too');
  // The resumed relay (the session's new relay on the same store), its gate closed until the loop resumes play,
  // and the view published again; the fold it holds is still to drain (applyDrained).
  app.commit(rec.restart());
  relay.mode = 'up';
  return { clock, relay, app };
}

// Path 1 in six orders of the table's reconnect (the transport's next attempt and app.js's onopen),
// the poll's press of the retry, and the loop taking the accepted retry and applying it: the relay
// commits the view with no host decision the fold leaves (tools/game-loop.js:8427, its step published
// with the retry's receipt consumed), and the poll waits on it; then the host's next decision. The
// gate opens when the loop resumes play, before the manager reports playing and so before the poll
// starts; an onopen before that reads `paused: true`, and the controller, which still holds the refused
// fold, stays 'unreceived'.
//   - 'reconnect': the stream reconnects first, as the refused-fold run recorded (PROBE_REFUSED in the
//     review notes); the poll presses the retry the connected table offers, before the loop waits: the
//     relay accepts it and writes 'hint-clear', and app.js's read finds it 'accepted'; the loop then
//     takes and applies it: the view with no host decision, then the next decision, arrive on the
//     stream.
//   - 'reconnect, the loop already waiting': as 'reconnect', but the loop waits (after the gate opens)
//     before the press, so the relay hands the retry over at once and app.js's read finds it 'delivered'.
//   - 'retry': the poll presses the retry the disconnected table offers; the stream then reconnects while
//     the relay holds the accepted retry, so onopen connects the table with input shut; the next decision
//     arrives on the stream.
//   - 'retry, then the next decision': as 'retry', but the loop takes and applies the retry, and the
//     next decision follows, before the stream reconnects, so onopen's read finds the next decision.
//   - 'retry refused by the 503, then the reconnect': the app server answers the retry with 503
//     RELAY_UNAVAILABLE while the engine replaces state.json, so the relay never sees it; the
//     controller's read finds no receipt and offers the retry again ('unreceived'). The stream then
//     reconnects, onopen runs in that phase and connects the table, the poll presses the retry again,
//     the relay accepts it, and the next decision opens.
//   - 'retry refused by the 503, its read held across the reconnect': as above, but the controller's read
//     after the 503 is held on its way while the stream reconnects: onopen reads the fold's decision
//     while the controller is reconciling, and connect() joins the held read. The read is let go and
//     finds no receipt; onopen connects the table, the poll presses the retry again with the same
//     request, the relay accepts it, and the next decision opens on that stream.
async function pathOne(order, { note = '', editNote = null, nextNote = null, dropAt = null, outage = 1 } = {}) {
  const { clock, relay, app } = await refusedFold({ note, dropAt, outage });
  if (editNote) app.editNoteOnReopening(editNote);
  const attaches = app.attaches;
  // The loop waits (taking the retry the relay accepted), then applies it: the relay commits the view
  // with no host decision the fold leaves, and broadcasts it (apply). Later the relay commits the host's
  // next decision and broadcasts it (deal).
  const { rec } = relay;
  const wait = () => rec.wait(FOLD.decisionId);
  const apply = () => {
    assert.ok(rec.receipt().requestId, 'the retry was accepted');
    wait(); app.commit(rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId })); app.broadcast();
  };
  const deal = () => { app.commit(rec.publish(NEXT_VIEW, { abridged: true })); app.broadcast(); };
  const reconnect = async () => assert.equal(await app.reconnect(), true, 'the transport was waiting to reconnect');
  // `expected`: the poll's answers after its first, a press of the retry; 'retry' marks another press.
  const { steps, expected, refuse = false, holdReads = false, through = null } = {
    reconnect: { steps: [null, null, apply, deal], expected: ['waiting', 'waiting', 'open'] },
    // The transport's attempt has begun but one of its opening's own reads is still on its way when the
    // poll first runs (its first, the snapshot, or the status read that follows it): the table, the mark
    // off, still offers the refused fold's retry, and the poll presses it; the opening is then let through.
    'reconnect, the retry pressed during its opening read': { through: 0, steps: [null, () => app.opened({ reopening: true }), apply, deal],
      expected: ['waiting', 'waiting', 'open'] },
    'reconnect, the retry pressed during its opening status read': { through: 1, steps: [null, () => app.opened({ reopening: true }), apply, deal],
      expected: ['waiting', 'waiting', 'open'] },
    'reconnect, the loop already waiting': { steps: [null, null, apply, deal], expected: ['waiting', 'waiting', 'open'] },
    retry: { steps: [null, null, reconnect, apply, deal], expected: ['waiting', 'waiting', 'waiting', 'open'] },
    'retry, then the next decision': { steps: [null, apply, deal, reconnect], expected: ['waiting', 'waiting', 'open'] },
    'retry refused by the 503, then the reconnect': { refuse: true,
      steps: [null, async () => {
        assert.deepEqual({ phase: app.controller.state.phase, canRetry: app.controller.state.canRetry, receipt: rec.receipt().requestId },
          { phase: 'unreceived', canRetry: true, receipt: null }, 'the refused retry is offered again');
        await reconnect();
      }, null, apply, deal], expected: ['retry', 'waiting', 'waiting', 'open'] },
    'retry refused by the 503, its read held across the reconnect': { refuse: true, holdReads: true,
      steps: [null, async () => {
        assert.deepEqual({ held: relay.heldReads.length > 0, phase: app.controller.state.phase, receipt: rec.receipt().requestId },
          { held: true, phase: 'reconciling', receipt: null }, 'the controller\'s read after the 503 is held');
        relay.holdDetachedReads = false;
        await reconnect();
        assert.deepEqual({ phase: app.controller.state.phase, attached: app.attached }, { phase: 'reconciling', attached: true },
          'onopen ran while the controller\'s read was pending');
        if (app.connected()) await app.intervalOnAnswer();
      }, async () => {
        for (const arrival of relay.heldReads.splice(0)) arrival.resolve();
        await app.settled();
        assert.deepEqual({ phase: app.controller.state.phase, canRetry: app.controller.state.canRetry, connected: app.connected() },
          { phase: 'unreceived', canRetry: true, connected: true }, 'the held read found no receipt, and onopen connected the table');
        await app.intervalOnAnswer();
      }, apply, deal], expected: ['waiting', 'retry', 'waiting', 'open'] },
  }[order];
  relay.refuseAction = refuse; relay.holdDetachedReads = holdReads;
  if (through !== null) {
    assert.equal(await app.beginReopening({ through }), true, 'the transport was waiting to reconnect');
    assert.deepEqual({ held: app.openingHeld, canRetry: app.controller.state.canRetry, notice: noticeOf(app), connected: app.connected() },
      { held: 1, canRetry: true, notice: { code: 'GAME_PAUSED' }, connected: false },
      `the table, its reopening's read ${through + 1} on its way, still shows the refusal and offers the refused fold's retry`);
  } else if (order.startsWith('reconnect')) {
    await reconnect();
    assert.deepEqual({ phase: app.controller.state.phase, canRetry: app.controller.state.canRetry, notice: noticeOf(app), paused: rec.receipt().paused },
      { phase: 'unreceived', canRetry: true, notice: { code: 'GAME_PAUSED' }, paused: true }, 'the reconnected table still offers the retry while the gate is closed');
    await app.intervalOnAnswer();
  }
  // The loop resumes play: the gate opens. The manager then reports playing, and the journey starts its
  // poll.
  resumePlay(app, rec);
  if (order === 'reconnect, the loop already waiting') wait();
  const reads = relay.statusReads.length;
  const { answers, seen, result } = await pollAfterResume(app, clock, steps);
  const presses = 1 + expected.filter((answer) => answer === 'retry').length;
  assert.deepEqual(answers.map((answer) => (/^retry: /.test(answer) ? 'retry' : answer)), ['retry', ...expected]);
  assert.equal(seen.at(-1).ticks, 0, 'app.js\'s 2.5 s poll did not run');
  assert.deepEqual(app.table.clicks, [...driveClicks(), ...Array(presses).fill('action-retry')], 'the drive\'s fold, then the poll\'s presses of the retry');
  assert.deepEqual(result.retries, answers.filter((answer) => /^retry: /.test(answer)));
  assert.equal(app.posts.length, 1 + presses);
  assert.ok(app.posts.every((post) => util.isDeepStrictEqual(post, app.posts[0])), 'every retry is the refused fold\'s request');
  // The relay accepted the retry: on the reconnected stream it wrote 'hint-clear' first, and app.js read
  // the relay again (the delivered fold) before the next decision opened on that stream.
  assert.equal(app.hintClears, order.startsWith('reconnect') || refuse ? 1 : 0, 'a hint-clear when the relay accepted the retry on an attached stream');
  if (order.startsWith('reconnect')) {
    // The read that hint-clear started, before the loop applied the retry.
    const seenPhase = order === 'reconnect, the loop already waiting' ? 'delivered' : 'accepted';
    assert.ok(relay.statusReads.slice(reads).includes(seenPhase), `app.js read the retry ${seenPhase}: ${relay.statusReads.slice(reads)}`);
  }
  assert.deepEqual({ decisionId: app.controller.state.decisionId, disabled: app.controller.state.disabled, connected: app.connected() },
    { decisionId: NEXT.decisionId, disabled: false, connected: true });
  assertCleared(app);
  if (holdReads) {
    assert.deepEqual({ held: relay.heldReads.length, attaches: app.attaches - attaches }, { held: 0, attaches: 1 },
      'the held read settled, and the next decision opened on the stream the reconnect attached');
  }
  await stillOpen(app, relay, clock, { nextNote });
  app.close();
}
const PATH_ONE_ORDERS = ['reconnect', 'reconnect, the retry pressed during its opening read', 'reconnect, the retry pressed during its opening status read',
  'reconnect, the loop already waiting', 'retry', 'retry, then the next decision', 'retry refused by the 503, then the reconnect',
  'retry refused by the 503, its read held across the reconnect'];
// Each named order runs with the note's field left as the fold found it (empty, as the journey has it),
// with the player adding to it each time the table reopens, and with a note typed for the fold that the
// player clears once the table reopens, and with a note typed for the fold and left in its field; and the
// player folds the recovered decision with its field left as the table holds it (empty: the table clears
// the fold's note when it adopts the next decision), or with a note typed for it. (The order sweep folds
// with a typed note and leaves it, adds to it or clears it, and folds the recovered decision with its
// field left, cleared, or with a note typed for it.)
const TYPED_NOTE = 'folding to the 3-bet';
const NEXT_NOTE = 'too loose to defend this one';
const NOTE_EDITS = [['', {}], [', the note edited after each reopening, a note for the next decision', { editNote: 'append', nextNote: NEXT_NOTE }],
  [', a typed note cleared after the reopening', { note: TYPED_NOTE, editNote: 'clear' }],
  [', a typed note left in its field to the next decision', { note: TYPED_NOTE }]];
// Path 1's refused fold, the stream ended before the refusal reached the table, after the refusal and
// its reconciliation, or while that reconciliation's read was on its way.
const REFUSAL_DROPS = [['', {}], [', the stream dropped after the refusal', { dropAt: 'after the refusal' }],
  [', the stream dropped during the refusal\'s reconciliation', { dropAt: 'during the reconciliation' }]];
for (const order of PATH_ONE_ORDERS) {
  for (const [edited, edit] of NOTE_EDITS) {
    for (const [dropped, drop] of REFUSAL_DROPS) {
      test(`#383 path 1 (${order}${edited}${dropped}): app.js offers the refused fold's retry, the poll presses it through app.js's handler, and the next decision opens`, POLL,
        () => pathOne(order, { ...edit, ...drop }));
    }
  }
}

// Path 3 in eleven orders of the table's reconnect (the transport's next attempt and app.js's onopen), the
// loop applying the fold, and the poll's press of the retry:
//   - 'reconnect in the 503': onopen's snapshot read sees the fold's decision; the loop then applies the
//     fold, and connect()'s own read meets the app server's 503 while the engine replaces state.json
//     (tools/relay-access.js). The table is connected on the old view and offers the retry. The poll
//     presses it, the relay answers STALE_DECISION, and the controller goes idle on the old view: fold
//     enabled, the bar up, and the notice app.js renders for it. The poll waits on that notice; the relay
//     then broadcasts the view with no host decision, whose view change starts a read that settles, and
//     then the next decision, which opens.
//   - 'reconnect in the 503, overtaken': as above, but the next decision arrives while that read is
//     pending. observe() joins it (action-controller.js reconcile), and the read's older snapshot fails
//     STALE_SNAPSHOT, so the controller is left 'unknown' on the next decision with fold disabled; a later
//     view of the same decision only repaints. Only app.js's 2.5 s poll reads again and opens it.
//   - 'retry': the order the lost-response run recorded (PROBE_LOST in the review notes). The stream has
//     not reconnected when the poll finds the retry, so the retry meets STALE_DECISION on the disconnected
//     table (the old view, fold enabled, the notice shown, `#conn` off). Only then does onopen run; its
//     read finds the view with no host decision and connects the table, and the next decision opens.
//   - 'retry, then a refused stream request' and 'retry, then a failed opening read': as 'retry, then the
//     next decision', but the transport's first attempt after the retry fails: the app server answers its
//     stream request with RELAY_UNAVAILABLE, or onopen's own snapshot read meets that 503 and app.js's
//     onopen rejects. onerror (or onopen's failure) shuts input, so the poll waits. The case's clock then
//     runs through the transport's back-off (6 s: its fourth failure in a row): app.js's 2.5 s poll runs
//     on the disconnected table and reads nothing, and the transport's own timer makes the next attempt,
//     whose stream attaches and whose read opens the next decision.
//   - 'retry, then the next decision': as 'retry', but onopen's read finds the next decision.
//   - 'retry, answered after the reconnect': the poll presses the retry on the disconnected table, and the
//     relay's STALE_DECISION is still on its way when the stream reconnects: onopen's reads run while the
//     controller is sending, find the view with no host decision, and connect the table. The answer then
//     arrives, and the next decision opens.
//   - 'retry refused, its read held across the reconnect': the app server answers the retry with 503
//     RELAY_UNAVAILABLE (the relay never sees it), and the controller's read that follows is held on its
//     way while the stream reconnects: onopen's own reads run while the controller is reconciling, and
//     connect() joins the held read. The read is let go and settles, onopen connects the table on that
//     stream, and the next decision opens on it.
//   - 'reconnect after the fold applied': the loop applies the fold while the gate is still closed, and
//     the stream reconnects then: onopen's read finds hand 1's view with no host decision and
//     `paused: true`, so the table drops the fold's request and connect() leaves the controller 'paused'
//     with no retry. The gate opens, and the next decision, the first frame of hand 2, opens on that
//     stream.
//   - 'reconnect before the fold applied': onopen's reads find the fold delivered; input stays shut with
//     no retry. The loop then applies the fold while the gate is still closed: the view with no host
//     decision reaches the connected table, and the read it starts finds the gate closed. The gate opens,
//     and the next decision opens.
//   - 'reconnect before the fold applied, the gate opening across its read': as 'reconnect before the
//     fold applied', but the read the view with no host decision starts crosses the gate's opening: it
//     answers `paused: null` (the relay read the control file as the loop replaced it). The controller
//     ends the request and goes 'idle' on that view, connected; the gate is open from then, and the next
//     decision opens.
//   - 'reconnect before the fold drained': the fold came between two of the loop's polls
//     (test/host-fold-fault-resume.test.js path 3), so the resumed relay still holds it accepted when the
//     manager exposes it (tools/session-manager.js:593), before the pause barrier drains it
//     (tools/game-loop.js:8289). The stream reconnects then: onopen's reads find the fold accepted with
//     the gate closed, and input stays shut with no retry. The loop drains and applies the fold and the
//     gate opens, and the poll's first evaluation runs before the applied view's frame reaches the
//     table: it waits on the old view. The frame arrives, then the next decision opens.
// In every case the loop applies the fold before the gate opens (tools/game-loop.js:8292-8299, the pause
// barrier; :8193), and the gate opens before the poll starts: the manager reports playing after that
// (tools/session-manager.js:738-743), and the journey starts its poll only then
// (test/browser/lobby-session-journey.mjs:302). So the retry is pressed only once the fold is applied. `#383 app orders` below runs
// every order of these events, these and more. Across the named cases of both paths, onopen starts
// with the controller in each phase #383's paths reach when the stream reconnects: unknown, idle,
// sending, reconciling, unreceived and accepted. The others are not reached there. A drop puts the
// controller in 'unknown' (action-controller.js disconnect), so onopen starts in another phase only when
// the table's own request moved it while the table was disconnected: a POST's answer, or the read that
// follows a POST's failure. In these paths that read never finds the fold delivered or consumed (path
// 1's relay has not seen the refused retry, and path 3's retry comes after the fold is applied), never
// reads a closed gate (the poll presses only once it is open), and nothing here yields a rejection,
// which 'rejected' needs. ('paused' is reached inside onopen, by connect()'s own read, in 'reconnect
// after the fold applied'.)
// Path 3's orders in which the table read the fold admitted while connected, each with its schedule.
const LEARNED_ORDERS = {
  'reconnect after the fold read delivered': 'delivered',
  'reconnect after the fold read delivered, its answer lost first': 'delivered, lost first',
  'reconnect after the fold read delivered, its answer lost, the stream dropped during that loss\'s reconciliation': 'delivered, lost, its reconciliation on its way',
  'reconnect after the fold read delivered after its answer was lost': 'delivered after the loss',
};
async function pathThree(order, { note = '', editNote = null, nextNote = null, dropReconciling: dropped = null, admitted = null, outage = 1 } = {}) {
  const learned = Object.hasOwn(LEARNED_ORDERS, order) ? LEARNED_ORDERS[order] : null;
  const readDelivered = learned !== null;
  assert.ok(admitted === null || readDelivered, 'only a fold the table read admitted is set up as accepted or delivered');
  const dropReconciling = learned ?? dropped;
  const { clock, relay, app } = await lostFold({ admitted: order === 'reconnect before the fold drained' ? 'accepted' : (admitted ?? 'delivered'), note, dropReconciling, outage });
  if (editNote) app.editNoteOnReopening(editNote);
  // The loop applies the fold: the relay commits the view with no host decision, then the next
  // decision, and broadcasts each.
  const { rec } = relay;
  const applied = () => { applyDrained(app, rec); app.broadcast(); };
  const nextDecision = () => { app.commit(rec.publish(NEXT_VIEW, { abridged: true })); app.broadcast(); };
  const reconnect = async () => assert.equal(await app.reconnect(), true, 'the transport was waiting to reconnect');
  // The old view after the retry's STALE_DECISION: the bar up, fold enabled, and the notice shown. The
  // bare predicate the poll used before #383 takes this table as open. A player who presses fold there,
  // through app.js's own handler (both clicks when it arms itself), sends nothing, with the note field
  // empty as the journey leaves it or with a note typed in it: the relay has closed that decision. The
  // notice stays, and so it does when app.js's 2.5 s interval runs before the applied fold's view reaches
  // the table: the journey's poll keeps waiting on that view.
  const staleClicks = [];
  const staleShown = async () => {
    assert.deepEqual(app.notice(), { hidden: false, text: STALE }, 'app.js shows the STALE_DECISION notice');
    assert.equal(readTable(app, HOST_TURN_OPEN, clock), true, 'the old view shows the bar with fold enabled');
    for (const note of ['', 'typed on the closed decision']) {
      const before = app.posts.length, clicked = app.table.clicks.length, field = app.noteField(), left = field.value;
      field.value = note;
      app.driveFold(); staleClicks.push(...app.table.clicks.slice(clicked)); await app.settled();
      field.value = left;
      assert.deepEqual({ posts: app.posts.length, notice: app.notice() }, { posts: before, notice: { hidden: false, text: STALE } },
        `a press of fold on the closed decision sends nothing, and its notice stays (note ${JSON.stringify(note)})`);
    }
    if (app.connected()) await app.intervalOnAnswer();
    const read = run(resumePollScript(clock.now() + 60000), app.table.document, clock.now);
    assert.deepEqual({ notice: app.notice(), waiting: /^waiting/.test(read) },
      { notice: { hidden: false, text: STALE }, waiting: true }, `app.js's interval on the stale view leaves its notice, and the poll waits (${read})`);
  };
  let overtakenRead = null;
  const overtake = async () => {
    nextDecision();
    await app.settled();
    overtakenRead.resolve(); await app.settled();
    assert.deepEqual({ decisionId: app.controller.state.decisionId, phase: app.controller.state.phase, disabled: app.controller.state.disabled },
      { decisionId: NEXT.decisionId, phase: 'unknown', disabled: true }, 'the overtaken read fails as stale and leaves input shut');
    app.commit(rec.publish(rec.view)); app.broadcast();
  };
  // The last step: the attempt fails, the loop commits the next decision, and the transport waits out
  // its back-off on the case's clock.
  const failedAttempt = (where) => async () => { await staleShown(); await refusedAttempt(app, relay, where); nextDecision(); };
  const plans = {
    // The fold's view with no host decision is committed inside onopen; the relay broadcasts it later.
    'reconnect in the 503': { steps: [null, null, async () => { await staleShown(); app.broadcast(); }, nextDecision],
      expected: ['retry', `waiting: notice ${STALE}`, 'waiting', 'open'] },
    'reconnect in the 503, overtaken': { steps: [null, null, async () => { await staleShown(); relay.hold = overtakenRead = deferred(); app.broadcast(); }, overtake] },
    // The retry's STALE_DECISION is held on its way back; it reaches the connected table once the fold's
    // view with no host decision, broadcast, has the controller reconciling it (as that reconciliation's
    // read goes out), or idle on it.
    'reconnect in the 503, its retry answered late': { hold: true, late: 'reconciling', steps: [null, null, () => app.broadcast(), nextDecision],
      expected: ['retry', 'waiting', 'waiting', 'open'] },
    'reconnect in the 503, its retry answered late, once idle': { hold: true, late: 'idle', steps: [null, null, () => app.broadcast(), nextDecision],
      expected: ['retry', 'waiting', 'waiting', 'open'] },
    retry: { steps: [null, null, async () => { await staleShown(); return reconnect(); }, nextDecision],
      expected: ['retry', 'waiting: disconnected', 'waiting', 'open'] },
    'retry, then a refused stream request': { steps: [null, null, failedAttempt('stream')] },
    'retry, then a failed opening read': { steps: [null, null, failedAttempt('read')] },
    // The transport's attempt has begun but one of its opening's own reads is still on its way when the
    // poll first runs (its first, the snapshot, or the status read that follows it): the table, the mark
    // off and its stream down when the fold's answer was lost, still offers the retry, and the poll
    // presses it; the opening is then let through.
    'retry, pressed during the reconnect\'s opening read': { through: 0, steps: [null, () => app.opened({ reopening: true }), nextDecision],
      expected: ['retry', 'waiting', 'open'] },
    'retry, pressed during the reconnect\'s opening status read': { through: 1, steps: [null, () => app.opened({ reopening: true }), nextDecision],
      expected: ['retry', 'waiting', 'open'] },
    'retry, answered after the reconnect': { hold: true,
      steps: [null, reconnect, async () => assert.equal(await releaseAnswers(app, relay), true, 'the retry\'s answer was held'), nextDecision],
      expected: ['retry', 'waiting', 'waiting', 'open'] },
    // The retry's STALE_DECISION is held on its way back and reaches the table while one of the
    // reconnect's opening reads is on its way: its first, the controller still sending the retry on the
    // fold's decision (the only view it has), or the first after the opening's snapshot (the view with no
    // host decision) has the controller reconciling it.
    'retry, answered during the reconnect\'s opening read': { hold: true, late: 'opening:sending', lateOn: FOLD.decisionId,
      steps: [null, reconnect, nextDecision], expected: ['retry', 'waiting', 'open'] },
    'retry, answered during the reconnect\'s reconciling read': { hold: true, late: 'opening:reconciling', lateOn: null,
      steps: [null, reconnect, nextDecision], expected: ['retry', 'waiting', 'open'] },
    'retry refused, its read held across the reconnect': { refuse: true, holdReads: true,
      steps: [null, async () => {
        assert.ok(relay.heldReads.length > 0, 'the controller\'s read is held');
        relay.holdDetachedReads = false; await reconnect();
        if (app.connected()) await app.intervalOnAnswer();
      },
        async () => { for (const arrival of relay.heldReads.splice(0)) arrival.resolve(); await app.settled(); }, nextDecision],
      expected: ['retry', 'waiting', 'waiting', 'open'] },
    'retry, then the next decision': { steps: [null, null, async () => { await staleShown(); nextDecision(); return reconnect(); }],
      expected: ['retry', 'waiting: disconnected', 'open'] },
    'reconnect after the fold applied': { steps: [null, nextDecision], expected: ['waiting', 'open'] },
    // The fold's 'hint-clear' reconciliation read it delivered before the fault ended the stream (its
    // answer lost after the stream ended, or before): the table, its input shut, offers no retry, and the
    // poll waits; the loop applies the fold, the stream reconnects on the view with no host decision,
    // then the next decision.
    'reconnect after the fold read delivered': { drop: 'delivered', steps: [null, reconnect, nextDecision], expected: ['waiting', 'waiting', 'open'] },
    'reconnect after the fold read delivered, its answer lost first': { drop: 'delivered, lost first', steps: [null, reconnect, nextDecision],
      expected: ['waiting', 'waiting', 'open'] },
    'reconnect after the fold read delivered, its answer lost, the stream dropped during that loss\'s reconciliation': {
      drop: 'delivered, lost, its reconciliation on its way', steps: [null, reconnect, nextDecision], expected: ['waiting', 'waiting', 'open'] },
    'reconnect after the fold read delivered after its answer was lost': { drop: 'delivered after the loss', steps: [null, reconnect, nextDecision],
      expected: ['waiting', 'waiting', 'open'] },
    'reconnect before the fold applied': { steps: [null, nextDecision], expected: ['waiting', 'open'] },
    'reconnect before the fold applied, the gate opening across its read': { steps: [null, nextDecision], expected: ['waiting', 'open'] },
    // The applied view's frame reaches the table only after the poll's first evaluation.
    'reconnect before the fold drained': { steps: [null, () => app.broadcast(), nextDecision], expected: ['waiting', 'waiting', 'open'] },
  };
  const { steps, expected, hold = false, refuse = false, holdReads = false, late = null, lateOn = null, through = null } = plans[order];
  assert.equal(plans[order].drop ?? null, readDelivered ? dropReconciling : null, 'the fold was set up as the order has it');
  relay.holdAnswers = hold;
  if (late) {
    app.lateAt(late, FOLD.decisionId, {
      held: () => relay.answers.length > 0,
      release: () => { relay.holdAnswers = false; for (const arrival of relay.answers.splice(0)) arrival.resolve(); },
    });
  }
  relay.refuseAction = refuse; relay.holdDetachedReads = holdReads;
  const retried = !order.startsWith('reconnect after') && !order.startsWith('reconnect before');
  if (order.startsWith('reconnect in the 503')) {
    relay.applyAfterStatus = true;
    await reconnect();
    await app.intervalOnAnswer();
    relay.mode = 'up';
    assert.deepEqual({ decisionId: app.controller.state.decisionId, canRetry: app.controller.state.canRetry, connected: app.connected() },
      { decisionId: FOLD.decisionId, canRetry: true, connected: true }, 'the connected old view offers the retry');
  } else if (order.startsWith('retry')) {
    applied();
    if (through !== null) {
      assert.equal(await app.beginReopening({ through }), true, 'the transport was waiting to reconnect');
      assert.deepEqual({ held: app.openingHeld, canRetry: app.controller.state.canRetry, connected: app.connected() }, { held: 1, canRetry: true, connected: false },
        `the table, its reopening's read ${through + 1} on its way, still offers the lost fold's retry`);
    }
  } else if (readDelivered) {
    applied();
  } else if (order === 'reconnect after the fold applied') {
    applied();
    await reconnect();
    assert.deepEqual({ decisionId: app.controller.state.decisionId, phase: app.controller.state.phase, canRetry: app.controller.state.canRetry,
      requestId: app.controller.state.requestId, connected: app.connected() },
      { decisionId: null, phase: 'paused', canRetry: false, requestId: null, connected: true }, 'the view with no host decision drops the fold\'s request while the gate is closed');
  } else if (order === 'reconnect before the fold drained') {
    // No poll of the loop took the fold before the fault: the resumed relay still holds it accepted.
    assert.equal(rec.receipt().phase, 'accepted');
    await reconnect();
    assert.deepEqual({ decisionId: app.controller.state.decisionId, phase: app.controller.state.phase, canRetry: app.controller.state.canRetry,
      requestId: app.controller.state.requestId, disabled: app.controller.state.disabled, connected: app.connected() },
      { decisionId: FOLD.decisionId, phase: 'accepted', canRetry: false, requestId: app.posts[0].requestId, disabled: true, connected: true },
      'the accepted fold, read with the gate closed, keeps the request and shuts input with no retry');
    // The pause barrier drains the receipt and the loop applies the fold: the relay commits the view with
    // no host decision, its frame not yet sent. The gate then opens.
    applyDrained(app, rec);
  } else {
    await reconnect();
    assert.deepEqual({ phase: app.controller.state.phase, canRetry: app.controller.state.canRetry, disabled: app.controller.state.disabled },
      { phase: 'delivered', canRetry: false, disabled: true }, 'the delivered fold shuts input with no retry');
    const across = order.endsWith('across its read');
    relay.gateOpening = across ? 2 : 0;
    applied(); await app.settled();
    assert.deepEqual({ decisionId: app.controller.state.decisionId, phase: app.controller.state.phase, canRetry: app.controller.state.canRetry,
      requestId: app.controller.state.requestId, connected: app.connected(), nullReads: relay.nullReads },
      { decisionId: null, phase: across ? 'idle' : 'paused', canRetry: false, requestId: null, connected: true, nullReads: across ? 1 : 0 },
      across ? 'the applied fold ends the request on the read that crosses the gate\'s opening' : 'the applied fold ends the request while the gate is closed');
  }
  // The loop resumes play: the gate opens. The manager then reports playing, and the journey starts its
  // poll. (Where a read crossed the gate's opening, play has resumed already.)
  if (rec.playState === 'playing') app.broadcast(); else resumePlay(app, rec);
  const attaches = app.attaches;
  const { answers, seen, result } = await pollAfterResume(app, clock, steps);
  if (retried) assert.match(answers[0], /^retry: /);
  if (!expected && !order.endsWith('overtaken')) {
    // The failed attempt: input shut while the transport waits out its back-off, then the next decision.
    assert.equal(answers[1], 'waiting: disconnected');
    assert.equal(answers.at(-1), 'open');
    assert.ok(answers.slice(2, -1).every((answer) => answer === 'waiting'), answers.join(' | '));
    assert.ok(seen.at(-2).ticks >= 2, 'app.js\'s 2.5 s poll ran while the table was disconnected');
    assert.equal(relay.detachedReads, 0, 'no read while the table was disconnected');
    assert.equal(app.attaches - attaches, order.endsWith('stream request') ? 1 : 2, 'the transport\'s next attempt attached the stream again');
  } else if (order.endsWith('overtaken')) {
    assert.equal(answers[1], `waiting: notice ${STALE}`);
    assert.equal(answers.at(-1), 'open');
    assert.ok(answers.slice(2, -1).every((answer) => answer === 'waiting'), answers.join(' | '));
    // Input stays shut until the poll's first run, and that run opens it.
    assert.equal(seen.at(-2).ticks, 0, 'still waiting before the 2.5 s poll ran');
    assert.equal(seen.at(-1).ticks, 1, 'the 2.5 s poll opened the decision');
  } else {
    assert.deepEqual(retried ? answers.slice(1) : answers, retried ? expected.slice(1) : expected);
    assert.equal(seen.at(-1).ticks, 0, 'app.js\'s 2.5 s poll did not run');
  }
  if (late) {
    assert.deepEqual({ released: app.lateReleased, held: relay.answers.length }, { released: { phase: late, decisionId: lateOn }, held: 0 },
      `the retry's answer reached the table ${late} on ${lateOn ?? 'the view with no host decision'}`);
  }
  if (holdReads) {
    assert.deepEqual({ held: relay.heldReads.length, attaches: app.attaches - attaches }, { held: 0, attaches: 1 },
      'the held read settled, and the next decision opened on the stream the reconnect attached');
  }
  assert.deepEqual(app.table.clicks, [...driveClicks(), ...(retried ? ['action-retry'] : []), ...staleClicks],
    'the drive\'s fold, then the poll\'s press of the retry (and the presses of fold on the closed decision)');
  assert.deepEqual(result.retries, retried ? [answers[0]] : []);
  assert.equal(app.posts.length, retried ? 2 : 1);
  if (retried) assert.deepEqual(app.posts[1], app.posts[0], 'the retry is the lost fold\'s request');
  assert.equal(app.hintClears, 1, 'the relay wrote one hint-clear, when it accepted the fold');
  assert.deepEqual({ decisionId: app.controller.state.decisionId, notice: noticeOf(app), disabled: app.controller.state.disabled, connected: app.connected() },
    { decisionId: NEXT.decisionId, notice: null, disabled: false, connected: true });
  assertCleared(app);
  await stillOpen(app, relay, clock, { nextNote });
  app.close();
}
const PATH_THREE_ORDERS = ['reconnect in the 503', 'reconnect in the 503, overtaken', 'reconnect in the 503, its retry answered late',
  'reconnect in the 503, its retry answered late, once idle', 'retry', 'retry, then a refused stream request', 'retry, then a failed opening read',
  'retry, pressed during the reconnect\'s opening read', 'retry, pressed during the reconnect\'s opening status read',
  'retry, answered after the reconnect', 'retry, answered during the reconnect\'s opening read',
  'retry, answered during the reconnect\'s reconciling read', 'retry refused, its read held across the reconnect', 'retry, then the next decision', 'reconnect after the fold applied',
  ...Object.keys(LEARNED_ORDERS), 'reconnect before the fold applied',
  'reconnect before the fold applied, the gate opening across its read', 'reconnect before the fold drained'];
// Path 3's lost fold, the stream ended after its reconciliation failed, or while that reconciliation's
// read and the fold were both still on their way (its reads then failing, or answered with the fold
// admitted).
const LOSS_DROPS = [['', {}], [', the stream dropped while the fold\'s reconciliation is on its way', { dropReconciling: 'failed' }],
  [', the stream dropped while the fold\'s reconciliation is on its way, its reads answered', { dropReconciling: 'answered' }],
  [', the stream dropped after the fold\'s reconciliation failed, the fold on its way', { dropReconciling: 'failed, the fold on its way' }],
  [', the stream dropped while the lost fold\'s reconciliation is on its way', { dropReconciling: 'lost, its reconciliation on its way' }]];
// A fold the table read admitted: delivered (the loop waiting on the decision), or accepted (the fold
// between two of its polls).
const ADMISSIONS = [['', {}], [', read accepted', { admitted: 'accepted' }]];
for (const order of PATH_THREE_ORDERS) {
  for (const [edited, edit] of NOTE_EDITS) {
    for (const [dropped, drop] of Object.hasOwn(LEARNED_ORDERS, order) ? ADMISSIONS : LOSS_DROPS) {
      test(`#383 path 3 (${order}${edited}${dropped}): app.js's table reaches the next decision, and the poll opens it only there`, POLL,
        () => pathThree(order, { ...edit, ...drop }));
    }
  }
}
// A raise to face, in each shape, on the fold's decision and on the recovered next decision: each named
// order of paths 1 and 3, with each of its drops, so the raised decision reaches the table by every route
// those orders take (a publication, the reconnect's snapshot, a read), to the player's press of fold.
for (const [where, views] of RAISE_SETS) {
  for (const [path, orders, run] of [[1, PATH_ONE_ORDERS, pathOne], [3, PATH_THREE_ORDERS, pathThree]]) {
    for (const order of orders) {
      for (const [dropped, drop] of path === 1 ? REFUSAL_DROPS : Object.hasOwn(LEARNED_ORDERS, order) ? ADMISSIONS : LOSS_DROPS) {
        test(`#383 path ${path} (${order}${dropped}), ${where}: the poll opens the next decision, and fold sends the fold`, POLL,
          () => withViews(views, () => run(order, drop)));
      }
    }
  }
}
// Each named order of paths 1 and 3 on each of the catalogue's sets, so each decision the host can meet
// reaches the table as the fold's decision and as the recovered next decision, by every route those
// orders take, to the player's press of fold.
for (const [where, views] of [...SHAPE_SETS, ...POLICY_SETS]) {
  for (const [path, orders, run] of [[1, PATH_ONE_ORDERS, pathOne], [3, PATH_THREE_ORDERS, pathThree]]) {
    for (const order of orders) {
      test(`#383 path ${path} (${order}), ${where}: the poll opens the next decision, and fold sends the fold`, POLL,
        () => withViews(views, () => run(order)));
    }
  }
}
// Each named order of paths 1 and 3 with a longer outage, in each view set.
for (const [where, views] of [['', null], [', the fold\'s decision a free check', FREE_CHECK_VIEWS], [', the recovered next decision a free check', FREE_CHECK_NEXT_VIEWS]]) {
  for (const [path, orders, run] of [[1, PATH_ONE_ORDERS, pathOne], [3, PATH_THREE_ORDERS, pathThree]]) {
    for (const order of orders) {
      for (const [lasting, outage] of OUTAGES.slice(1)) {
        test(`#383 path ${path} (${order}${lasting})${where}: the table reconnects once the outage ends, and the next decision opens`, POLL,
          () => (views ? withViews(views, () => run(order, outage)) : run(order, outage)));
      }
    }
  }
}
// A free check (the host in the big blind, every AI seat calling) on the fold's decision
// (FREE_CHECK_VIEWS) or on the recovered next decision (FREE_CHECK_NEXT_VIEWS), as a journey whose
// button lands there meets it: the first press arms fold and sends nothing, the second sends the fold
// (FOLD_DRIVE; pressFold). Each named order of paths 1 and 3 runs on each, so the free-check decision
// reaches the table by every route those orders take (a publication, the reconnect's snapshot, a read),
// to the player's press on the next decision (stillOpen).
for (const [where, views] of [['the fold\'s decision', FREE_CHECK_VIEWS], ['the recovered next decision', FREE_CHECK_NEXT_VIEWS]]) {
  for (const [path, orders, run] of [[1, PATH_ONE_ORDERS, pathOne], [3, PATH_THREE_ORDERS, pathThree]]) {
    for (const order of orders) {
      for (const [edited, edit] of NOTE_EDITS) {
        for (const [dropped, drop] of path === 1 ? REFUSAL_DROPS : Object.hasOwn(LEARNED_ORDERS, order) ? ADMISSIONS : LOSS_DROPS) {
          test(`#383 path ${path} (${order}${edited}${dropped}), ${where} a free check: the second press sends the fold, and the next decision opens`, POLL,
            () => withViews(views, () => run(order, { ...edit, ...drop })));
        }
      }
    }
  }
}

// Every order of the events after resume, at the grain of the cases above, through app.js's code and
// app-transport.js's event stream (the same `appTable`, `refusedFold` and `lostFold`). The world's
// events, each at most once:
//   R  the transport's next attempt (its back-off timer fires): the relay attaches the stream and sends
//      every committed publication the table has not had; app.js's onopen reads the relay as it is
//      (while no stream is attached).
//   S  as R, but the app server answers the stream request itself with RELAY_UNAVAILABLE (the engine
//      replacing state.json; no stream): the transport calls onerror and onretry and waits to try again
//      (while no stream is attached, before R).
//   F  as R, but the stream attaches and onopen's own snapshot read meets that 503: app.js's onopen
//      rejects, and the transport calls onerror and onretry and waits to try again (likewise).
//   W  path 3: as R, but across the loop applying the fold: onopen's read sees the fold's decision, the
//      loop applies it, and connect()'s read meets the 503 (while no stream is attached and the fold is
//      not applied, before G).
//   A  the loop applies the fold; the relay commits the view with no host decision. Path 3 before G (the
//      pause barrier applies it); path 1 after T, the retry having reached the relay (the loop applies
//      the retry it took).
//   G  the loop resumes play: the relay's gate opens, and reads see `paused: false` (path 3 after A or W);
//      the loop publishes its view again, view-only, which reaches the attached stream at once, or, while
//      an earlier publication is still to come, behind it.
//   T  path 1: the loop, its resume-entry work done, waits on the host's decision: from then the relay
//      hands an accepted retry over at once, and one it accepted before is taken now ('delivered')
//      (after G).
//   N  the relay commits the host's next decision (after G and A).
//   D  the relay broadcasts the next committed publication of A, W or N to the attached stream (one the
//      attach did not already send), and with it the view-only ones before it.
//   P  the relay's answer to the poll's retry reaches the table. In a run with P the relay takes the retry
//      when it arrives, as in every run, but its answer is held on the way until P; in a run without P
//      it arrives before the next event. (After some evaluation: the poll presses the retry. A P that comes
//      before any retry was sent lets nothing through, and the run goes on to every final check.)
// A run is one order of these, cut into the stretches between the poll's evaluations. The first stretch
// runs before the poll starts, and holds G: the manager reports playing after the gate opens, and the
// journey starts its poll only then; reads before G see `paused: true`. Before each
// event there is no evaluation or one (a second in a row reads the same table, since an evaluation
// presses at most one offered retry and that retry is answered before the next evaluation). In path 1
// the first evaluation presses the retry and every later one only reads the table, while G, T, A and N
// move only the relay (A and N reach the table only through R, W or D) and app.js's 2.5 s poll does not
// run before the last event (runAppOrder checks both): so a later evaluation comes only before another
// event, since one right before G, T, A or N reads the same table as one right before the next event.
// After the last event the poll goes on as pollResumedTurn runs it, and the transport reconnects on its
// own clock.
// Bounds: every read settles before the next event (the order in which a read is still pending when the
// next decision arrives is the named 'reconnect in the 503, overtaken' case), and so does every POST but
// the retry's in a run with P. A run with P has, after the first evaluation, an evaluation before every
// event but P (in path 1, every one but P, G, T, A and N) (before P there is one or none): by then the poll has pressed the one retry it presses,
// so a later evaluation only reads the table; the runs without P place those evaluations every way,
// and the runs with P place the answer every way; the relay's
// stream ends once (before resume); one attempt at most fails after resume (S or F: a second failure
// repeats the same handlers and only lengthens the back-off). An event fires the transport's back-off
// timer at once, not at its time; the runs of app.js's 2.5 s poll this skips fall while the table is
// disconnected, where that poll reads nothing (its `booted` is false; the named failed-attempt cases
// run the clock through that window).
// A run passes as the journey needs: the poll says 'open' within its budget and only on the next
// decision (the controller on it, connected, fold enabled, no notice), and a later view of that decision
// keeps it open; every POST is the fold's request; the poll pressed at most one retry, and in path 1
// exactly one (the loop takes the fold only from it).
function* appOrders(path) {
  const walk = function* (state, letters) {
    const next = [];
    if (!state.attached) next.push('R');
    if (!state.attached && !state.failed) next.push('S', 'F');
    if (path === 3 && !state.attached && !state.applied) next.push('W');
    if (!state.applied && (path === 3 || state.waiting)) next.push('A');
    if (!state.open && (path === 1 || state.applied)) next.push('G');
    if (path === 1 && state.open && !state.waiting) next.push('T');
    if (!state.next && state.open && state.applied) next.push('N');
    if (state.queued > 0) next.push('D');
    if (!state.attached && !next.includes('R')) throw new Error('an order without a reconnect');
    if (state.attached && next.length === 0) { yield letters; return; }
    for (const letter of next) {
      const after = { ...state };
      // An attach sends everything committed so far.
      if (letter === 'R' || letter === 'W') { after.attached = true; after.queued = 0; }
      if (letter === 'S' || letter === 'F') after.failed = true;
      if (letter === 'G') after.open = true;
      if (letter === 'W' || letter === 'A') { after.applied = true; if (after.attached) after.queued += 1; }
      if (letter === 'T') after.waiting = true;
      if (letter === 'N') { after.next = true; if (after.attached) after.queued += 1; }
      if (letter === 'D') after.queued -= 1;
      yield* walk(after, letters + letter);
    }
  };
  for (const base of walk({ attached: false, failed: false, applied: false, open: false, waiting: false, next: false, queued: 0 }, '')) {
    // The order without P, then with P in each place.
    const orders = [base];
    for (let at = 0; at <= base.length; at += 1) orders.push(base.slice(0, at) + 'P' + base.slice(at));
    for (const letters of orders) {
      // Bit i set: an evaluation comes right before the i-th event.
      for (let mask = 0; mask < 2 ** letters.length; mask += 1) {
        const stretches = [[]];
        [...letters].forEach((letter, i) => { if (mask & (1 << i)) stretches.push([]); stretches.at(-1).push(letter); });
        // The gate opens before the poll starts.
        if (!stretches[0].includes('G')) continue;
        // Path 1: the loop applies the fold only from the retry, which an evaluation presses; no retry is
        // sent before the first evaluation.
        if (path === 1 && stretches[0].includes('A')) continue;
        // Path 1: the first evaluation presses the retry (runAppOrder checks it), and every later one
        // only reads the table. G, T, A and N move only the relay (A and N reach the table only through
        // R, W or D), so a later evaluation right before one of them reads the same table as one right
        // before the next other event: it comes only before those.
        const first = Math.log2(mask & -mask);
        const relayOnly = (letter) => path === 1 && 'GTAN'.includes(letter);
        if ([...letters].some((letter, i) => i > first && (mask & (1 << i)) && relayOnly(letter))) continue;
        const at = letters.indexOf('P');
        if (at >= 0) {
          if (stretches[0].includes('P')) continue;
          // A run with P: after the first evaluation, every event but P has an evaluation before it
          // (in path 1, every event but P that is not relay-only).
          if ([...letters].some((letter, i) => i > first && i !== at && !(mask & (1 << i)) && !relayOnly(letter))) continue;
        }
        yield stretches;
      }
    }
  }
}
async function runAppOrder(path, stretches) {
  let spread = 0;
  for (const letter of stretches.join('|')) spread = (spread * 31 + letter.charCodeAt(0)) % 9973;
  // The named cases fold with the note's field empty, as the journey does; these orders with a note typed.
  // By the spread below, path 3's orders are spread over the stream's end after the fold's
  // reconciliation failed and LOSS_DROPS's other points among the fold's own events; path 1's, over the
  // end before the refusal, after it, and during the refusal's reconciliation.
  const dropWhen = Math.floor(spread / (LATE_PHASES.length * 6));
  const dropReconciling = [null, 'failed', 'answered', 'failed, the fold on its way', 'lost, its reconciliation on its way'][dropWhen % 5];
  const dropAt = [null, 'after the refusal', 'during the reconciliation'][dropWhen % 3];
  // And over outages of one attempt, two, and twenty.
  const outage = [1, 2, 20][spread % 3];
  const { clock, relay, app } = path === 1 ? await refusedFold({ note: TYPED_NOTE, dropAt, outage }) : await lostFold({ note: TYPED_NOTE, dropReconciling, outage });
  const events = {
    R: () => app.reconnect(),
    S: async () => { relay.streamRefusal = 'RELAY_UNAVAILABLE'; await app.reconnect(); relay.streamRefusal = null; },
    F: async () => { relay.failNextRead = true; await app.reconnect(); relay.failNextRead = false; },
    W: async () => { relay.applyAfterStatus = true; await app.reconnect(); relay.applyAfterStatus = false; relay.mode = 'up'; },
    A: () => {
      if (path === 3) { applyDrained(app, relay.rec); return; }
      assert.ok(relay.rec.took(FOLD.decisionId), 'the loop took the retry before it applied it');
      app.commit(relay.rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId }));
    },
    G: () => resumePlay(app, relay.rec),
    T: () => relay.rec.wait(FOLD.decisionId),
    N: () => app.commit(relay.rec.publish(NEXT_VIEW, { abridged: true })),
    D: () => app.broadcast(1),
    // A P before any retry was sent, or after the held answer was let through late, lets nothing through:
    // the run goes on as the same run without P from here, and meets every final check (#396).
    P: () => releaseAnswers(app, relay),
  };
  relay.holdAnswers = stretches.some((stretch) => stretch.includes('P'));
  // By the same spread, a third of the orders leave the typed note alone, a third have the player add to
  // it each time the table reopens, and a third have the player clear it.
  const noteEdit = [null, 'append', 'clear'][Math.floor(spread / LATE_PHASES.length) % 3];
  if (noteEdit) app.editNoteOnReopening(noteEdit);
  // And half, by it too, fold the recovered decision with a note typed for it; the rest leave its field as
  // the table holds it, or clear it where the player has added to the note after a reopening (which may
  // have been after the table adopted the next decision).
  const nextNote = Math.floor(spread / (LATE_PHASES.length * 3)) % 2 === 1 ? NEXT_NOTE : noteEdit === 'append' ? '' : null;
  app.lateAt(LATE_PHASES[spread % LATE_PHASES.length], FOLD.decisionId, {
    held: () => relay.answers.length > 0,
    release: () => { relay.holdAnswers = false; for (const arrival of relay.answers.splice(0)) arrival.resolve(); },
  });
  const steps = stretches.map((stretch) => async () => { for (const letter of stretch) { await events[letter](); await app.settled(); } });
  try {
    const { answers, seen, result } = await pollAfterResume(app, clock, steps);
    if (path === 1) {
      assert.match(answers[0], /^retry: /, 'the first evaluation presses the retry');
      // The poll can open the next decision before the steps are spent (a read finds it first).
      assert.equal(seen.slice(0, steps.length).at(-1).ticks, 0, 'app.js\'s 2.5 s poll did not run before the last event');
    }
    assert.equal(relay.rec.decisionId, NEXT.decisionId, 'the relay holds the next decision');
    assert.deepEqual({ decisionId: app.controller.state.decisionId, notice: noticeOf(app), disabled: app.controller.state.disabled, connected: app.connected() },
      { decisionId: NEXT.decisionId, notice: null, disabled: false, connected: true }, 'the poll opened only the next decision');
    assertCleared(app);
    assert.ok(app.posts.every((post) => util.isDeepStrictEqual(post, app.posts[0])), 'every POST is the fold\'s request');
    assert.ok(result.retries.length <= 1 && app.posts.length === 1 + result.retries.length, `retries ${JSON.stringify(result.retries)}`);
    if (path === 1) assert.equal(result.retries.length, 1);
    await stillOpen(app, relay, clock, { lateAnswer: 'applied', nextNote });
  } finally { app.close(); }
}
// Each path's orders run on each view set, so each of the two host decisions the table shows after resume
// meets the orders with a call to face, with a free check, and with a raise to face (about 18 s for path
// 1 and 6 s for path 3 per set, locally).
// #397: the limit of one sweep is for a sweep that never ends, not for a slow runner: path 1's 2,272 orders
// took up to 59 s on a Windows runner that finished them, and over the 60 s they had on another.
const SWEEP = { timeout: 240000 };
for (const [where, views] of [['', JOURNEY_VIEWS], [', a free check on the fold\'s decision', FREE_CHECK_VIEWS], [', a free check on the recovered next decision', FREE_CHECK_NEXT_VIEWS],
  ...RAISE_SETS.map(([where, views]) => [`, ${where}`, views])]) {
  for (const path of [1, 3]) {
    test(`#383 app orders (path ${path}${where}): every order of the events after resume, through app.js and its event stream, opens the next decision and only it`, SWEEP, (t) => withViews(views, async () => {
      let runs = 0;
      const failures = [];
      for (const stretches of appOrders(path)) {
        runs += 1;
        const label = stretches.map((stretch) => stretch.join('')).join(' E ');
        try { await runAppOrder(path, stretches); } catch (error) { failures.push(`${label}: ${String(error?.message).split('\n')[0]}`); }
      }
      t.diagnostic(`path ${path}: ${runs} runs, ${failures.length} failures`);
      assert.deepEqual(failures.slice(0, 5), [], `path ${path}: ${failures.length} of ${runs} runs failed`);
    }));
  }
}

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

// #403: where the table and its action controller part ways, through app.js's own code (appTable). The
// relay is the recorded relay (relayRecording): its snapshot, its action status and its answer to each
// action. A case holds a status read on its way (`holdStatus`), plans the app server's refusal of a
// snapshot read (`snapshots`), and holds the answers to actions (`holdAnswers`).
function displayRelay() {
  const rec = relayRecording();
  const relay = { rec, snapshots: [], holdStatus: null, holdAnswers: false, answers: [], gate: null, forge: null, streamRefusals: [], attaches: [] };
  relay.network = (app) => async (endpoint, { signal, exchange } = {}, serve) => {
    // A case that checks the harness answers the next request for `forge.endpoint` itself, once.
    if (relay.forge && (endpoint === relay.forge.endpoint || relay.forge.endpoint === 'events?' && endpoint.startsWith('events?'))) { const { answer } = relay.forge; relay.forge = null; return answer(exchange, serve, signal); }
    // A planned refusal of the next stream: the app server's own, before the relay's headers (#397:
    // 409 APP_UNAVAILABLE, openUpstream's lost upstream socket, tools/app-server.js:71).
    if (endpoint.startsWith('events?') && relay.streamRefusals.length) return appRefusal(relay.streamRefusals.shift(), exchange);
    if (endpoint.startsWith('events?')) { relay.attaches.push(Number(new URLSearchParams(endpoint.split('?')[1]).get('after'))); return serve(endpoint, signal); }
    // A planned refusal of the next snapshot read: the app server's 503 while the relay it would pin is
    // replaced (tools/app-server.js:788).
    if (endpoint === 'snapshot') {
      if (relay.snapshots.shift() === 'refused') return appRefusal('RELAY_UNAVAILABLE', exchange);
      return rec.snapshot(exchange);
    }
    if (endpoint === 'action-status') {
      const hold = relay.holdStatus;
      if (hold && !hold.taken) { hold.taken = true; await hold.promise; }
      return rec.status(exchange);
    }
    if (endpoint === 'action') {
      // An action held on its way to the relay until the case lets it go.
      if (relay.gate) await relay.gate;
      const { answer, records, ok } = rec.action(exchange);
      if (ok) app().hintClear(records);
      return answered(relay, answer);
    }
    throw new Error(`unexpected request ${endpoint}`);
  };
  return relay;
}
// #397 b4: another page of the host's on the same relay (a second tab, or the page loaded again), opened.
async function anotherPage(relay, clock) {
  let page = null;
  page = appTable(relay.network(() => page), clock, relay.rec);
  await page.loading; await page.opened(); await page.settled();
  return page;
}
// The host's action on the open decision, a fold or a call, sent from another page while the case's own table does
// not know of it: the relay accepts it, and the loop takes it.
async function actElsewhere(relay, clock, action) {
  const { rec } = relay, { decisionId } = rec, page = await anotherPage(relay, clock);
  try {
    rec.wait(decisionId);
    const { sent } = await (action === 'fold' ? page.pressFold() : page.pressCall()); await sent; await page.settled();
    assert.deepEqual(page.posts.map((post) => pick(post, ['action', 'decisionId'])), [{ action, decisionId }], `the other page's ${action} of the decision`);
    assert.equal(rec.took(decisionId), true, 'and the loop takes it');
    relay.elsewhere = page.posts[0].requestId;
  } finally { page.close(); }
}
// Its fold of the first decision, which the loop applies: it publishes the view after it, whose frame this gives.
async function foldElsewhere(relay, clock) {
  await actElsewhere(relay, clock, 'fold');
  return relay.rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId });
}
// #397 b7: the game goes on from the view the relay holds (or from its start) to `to`, the host's own actions apart:
// the loop publishes the view of each of the engine's steps, and takes a participant's action before the step that
// plays it. The frames of those publications, in order.
function playTo(rec, to) {
  const { steps } = STEP_OF.get(to), frames = [];
  for (let i = rec.view === undefined ? 0 : STEP_OF.get(rec.view).at + 1; rec.view !== to; i += 1) {
    const { view, by } = steps[i], applied = rec.turn?.decisionId;
    if (applied !== undefined) { rec.wait(applied); rec.participantActs(by); }
    frames.push(rec.publish(view, { applied }));
  }
  return frames;
}
// A side publication with no view (tools/publish.js checkEnvelope :219-229 takes one), as the loop sends one
// while the game goes on: the coach note of hand `handNo`, finished, with its proof (publish-contract.js
// proofBearingCoachNote; the coach works in the background, so a note comes late). #397: each nearly as large
// as a publication may be (MAX_PUBLISH_BODY_BYTES), so the relay's replay history (1 MiB, server/server.js
// trimHistoryBudget) holds few of them; #397 b2: one note a hand, so the cases that fill it run late in the
// session (LATE_VIEWS). `text`: the note's own, where a case sets its size.
const sideNote = (handNo, text = `핸드 ${handNo} 코치 노트\n\n${'가'.repeat(21000)}`) => {
  // (#397 b3: its proof names the publication as the coach's queue does, tools/coach-control.js:1167-1170: the
  // game, the hand, the first generation, the note's digest.)
  const note = { handNo, text }, digest = payloadSha256(note);
  return { coach: [proofBearingCoachNote(note, { id: publicProofId(`${GAME_EPOCH}:${handNo}:1:${digest}`), payloadSha256: digest })] };
};
const shownDecision = (app) => JSON.parse(app.heldView())?.legal?.decisionId ?? null;

// #403 ①: app.js paints a read's snapshot only when it is not older than the last frame it applied
// (initializeController's onSnapshot), and a frame with no view moves that revision with no observe(). The
// relay's bounded replay history can drop the frame that opened the next decision: after a reconnect whose
// own read fails the table still shows the old decision; a poll then reads the next one, and a frame with no
// view overtakes that read's status. The controller must not take the skipped paint for a paint: the dock
// the table shows stays shut (a press of its fold sends nothing, never a fold of the decision not on
// screen), and the next poll, at the caught-up revision, paints the decision and opens it.
test('#403: a read whose paint app.js skips leaves the dock the table shows shut, and the next poll paints its decision', POLL, () => withViews(LATE_VIEWS, async () => {
  const clock = fakeClock();
  const relay = displayRelay(), { rec } = relay;
  let app = null;
  app = appTable(relay.network(() => app), clock, rec);
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    assert.deepEqual({ shown: shownDecision(app), decisionId: app.controller.state.decisionId, connected: app.connected(), dock: app.dock() },
      { shown: FOLD.decisionId, decisionId: FOLD.decisionId, connected: true, dock: { bar: true, shown: true, fold: true } });
    // The stream drops. While the table is away the relay commits the next decision, then side publications
    // with no view, until its replay history (server/server.js trimHistoryBudget) has dropped the next
    // decision's frame before the table attaches again. #397 b1: which frames it keeps is computed apart
    // (heldFrames), and after each publication an attach of the relay's replays exactly those (rec.attach):
    // it keeps the frame while the history fits 1 MiB, and drops it once it does not.
    // #397 b4: the decision it left open is the host's to end: the host folds it on another page meanwhile.
    app.drop(); await app.settled();
    // #397 b8: and the AI seats play the rest of the hand, and the next one up to the host.
    app.commit(await foldElsewhere(relay, clock));
    const played = playTo(rec, NEXT_VIEW), next = played.at(-1);
    for (const frame of played) app.commit(frame);
    const keeps = () => rec.held().held.some((frame) => frame.record === next.record);
    let n = 1;
    for (; keeps(); n += 1) {
      assert.ok(rec.attach(0).records.includes(next.record), 'the history still holds the next decision\'s frame');
      const side = rec.publish(undefined, sideNote(n)); app.commit(side);
      assert.equal(Object.hasOwn(frameData(side.record), 'view'), false, 'the side publication\'s frame carries no view');
    }
    assert.ok(!rec.attach(0).records.includes(next.record), 'the side publications pushed the next decision\'s frame out');
    const caughtUp = rec.revision;
    // The reconnect: onopen's snapshot is the next decision at the relay's revision; the controller's own
    // read of it is refused. Nothing is painted, and the replayed side publications move app.js to that revision.
    relay.snapshots = ['opening', 'refused'];
    assert.equal(await app.reconnect(), true, 'the transport reconnects');
    await app.settled();
    assert.deepEqual({ connected: app.connected(), revision: app.revision(), shown: shownDecision(app), decisionId: app.controller.state.decisionId, phase: app.controller.state.phase, fold: app.dock().fold },
      { connected: true, revision: caughtUp, shown: FOLD.decisionId, decisionId: NEXT.decisionId, phase: 'unknown', fold: false },
      'the table shows the old decision, shut; the controller holds the next');
    // The 2.5 s poll reads (unknown is polled): its snapshot is the next decision at that revision. Before
    // its status arrives the relay sends another side publication with no view.
    relay.holdStatus = deferred();
    clock.advance(2500); app.tick(); await app.settled();
    assert.equal(relay.holdStatus.taken, true, 'the poll\'s read waits for its status');
    app.commit(rec.publish(undefined, sideNote(n)));
    app.broadcast(); await app.settled();
    assert.equal(app.revision(), caughtUp + 1, 'the side publication moved app.js on');
    relay.holdStatus.resolve(); await app.settled();
    // app.js skipped the read's paint (older than the side publication): the table still shows the old decision,
    // and its dock is shut.
    assert.deepEqual({ shown: shownDecision(app), fold: app.dock().fold, phase: app.controller.state.phase },
      { shown: FOLD.decisionId, fold: false, phase: 'unknown' }, 'the dock the table shows stays shut, in a phase the poll reads again');
    app.driveFold(); await app.settled();
    assert.equal(app.posts.length, 0, 'a press on the dock the table shows sends nothing');
    // The next poll reads the next decision at revision 4 and paints it.
    clock.advance(2500); app.tick(); await app.settled();
    assert.deepEqual({ shown: shownDecision(app), phase: app.controller.state.phase, dock: app.dock() },
      { shown: NEXT.decisionId, phase: 'idle', dock: { bar: true, shown: true, fold: true } }, 'the next poll paints the next decision and opens it');
    const { sent } = await app.pressFold(); await sent; await app.settled();
    assert.deepEqual(app.posts.map(({ action, decisionId }) => ({ action, decisionId })), [{ action: 'fold', decisionId: NEXT.decisionId }],
      'one fold, of the decision the table shows');
  } finally { app.close(); }
}));

// #403 ②: when a tournament host's seat is out, the relay sends the host's stream a snapshot of the
// spectator's view (server/server.js sendCommitted :1273-1278), and renderSnapshot detaches the action
// controller. The last decision's notice must not stay on the spectator's table (table.css hides the status
// row in spectator mode, not the notice beside it), nor come back when a POST the detached controller still
// had on its way ends. #397 b6: the relay is the recorded relay here too, of a tournament with a participant
// (SPECTATOR_VIEWS): the host goes all-in on another page, and is out when that hand ends.
const watchedTable = (app) => ({ revision: app.revision(), role: JSON.parse(app.heldView()).viewerRole, controller: app.controller, bar: app.dock().bar, notice: app.notice() });
const SPECTATORS_TABLE = { role: 'spectator', controller: null, bar: false, notice: { hidden: true, text: '' } };
test('#403: entering spectator mode clears the last decision\'s notice, also when a POST of the detached controller ends after', POLL, (t) => withViews(SPECTATOR_VIEWS, async () => {
  // #397 b5: the fold meets the relay past its decision because what the relay wrote on the table's stream
  // meanwhile (the 'hint-clear' of the other page's actions, the frames) has not reached the table. Either it never
  // does: the connection is lost, and the spectator's snapshot is what the reconnect reads; or (`streamed`) it comes
  // late, in the relay's order, and the spectator's frame after it.
  const { OUT_VIEW, TURN_VIEW, OVER_VIEW } = SPECTATOR_VIEWS;
  assertNoTurn(OUT_VIEW, 'hand 2 is over'); assertNoTurn(OVER_VIEW, 'the game is over');
  // #397 b7: the relay's answers to the page's last reads of it: a host who watches is refused the status.
  const lastRead = (page, endpoint) => pick(page.answers.filter((answer) => answer.endpoint === endpoint).at(-1), ['status', 'text']);
  const NO_STATUS = { status: 403, text: JSON.stringify({ ok: false, code: 'SPECTATOR_READ_ONLY' }) };
  for (const [label, pending, replaced, streamed] of [
    ['the fold\'s refusal on the table when the spectator\'s snapshot arrives', false, false, false],
    ['the fold\'s POST on its way when the spectator\'s snapshot arrives', true, false, false],
    ['the fold\'s POST on its way when the spectator\'s snapshot arrives, answered once a reconnect attached another controller', true, true, false],
    ['the fold\'s POST on its way when the late stream brings the spectator\'s frame after those before it', true, false, true],
  ]) {
    await t.test(label, async () => {
      const { clock, relay, rec, app } = recordedTable();
      try {
        app.commit(rec.publish(FOLD_VIEW));
        await app.loading; await app.opened(); await app.settled();
        // The relay's decision moved on before the fold reached it (#397 b4: the host had folded it on another
        // page): holding another decision it answers
        // STALE_DECISION (server/action-receipts.js:356) while the host is still seated. Only then is the
        // hand that ended the host's seat committed (a POST after that meets the spectator guard first,
        // server/server.js handleAction's SPECTATOR_READ_ONLY).
        app.commit(await foldElsewhere(relay, clock)); for (const frame of playTo(rec, NEXT_VIEW)) app.commit(frame);
        relay.holdAnswers = pending;
        const { sent } = await app.pressFold();
        await app.settled();
        // (Only that answer is held.)
        relay.holdAnswers = false;
        if (!pending) {
          await sent; await app.settled();
          assert.deepEqual(app.notice(), { hidden: false, text: STALE }, 'the refusal\'s notice is on the old decision');
        }
        assert.equal(app.posts.length, 1, 'the fold reached the relay before the seat was out');
        assert.notEqual(app.posts[0].requestId, relay.elsewhere, 'a request of its own, not the other page\'s');
        const detached = app.controller;
        if (streamed) {
          app.catchUp(); await app.settled();
          assert.deepEqual({ shown: shownDecision(app), revision: app.revision(), same: app.controller === detached }, { shown: NEXT.decisionId, revision: 6, same: true }, 'the late records move the table to the next decision (the first, the other page\'s hint-clear, starts a read)');
        }
        await actElsewhere(relay, clock, 'call');
        app.commit(rec.publish(OUT_VIEW, { applied: NEXT.decisionId }));
        if (streamed) { app.catchUp(); await app.settled(); } else {
          app.drop(); await app.settled();
          assert.deepEqual({ shown: shownDecision(app), revision: app.revision(), notice: app.notice() },
            { shown: FOLD.decisionId, revision: 1, notice: pending ? { hidden: true, text: '' } : { hidden: false, text: STALE } }, 'the table still shows the old decision, with its notice');
          assert.equal(await app.reconnect(), true, 'the transport reconnects'); await app.settled();
          assert.deepEqual(app.marked, { role: 'spectator', notice: { hidden: true, text: '' } }, 'the reconnect\'s read makes it the spectator\'s, before the stream brings a frame');
          assert.deepEqual(lastRead(app, 'action-status'), NO_STATUS, 'and the relay refuses it the status of an action');
          const [spectators] = rec.frames.slice(-1);
          assert.deepEqual(app.delivered(), ['retry: 3000', spectators.record], 'the connection brings the spectator\'s frame, and no frame of the seat that is out');
          assert.deepEqual(rec.attach(spectators.revision).records, ['retry: 3000', spectators.record], 'as it would a table that had it');
        }
        assert.deepEqual(watchedTable(app), { revision: 7, ...SPECTATORS_TABLE }, 'the spectator\'s table has no dock and no notice');
        if (replaced) {
          // The game ends while the host watches, the stream lost; the reconnect attaches another controller to
          // the finished host's table (app.js onopen), and brings its seat's frames, also of the turn it watched.
          app.drop(); await app.settled();
          for (const frame of playTo(rec, OVER_VIEW)) app.commit(frame);
          assert.equal(await app.reconnect(), true, 'the transport reconnects');
          await app.settled();
          const ofTheSeat = rec.frames.slice(7).map(({ kept }) => kept);
          assert.deepEqual(app.delivered(), ['retry: 3000', ...ofTheSeat], 'the connection brings the finished host what it missed, as its seat\'s frames');
          assert.deepEqual(ofTheSeat.map((record) => Object.hasOwn(frameData(record), 'snapshot')), Array(4).fill(false), 'no snapshot of a spectator\'s among them');
          assert.deepEqual(relay.attaches.slice(-2), [1, 7], 'each attach asks for what comes after the last frame the table had');
          assert.ok(app.controller && app.controller !== detached, 'another controller is attached');
          assert.deepEqual({ ...watchedTable(app), controller: pick(app.controller.state, ['phase', 'decisionId', 'disabled']), shown: app.heldView() },
            { revision: 11, role: undefined, controller: { phase: 'idle', decisionId: null, disabled: true }, bar: false, notice: { hidden: true, text: '' }, shown: JSON.stringify(OVER_VIEW) },
            'the finished table, as the host sees it, has no dock and no notice');
        }
        if (pending) {
          assert.equal(await releaseAnswers(app, relay), true, 'the fold\'s answer was held');
          await sent; await app.settled();
          assert.deepEqual(app.notice(), { hidden: true, text: '' }, 'the detached controller\'s answer paints nothing, also on another controller\'s table');
        }
        assert.equal(app.posts.length, 1);
      } finally { app.close(); }
    });
  }
  // #397 b6: the notice on the table as the live stream brings the spectator's frame: no other record comes between.
  await t.test('the fold\'s refusal on the table when the live stream brings the spectator\'s frame', async () => {
    const { clock, relay, rec, app } = recordedTable();
    try {
      app.commit(rec.publish(FOLD_VIEW));
      await app.loading; await app.opened(); await app.settled();
      // #397 b7: the host has ten minutes from the publication: the snapshot it opens with says until when.
      assert.deepEqual(JSON.parse(lastRead(app, 'snapshot').text).turnDeadline, { decisionId: FOLD.decisionId, at: '2026-12-15T00:10:42.000Z' });
      rec.wait(FOLD.decisionId);
      const folded = await app.pressFold(); await folded.sent; await app.settled();
      app.commit(rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId })); for (const frame of playTo(rec, NEXT_VIEW)) app.commit(frame);
      app.catchUp(); await app.settled();
      // The host calls on another page; its own table, which does not have the call's hint-clear yet, folds, and
      // the relay refuses it: it holds the call (server/action-receipts.js accept).
      await actElsewhere(relay, clock, 'call');
      const { sent } = await app.pressFold(); await sent; await app.settled();
      // #397 b9: the relay's answer, as the table got it (server/server.js:1699).
      assert.deepEqual(lastRead(app, 'action'), { status: 409, text: JSON.stringify({ ok: false, code: 'ACTION_ALREADY_RECEIVED' }) }, 'the relay refuses the fold');
      const refused = { hidden: false, text: NOTICE_WORDS.ACTION_ALREADY_RECEIVED };
      assert.deepEqual(app.notice(), refused, 'the refusal\'s notice');
      app.catchUp(); await app.settled();
      assert.deepEqual({ shown: shownDecision(app), revision: app.revision(), notice: app.notice() }, { shown: NEXT.decisionId, revision: 6, notice: refused }, 'the hint-clear leaves it there');
      const out = rec.publish(OUT_VIEW, { applied: NEXT.decisionId });
      app.commit(out); app.catchUp(); await app.settled();
      assert.deepEqual(watchedTable(app), { revision: 7, ...SPECTATORS_TABLE }, 'the spectator\'s frame clears it');
      // The host watches the participant's turn, whose end its frame has, and the snapshot of a page it opens then:
      // hand 3 starts once the result of hand 2 has been shown, three streets and four seconds (:10136), and the AI
      // seat's call, a second later, opens the turn.
      const turn = playTo(rec, TURN_VIEW); for (const frame of turn) app.commit(frame);
      app.catchUp(); await app.settled();
      const { resultHold } = frameData(out.record).snapshot, shownMs = Date.parse(resultHold.until) - Date.parse(resultHold.startAt);
      assert.deepEqual([resultHold.runoutStreets, shownMs], [3, 4000 + 3 * PACE_PRESETS.normal.runoutStepMs]);
      const turnDeadline = { decisionId: legalFor(SAVED.get(TURN_VIEW).state).decisionId, at: new Date(Date.parse(resultHold.until) + PUBLICATIONS_APART_MS + ACTION_TIMEOUT_MS).toISOString() };
      assert.deepEqual(frameData(turn.at(-1).record).snapshot.turnDeadline, turnDeadline, 'the end of the turn it watches');
      assert.deepEqual(watchedTable(app), { revision: 9, ...SPECTATORS_TABLE });
      const second = await anotherPage(relay, clock);
      try {
        assert.deepEqual(pick(JSON.parse(lastRead(second, 'snapshot').text), ['revision', 'viewerRole', 'turnDeadline']), { revision: 9, viewerRole: 'spectator', turnDeadline });
        assert.deepEqual({ status: lastRead(second, 'action-status'), table: watchedTable(second) }, { status: NO_STATUS, table: { revision: 9, ...SPECTATORS_TABLE } });
      } finally { second.close(); }
      // The game ends on the same stream: the spectator's frame of the participant's all-in, then the AI seat's
      // call, for which the relay sends the host its seat's frame again, that one alone.
      const [raised, over] = playTo(rec, OVER_VIEW);
      app.commit(raised); app.commit(over); app.catchUp(); await app.settled();
      assert.deepEqual([raised, over].map(({ record, kept }) => record === kept), [false, true], 'the finished host is sent its seat\'s frame');
      assert.deepEqual({ ...watchedTable(app), shown: app.heldView() }, { revision: 11, ...SPECTATORS_TABLE, role: undefined, shown: JSON.stringify(OVER_VIEW) }, 'the finished table, as the host sees it');
      assert.equal(app.posts.length, 2);
    } finally { app.close(); }
  });
}));

// #397: what the relay writes that the earlier hand-made relay did not, and the browser's and the
// transport's meanings the harness did not have, each through app.js's own code on the recorded relay.
const frameData = (record) => JSON.parse(record.split('\n').find((line) => line.startsWith('data: ')).slice('data: '.length));
const pick = (value, keys) => Object.fromEntries(keys.filter((key) => Object.hasOwn(value, key)).map((key) => [key, value[key]]));
function recordedTable() {
  const clock = fakeClock();
  const relay = displayRelay(), { rec } = relay;
  let app = null;
  app = appTable(relay.network(() => app), clock, rec);
  return { clock, relay, rec, app };
}

test('#397: a timed tournament\'s level clock, the result hold and the level-up narration reach the table in the relay\'s frames and snapshots', POLL, () => withViews(TIMED_VIEWS, async () => {
  const { HAND2_VIEW, OVER_VIEW } = TIMED_VIEWS;
  assertNoTurn(APPLIED_VIEW, 'hand 1 is over'); assertNoTurn(OVER_VIEW, 'the game is over');
  const { clock, relay, rec, app } = recordedTable();
  // #397 b3: what the table holds of them once a frame has come, any read it starts held on its way so that
  // only the frame can have brought it. The table reads the relay after a frame only when the frame changes the
  // host's decision (action-controller.js observe): `reads`, and then what it holds once that read is answered.
  const held = (page = app) => ({ ...page.times(), log: page.log() });
  const brings = async (frame, expected, { reads }) => {
    const hold = app.holdRead();
    app.commit(frame); app.broadcast(); await app.settled();
    assert.deepEqual(held(), expected, `what the frame of revision ${frame.revision} brings the table`);
    assert.equal(hold.taken, reads, `whether the table reads after the frame of revision ${frame.revision}`);
    await hold.release(); await app.settled();
    if (reads) assert.deepEqual(held(), expected, `and a read after the frame of revision ${frame.revision}`);
  };
  // #397 b4: what a snapshot brings, on another page of the host's: it is away while the loop publishes, and
  // opens again at each revision. The relay replays it the frames it missed, which app.js keeps until the
  // opening is done and then skips, having painted the snapshot of their revision: so what it holds then is
  // what the snapshot brought over what it held before.
  let other = null;
  const snapshotBrings = async (revision, expected) => {
    if (other === null) other = await anotherPage(relay, clock);
    else { assert.equal(await other.reconnect(), true, 'the other page reconnects'); await other.settled(); }
    assert.deepEqual({ revision: other.revision(), ...held(other) }, { revision, ...expected }, `what the snapshot of revision ${revision} brings a page that missed its frame`);
    other.drop(); await other.settled();
  };
  try {
    // The loop's level clock (levelClockFlagFor, tools/game-loop.js:1777-1788): the level's length, what was
    // left of it at `at`, whether play time runs, and the next level's blinds.
    // #397 b6: each at its time from hand 1's start (timedPlayMs): level 0 began with it, level 1 with hand 2.
    const timedAt = (ms) => new Date(Date.parse('2026-12-15T00:00:00.000Z') + ms).toISOString(), levelMs = TIMED_LEVEL_MINUTES * 60_000;
    const clockAt = (level, ms) => ({ levelMs, remainingMs: Math.max(0, (level === 0 ? 0 : timedPlayMs(TIMED_RESUMED_AT)) + levelMs - timedPlayMs(ms)), at: timedAt(ms),
      running: ms < TIMED_PAUSED_AT || ms >= TIMED_RESUMED_AT, nextBlinds: blindsForLevel(level + 1, [25, 50]) });
    const opening = clockAt(0, 0);
    assert.throws(() => rec.publish(FOLD_VIEW), /a timed level's view carries its clock/, 'the recording takes no view of a timed level without it');
    const opened = rec.publish(FOLD_VIEW, { levelClock: opening });
    // The frame the relay wrote carries the clock as the loop sent it (server/server.js :1514).
    assert.ok(opened.record.startsWith('id: 1\n'), 'the frame of revision 1');
    assert.deepEqual(pick(frameData(opened.record), ['levelClock', 'resultHold', 'messages', 'events']), { levelClock: opening, events: EVENTS_OF.get(FOLD_VIEW) });
    app.commit(opened);
    await app.loading; await app.opened(); await app.settled();
    assert.deepEqual({ shown: shownDecision(app), dock: app.dock() }, { shown: FOLD.decisionId, dock: { bar: true, shown: true, fold: true } },
      'the table opens the decision of the frame that carries the clock');
    // The opening's snapshot carries it too, and the log: the step's public events.
    // A solo game has no turn deadline (tools/session-manager.js actionTimeoutMsFor): none on an open decision.
    const snapshot = JSON.parse(app.answers.find(({ endpoint }) => endpoint === 'snapshot').text);
    assert.deepEqual(pick(snapshot, ['revision', 'levelClock', 'resultHold', 'turnDeadline', 'log']),
      { revision: 1, levelClock: opening, resultHold: null, turnDeadline: null, log: EVENTS_OF.get(FOLD_VIEW) });
    assert.deepEqual(held(), { resultHold: null, levelClock: opening, log: EVENTS_OF.get(FOLD_VIEW) }, 'and the table holds them');
    // The host's fold ends the hand: the loop publishes its result with the hold, the clock going on.
    rec.wait(FOLD.decisionId);
    const { sent } = await app.pressFold(); await sent; await app.settled();
    const startAt = timedAt(118_000), resultHold = resultHoldOf(APPLIED_VIEW, startAt), ended = clockAt(0, 118_000);
    assert.deepEqual(resultHold, { handNo: 1, startAt, until: '2026-12-15T00:02:02.000Z', runoutStepMs: PACE_PRESETS.normal.runoutStepMs, runoutStreets: 0 }, 'four seconds, no street run out');
    const result = rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId, levelClock: ended });
    assert.deepEqual(pick(frameData(result.record), ['resultHold', 'levelClock', 'messages', 'actionAck']), { resultHold, levelClock: ended }, 'the frame carries the hold and the clock, and no acknowledgement');
    assert.deepEqual(pick(rec.current(), ['revision', 'resultHold', 'levelClock']), { revision: 2, resultHold, levelClock: ended });
    const folded = [...EVENTS_OF.get(FOLD_VIEW), ...EVENTS_OF.get(APPLIED_VIEW)];
    await brings(result, { resultHold, levelClock: ended, log: folded }, { reads: true });
    assert.deepEqual({ revision: app.revision(), bar: app.dock().bar, posts: app.posts.length }, { revision: 2, bar: false, posts: 1 });
    // The page loaded while the hold lasts has all three.
    await snapshotBrings(2, { resultHold, levelClock: ended, log: folded });
    // #397 b6: the hand's coach note comes while its result is shown (the loop starts its coach, then holds the
    // result: tools/game-loop.js:10125, :10136): a publication with no view. The relay holds what it held, and its
    // frame says so of the hold, and nothing of the clock, which only a view brings or clears.
    const noted = rec.publish(undefined, sideNote(APPLIED_VIEW.handNo, '핸드 1 코치 노트'));
    assert.deepEqual(pick(frameData(noted.record), ['view', 'resultHold', 'levelClock']), { resultHold });
    assert.deepEqual(pick(rec.current(), ['revision', 'resultHold', 'levelClock']), { revision: 3, resultHold, levelClock: ended });
    await brings(noted, { resultHold, levelClock: ended, log: folded }, { reads: false });
    await snapshotBrings(3, { resultHold, levelClock: ended, log: folded });
    // #397 b5: the host pauses while the result is shown, and goes on. No decision is open, so the pause holds at
    // once. The loop publishes the ended hand's view again, twice and view-only, which brings no hold (tools/
    // game-loop.js publishEnvelope :4741): with the level's clock still stopped (resumePlay :8444), and then
    // running (openPlayClock :8576). The relay keeps the hold it has of that hand, and the table with it.
    rec.pausing(); rec.paused();
    const stopped = clockAt(0, TIMED_RESUMED_AT - 1), running = clockAt(0, TIMED_RESUMED_AT);
    assert.deepEqual([ended, stopped, running].map((at) => pick(at, ['remainingMs', 'running'])), [{ remainingMs: 2000, running: true }, { remainingMs: 0, running: false }, { remainingMs: 0, running: true }],
      'the level\'s minutes are played when the pause holds');
    for (const [i, frame] of rec.resumePlay([stopped, running]).entries()) {
      const levelClock = [stopped, running][i];
      assert.deepEqual(pick(frameData(frame.record), ['resultHold', 'levelClock', 'events']), { resultHold, levelClock }, 'the hold of the hand, and the clock the loop sends');
      await brings(frame, { resultHold, levelClock, log: folded }, { reads: false });
    }
    await snapshotBrings(5, { resultHold, levelClock: running, log: folded });
    // The pause has ended the wait of the result (tools/game-loop.js pause :8426, :10136): hand 2 starts as play
    // resumes, a level up: the loop narrates it (tools/game-loop.js:10146), and the new level's clock runs.
    const raised = EVENTS_OF.get(HAND2_VIEW).find(({ type }) => type === 'level_up');
    const messages = [{ type: 'narration', code: 'LEVEL_UP', params: { sb: raised.sb, bb: raised.bb } }];
    const started = clockAt(1, TIMED_RESUMED_AT);
    assert.equal(started.remainingMs, levelMs, 'the whole of the new level');
    const next = rec.publish(HAND2_VIEW, { messages, levelClock: started });
    assert.deepEqual(pick(frameData(next.record), ['messages', 'levelClock', 'resultHold', 'events']), { messages, levelClock: started, events: EVENTS_OF.get(HAND2_VIEW) });
    const current = rec.current();
    assert.deepEqual(pick(current, ['revision', 'levelClock', 'resultHold']), { revision: 6, levelClock: started, resultHold: null }, 'the next view has no hold');
    assert.deepEqual(current.log.slice(-(EVENTS_OF.get(HAND2_VIEW).length + 1)), [...EVENTS_OF.get(HAND2_VIEW), ...messages], 'the log takes the step\'s events, then its narration');
    const leveled = [...folded, ...EVENTS_OF.get(HAND2_VIEW), ...messages];
    await brings(next, { resultHold: null, levelClock: started, log: leveled }, { reads: false });
    assert.deepEqual({ revision: app.revision(), bar: app.dock().bar, posts: app.posts.length }, { revision: 6, bar: false, posts: 1 });
    // Its snapshot has no hold: the page that held the last hand's lets it go.
    await snapshotBrings(6, { resultHold: null, levelClock: started, log: leveled });
    // The AI's call ends the hand and the game: the loop holds it as any other, three streets run out, but a
    // game that is over has no clock (levelClockFlagFor): the relay's frame clears the one shown.
    const overAt = timedAt(TIMED_RESUMED_AT + 10_000), finalHold = resultHoldOf(OVER_VIEW, overAt);
    assert.equal(finalHold.runoutStreets, 3, 'the board ran out in the step that ended the game');
    const over = rec.publish(OVER_VIEW, { at: overAt });
    assert.deepEqual(pick(frameData(over.record), ['resultHold', 'levelClock', 'events']), { resultHold: finalHold, levelClock: null, events: EVENTS_OF.get(OVER_VIEW) }, 'the frame clears the clock');
    assert.deepEqual(pick(rec.current(), ['revision', 'resultHold', 'levelClock']), { revision: 7, resultHold: finalHold }, 'a snapshot with no clock has no such key');
    // No frame of the game named a turn deadline (the real loop's solo game is checked in
    // host-fold-fault-resume.test.js), and the snapshot holds none.
    assert.deepEqual({ frames: rec.frames.map(({ record }) => Object.hasOwn(frameData(record), 'turnDeadline')), snapshot: rec.current().turnDeadline },
      { frames: Array(7).fill(false), snapshot: null });
    const finished = [...leveled, ...EVENTS_OF.get(OVER_VIEW)];
    await brings(over, { resultHold: finalHold, levelClock: null, log: finished }, { reads: false });
    assert.deepEqual({ revision: app.revision(), bar: app.dock().bar, posts: app.posts.length }, { revision: 7, bar: false, posts: 1 });
    // Its snapshot has no clock: the page that held the level's lets it go.
    await snapshotBrings(7, { resultHold: finalHold, levelClock: null, log: finished });
  } finally { other?.close(); app.close(); }
}));

test('#397: a fold the relay refuses while the loop closes the gate carries its cancellation, the status lists it, and the decision opens again with the gate', POLL, async () => {
  const { clock, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    // The loop's pause closes the gate (tools/game-loop.js pause); the app server still passes the action
    // on (its manager pausing, tools/app-server.js:721-725), and the relay refuses it with the proof of the
    // request's cancellation (server/server.js :1689-1701).
    rec.pausing();
    // Any read the table starts from here would be held on its way: what the table shows below comes from the
    // refusal's own proof (action-controller.js submit), not from a status read.
    const hold = app.holdRead();
    const { sent } = await app.pressFold(); await app.settled();
    const refused = app.answers.findLast(({ endpoint }) => endpoint === 'action');
    const [post] = app.posts;
    assert.deepEqual({ status: refused.status, body: JSON.parse(refused.text) },
      { status: 409, body: { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: FOLD.decisionId, requestId: post.requestId } } },
      'the refusal carries the proof of that request\'s cancellation');
    assert.deepEqual({ notice: app.notice(), phase: app.controller.state.phase, fold: app.dock().fold }, { notice: { hidden: false, text: CANCELLED }, phase: 'paused', fold: false },
      'the refusal\'s proof settles the request: the table says it was cancelled');
    assert.equal(hold.taken, false, 'and the proof alone: the table reads nothing after it');
    // And it alone releases the request (action-controller.js release): the controller holds none, and keeps
    // none for the next load.
    assert.deepEqual({ requestId: app.controller.state.requestId, canRetry: app.controller.state.canRetry, stored: app.stored() }, { requestId: null, canRetry: false, stored: {} },
      'the cancelled request is let go at once');
    await hold.release(); await sent;
    // #397 b4: the next poll reads the status, which lists the cancelled request (an array of request ids),
    // with the gate paused.
    const poll = app.holdRead();
    clock.advance(2500); app.tick(); await app.settled();
    assert.equal(poll.taken, true, 'the poll reads the relay');
    await poll.release();
    const read = app.answers.findLast(({ endpoint }) => endpoint === 'action-status');
    assert.deepEqual(pick(JSON.parse(read.text), ['decisionId', 'requestId', 'phase', 'cancelled', 'paused']),
      { decisionId: FOLD.decisionId, requestId: null, phase: 'unreceived', cancelled: [post.requestId], paused: true });
    assert.deepEqual({ notice: app.notice(), phase: app.controller.state.phase, fold: app.dock().fold }, { notice: { hidden: false, text: CANCELLED }, phase: 'paused', fold: false },
      'the table says the action was cancelled, and holds the decision while the game is paused');
    // The loop's barrier drains nothing (the relay accepted no action) and holds; then play resumes: the gate
    // opens. The next poll reads it, and the decision opens; the player's fold is a new request, which the
    // relay accepts.
    assert.equal(rec.drain(), false, 'the refused fold is not the loop\'s to take');
    rec.paused();
    resumePlay(app, rec);
    clock.advance(2500); app.tick(); await app.settled();
    assert.deepEqual({ phase: app.controller.state.phase, dock: app.dock() }, { phase: 'idle', dock: { bar: true, shown: true, fold: true } }, 'the decision opens again');
    const again = await app.pressFold(); await again.sent; await app.settled();
    assert.equal(app.posts.length, 2);
    assert.notEqual(app.posts[1].requestId, post.requestId, 'the new choice is a new request');
    assert.deepEqual(pick(rec.receipt(), ['requestId', 'phase', 'cancelled']), { requestId: app.posts[1].requestId, phase: 'accepted', cancelled: [post.requestId] });
    assert.deepEqual(Object.values(app.stored()).map((row) => JSON.parse(row).requestId), [app.posts[1].requestId], 'the controller keeps the request it holds, and only it');
  } finally { app.close(); }
});

test('#397: a fold the engine rejects: the relay\'s status carries the reason, and a new request of the decision lists the rejected one', POLL, async () => {
  const { clock, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    rec.wait(FOLD.decisionId);
    const first = await app.pressFold(); await first.sent; await app.settled();
    // The engine refuses the fold the loop took, which names a state version the engine has left
    // (VERSION_MISMATCH, engine/cli.js cmdStep :392, the one refusal a legal fold of the open decision can
    // meet): the loop reads the state again and publishes the decision again with the acknowledgement
    // rejected and its narration code (tools/game-loop.js handleUserTurn :8679-8681, :8592-8599). #397 b3: the
    // state was saved since with the decision still open, so the view it reads is the same but for the saved
    // version in its `legal` (engine/hand.js legalFor).
    const resynced = { ...FOLD_VIEW, legal: { ...FOLD_VIEW.legal, stateVersion: FOLD_VIEW.legal.stateVersion + 1 } };
    const again = rec.publish(resynced, { rejected: { decisionId: FOLD.decisionId, reason: 'VERSION_MISMATCH' }, messages: [{ type: 'narration', code: 'RESYNC', params: {} }] });
    app.commit(again); app.broadcast(); await app.settled();
    assert.deepEqual(pick(frameData(again.record).view.legal, ['decisionId', 'stateVersion']), { decisionId: FOLD.decisionId, stateVersion: FOLD.stateVersion + 1 }, 'the decision at the version the engine holds now');
    assert.equal(frameData(again.record).actionAck, undefined, 'the frame carries no acknowledgement: the table learns of it from the status');
    clock.advance(2500); app.tick(); await app.settled();
    assert.deepEqual({ notice: app.notice(), fold: app.dock().fold }, { notice: { hidden: false, text: NOTICE_WORDS.VERSION_MISMATCH }, fold: true },
      'the table says why, and the decision is open to choose again');
    const [rejected] = app.posts;
    assert.deepEqual(pick(rec.receipt(), ['decisionId', 'requestId', 'phase', 'reason', 'rejected']),
      { decisionId: FOLD.decisionId, requestId: rejected.requestId, phase: 'rejected', reason: 'VERSION_MISMATCH' });
    // The table's next fold of the decision is another request; the relay then lists the rejected one.
    rec.wait(FOLD.decisionId);
    const second = await app.pressFold(); await second.sent; await app.settled();
    const status = rec.receipt();
    assert.notEqual(status.requestId, rejected.requestId);
    assert.deepEqual(pick(status, ['phase', 'rejected']), { phase: 'delivered', rejected: [rejected.requestId] });
  } finally { app.close(); }
});

// #397 b8: here the table is sent every frame of the steps the #383 cases leave out (`abridged`), and shows each as
// the loop publishes it: no decision while the AI seats play, and the next one with the frame that opens it.
test('#397: a stream the relay ends cleanly after a frame: the transport attaches again after that frame, and the relay sends nothing the table has', POLL, async () => {
  const { relay, rec, app } = recordedTable();
  try {
    // #397 b8: the game from its start, every step of the engine's published: hand 1's deal and the AI seat that acts
    // before the host; once the host has folded, the rest of the hand; and hand 2's deal, the host's decision.
    for (const frame of playTo(rec, FOLD_VIEW)) app.commit(frame);
    await app.loading; await app.opened(); await app.settled();
    assert.deepEqual({ revision: app.revision(), shown: shownDecision(app) }, { revision: 2, shown: FOLD.decisionId });
    rec.wait(FOLD.decisionId);
    const first = await app.pressFold(); await first.sent; await app.settled();
    const shows = async (frame) => {
      app.commit(frame); app.broadcast(); await app.settled();
      const opens = rec.view === NEXT_VIEW;
      assert.deepEqual({ revision: app.revision(), view: app.heldView(), dock: pick(app.dock(), ['bar', 'fold']), posts: app.posts.length },
        { revision: frame.revision, view: JSON.stringify(rec.view), dock: { bar: opens, fold: opens }, posts: 1 }, `the table as the frame of revision ${frame.revision} leaves it`);
    };
    await shows(rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId }));
    while (rec.view !== NEXT_VIEW) await shows(...playTo(rec, viewAfter(rec.view)));
    const last = rec.revision;
    assert.equal(frameData(rec.frames.find(({ record }) => Object.hasOwn(frameData(record), 'resultHold')).record).view.handNo, 1, 'the result of hand 1 among them');
    // The relay ends the stream: the end of its body, after the last frame, with no error.
    app.end(); await app.settled();
    assert.equal(app.connected(), false, 'the table shows the stream ended');
    assert.equal(await app.reconnect(), true, 'the transport attaches again');
    await app.settled();
    assert.deepEqual(relay.attaches, [0, last], 'the next attach asks for the frames after the last one the table had');
    assert.deepEqual(rec.attach(last).records, ['retry: 3000'], 'and the relay writes none: the table has them all');
    assert.deepEqual({ connected: app.connected(), revision: app.revision(), shown: shownDecision(app), dock: app.dock() },
      { connected: true, revision: last, shown: NEXT.decisionId, dock: { bar: true, shown: true, fold: true } });
    // A record with no id moves no cursor: the relay accepts the fold of the next decision, its 'hint-clear'
    // (no id) is the last record on the stream when the stream ends, and the next attach still asks after
    // the last frame's revision (app-transport.js keeps the highest id it met).
    const clears = app.hintClears;
    const { sent } = await app.pressFold(); await sent; await app.settled();
    assert.equal(app.hintClears, clears + 1, 'the relay\'s hint-clear reached the stream');
    app.end(); await app.settled();
    assert.equal(await app.reconnect(), true); await app.settled();
    assert.deepEqual({ attaches: relay.attaches, connected: app.connected(), revision: app.revision() }, { attaches: [0, last, last], connected: true, revision: last },
      'the attach after a stream that ended on a hint-clear asks after the last frame');
  } finally { app.close(); }
});

test('#397: a stream the app server refuses before the relay\'s headers (409 APP_UNAVAILABLE) is an attempt the transport retries', POLL, async () => {
  const { relay, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    app.broadcast(); await app.settled();
    app.drop(); await app.settled();
    // The app server lost its upstream socket before the relay's headers (tools/app-server.js openUpstream
    // :70): its own refusal, a JSON body with the code, which the transport reads as a failed attempt and
    // not a fatal one.
    relay.streamRefusals = ['APP_UNAVAILABLE'];
    const attaches = app.attaches, before = reconnectingAttempt(app);
    assert.equal(await app.beginReopening(), true);
    await app.settled();
    assert.deepEqual({ refusals: relay.streamRefusals, attaches: app.attaches - attaches, connected: app.connected() }, { refusals: [], attaches: 0, connected: false });
    assert.equal(reconnectingAttempt(app), before + 1, 'the mark counts the refused attempt');
    assert.ok(app.answers.some(({ endpoint, status, text }) => endpoint.startsWith('events?') && status === 409 && text === JSON.stringify({ code: 'APP_UNAVAILABLE' })));
    // The next attempt attaches, after the frame the table had.
    assert.equal(await app.reconnect(), true); await app.settled();
    assert.deepEqual({ attaches: relay.attaches, connected: app.connected(), dock: app.dock() }, { attaches: [0, 1], connected: true, dock: { bar: true, shown: true, fold: true } });
  } finally { app.close(); }
});

test('#397: a fold the relay accepted whose frame comes late: the polls that read the relay meanwhile close its decision, and the late frame changes nothing', POLL, async () => {
  const { clock, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    rec.wait(FOLD.decisionId);
    const { sent } = await app.pressFold(); await sent; await app.settled();
    // The loop applies the fold and the relay commits the view after it; its frame is late on the stream.
    // Meanwhile the controller's polls read the relay, which no longer holds the decision.
    app.commit(rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId }));
    for (let poll = 0; poll < 4; poll += 1) { clock.advance(2500); app.tick(); await app.settled(); }
    // The log has each step's events once: the snapshot brought the fold's, and the frame must not again.
    const after = { revision: 2, bar: false, retry: false, posts: 1, log: [...EVENTS_OF.get(FOLD_VIEW), ...EVENTS_OF.get(APPLIED_VIEW)] };
    assert.ok(EVENTS_OF.get(APPLIED_VIEW).some(({ type, playerId }) => type === 'action' && playerId === HOST_ID), 'the fold\'s own event is among them');
    const shown = () => ({ revision: app.revision(), bar: app.dock().bar, retry: app.offered('action-retry'), posts: app.posts.length, log: app.log() });
    assert.deepEqual(shown(), after, 'a poll\'s snapshot closed the decision, with no retry of the accepted fold and no other action');
    app.broadcast(); await app.settled();
    assert.deepEqual(shown(), after, 'the late frame, of a revision the table has, changes nothing');
  } finally { app.close(); }
});

// The same late frame while no newer snapshot can be read: the poll's read is held on its way. The frame
// itself must bring the table on.
test('#397: a late frame alone closes the accepted fold\'s decision while no newer snapshot is read', POLL, async () => {
  const { clock, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    rec.wait(FOLD.decisionId);
    const { sent } = await app.pressFold(); await sent; await app.settled();
    app.commit(rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId }));
    const hold = app.holdRead();
    clock.advance(2500); app.tick(); await app.settled();
    assert.deepEqual({ held: hold.taken, revision: app.revision(), decision: app.controller.state.decisionId, fold: app.dock().fold, retry: app.offered('action-retry'), posts: app.posts.length, log: app.log() },
      { held: true, revision: 1, decision: FOLD.decisionId, fold: false, retry: false, posts: 1, log: EVENTS_OF.get(FOLD_VIEW) }, 'before the frame the table holds the fold\'s decision, shut, its poll unanswered');
    app.broadcast(); await app.settled();
    // #397 b3: the frame brings the fold's events too, once: the log has them before any snapshot does.
    const after = { revision: 2, bar: false, posts: 1, log: [...EVENTS_OF.get(FOLD_VIEW), ...EVENTS_OF.get(APPLIED_VIEW)] };
    const shown = () => ({ revision: app.revision(), bar: app.dock().bar, posts: app.posts.length, log: app.log() });
    assert.deepEqual(shown(), after, 'the late frame closes the decision');
    await hold.release();
    assert.deepEqual(shown(), after, 'and the held read, answered at last, changes nothing');
  } finally { app.close(); }
});

test('#397: a request id the relay refuses (braces in it) is answered 400 BAD_ACTION, and the relay holds no receipt', POLL, async () => {
  const { rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    // The page's own fetch, as appFetch sends it (the token and the game's epoch), with the open decision and
    // an open gate: only the request id is wrong.
    const response = await app.pageFetch(`${GAME_ROUTE}action`, { method: 'POST',
      headers: { authorization: 'Bearer token-383', 'x-game-epoch': GAME_EPOCH, 'content-type': 'application/json' },
      body: JSON.stringify({ decisionId: FOLD.decisionId, requestId: '{1f262d34-3b42-4950-975e-656c737a8188}', action: 'fold' }) });
    assert.deepEqual({ status: response.status, body: JSON.parse(await response.text()) }, { status: 400, body: { ok: false, code: 'BAD_ACTION' } });
    assert.deepEqual(pick(rec.receipt(), ['decisionId', 'requestId', 'phase']), { decisionId: FOLD.decisionId, requestId: null, phase: 'unreceived' });
  } finally { app.close(); }
});

test('#397: the page\'s fetch as a browser\'s: an abort rejects it with an AbortError and sends nothing, and a body is read once', POLL, async () => {
  const { relay, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    const headers = { authorization: 'Bearer token-383', 'x-game-epoch': GAME_EPOCH };
    const isAbort = (error) => error instanceof DOMException && error.name === 'AbortError';
    const arrived = app.arrivals;
    // Aborted before it is sent: rejected at once, and nothing reaches the network.
    await assert.rejects(app.pageFetch(`${GAME_ROUTE}snapshot`, { headers, signal: AbortSignal.abort() }), isAbort);
    assert.equal(app.arrivals, arrived, 'an aborted request is not sent');
    // #397 b1: aborted in the same turn as the call, while the request is being prepared: rejected, not sent.
    {
      const controller = new AbortController();
      const pending = app.pageFetch(`${GAME_ROUTE}action`, { method: 'POST', signal: controller.signal,
        headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ decisionId: FOLD.decisionId, requestId: randomUUID(), action: 'fold' }) });
      controller.abort();
      await assert.rejects(pending, isAbort);
      await app.settled();
      assert.deepEqual([app.arrivals, pick(rec.receipt(), ['requestId', 'phase'])], [arrived, { requestId: null, phase: 'unreceived' }], 'the fold never left for the relay');
    }
    // Aborted while a read is held on its way out: rejected at once, and the read never reaches the relay,
    // even once the way is clear.
    {
      const controller = new AbortController(), hold = app.holdRead();
      const pending = app.pageFetch(`${GAME_ROUTE}snapshot`, { headers, signal: controller.signal });
      await app.settled();
      assert.equal(hold.taken, true, 'the read is held on its way out');
      controller.abort();
      await assert.rejects(pending, isAbort);
      await hold.release();
      assert.equal(app.arrivals, arrived, 'the held read was never sent');
    }
    // Aborted after the response came, before its body is read: the body's read rejects.
    {
      const controller = new AbortController();
      const response = await app.pageFetch(`${GAME_ROUTE}snapshot`, { headers, signal: controller.signal });
      assert.deepEqual([app.arrivals, response.status, response.headers.get('content-type')], [arrived + 1, 200, JSON_CONTENT_TYPE]);
      controller.abort();
      await assert.rejects(response.json(), isAbort, 'an aborted response\'s body is not read');
    }
    // A body read once: a second text() or json() rejects with the table realm's TypeError.
    const response = await app.pageFetch(`${GAME_ROUTE}snapshot`, { headers });
    assert.equal((await response.json()).revision, 1);
    assert.equal(response.bodyUsed, true);
    for (const read of [() => response.json(), () => response.text()]) {
      await assert.rejects(read(), (error) => error.name === 'TypeError' && !(error instanceof TypeError), 'the table realm\'s TypeError');
    }
    // #397 b3: a read that left the page, held on its way to the relay: given up there, it never reaches the
    // relay; not given up, the relay answers it.
    const { read } = rec, reached = [];
    rec.read = (...args) => { const answer = read(...args); reached.push(args[0]); return answer; };
    for (const [givenUp, relayReads] of [[true, []], [false, ['status']]]) {
      const controller = new AbortController();
      relay.holdStatus = deferred();
      const pending = app.pageFetch(`${GAME_ROUTE}action-status`, { headers, signal: controller.signal });
      pending.catch(() => {});
      await app.settled();
      assert.equal(relay.holdStatus.taken, true, 'the read is on its way to the relay');
      if (givenUp) { controller.abort(); await assert.rejects(pending, isAbort); }
      relay.holdStatus.resolve(); await app.settled();
      assert.deepEqual(reached.splice(0), relayReads, givenUp ? 'the relay never got the read the page gave up' : 'the relay answered the read');
      if (!givenUp) assert.equal((await pending).status, 200);
    }
  } finally { app.close(); }
});

// The controller gives an action 8 s (action-controller.js bounded), then aborts its request.
test('#397: an action whose time runs out after the relay received it is aborted, and the table learns from the relay that it was accepted', POLL, async (t) => {
  // The table's modules take their timers from the page as it is made.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { relay, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    relay.holdAnswers = true;
    const { sent } = await app.pressFold(); await app.settled();
    let ended = false; void sent.then(() => { ended = true; });
    const { requestId } = app.posts[0];
    const actionAnswers = () => app.answers.filter(({ endpoint }) => endpoint === 'action').length;
    // The relay's 'hint-clear' came before the answer, and the read it starts already finds the receipt.
    const accepted = { receipt: { requestId, phase: 'accepted' }, phase: 'accepted', retry: false, posts: 1, answers: 0 };
    const shown = () => ({ receipt: pick(rec.receipt(), ['requestId', 'phase']), phase: app.controller.state.phase, retry: app.offered('action-retry'), posts: app.posts.length, answers: actionAnswers() });
    assert.deepEqual({ ...shown(), notice: app.notice() }, { ...accepted, notice: { hidden: true, text: '' } }, 'the fold reached the relay, its answer held');
    t.mock.timers.tick(7999); await app.settled();
    assert.equal(ended, false, 'the action still has its time');
    t.mock.timers.tick(1); await sent; await app.settled();
    assert.deepEqual({ ...shown(), notice: app.notice() }, { ...accepted, notice: { hidden: false, text: UNCONFIRMED } }, 'the abort loses the answer, and takes back nothing the relay received');
    // The answer comes at last, to a request the page has let go of.
    assert.equal(await releaseAnswers(app, relay), true, 'the answer was still held');
    assert.deepEqual(shown(), accepted, 'the page never gets the aborted request\'s answer');
  } finally { app.close(); }
});

// #397 b2: the same time running out while the fold is still on its way to the relay: the app server ends its
// own request when the page's connection closes (tools/app-server.js:767), and the relay never receives it.
test('#397: an action whose time runs out on its way to the relay never reaches it, and the table offers the same request again', POLL, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { relay, rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    const arrival = deferred(); relay.gate = arrival.promise;
    const { sent } = await app.pressFold(); await app.settled();
    t.mock.timers.tick(8000); await sent; await app.settled();
    const [post] = app.posts;
    const shown = () => ({ receipt: pick(rec.receipt(), ['requestId', 'phase']), phase: app.controller.state.phase, retry: app.offered('action-retry'), notice: app.notice(), posts: app.posts.length, hintClears: app.hintClears });
    const unreceived = { receipt: { requestId: null, phase: 'unreceived' }, phase: 'unreceived', retry: true, notice: { hidden: false, text: UNCONFIRMED }, posts: 1, hintClears: 0 };
    assert.deepEqual(shown(), unreceived, 'the table asks the relay, which has no receipt of the fold, and offers it again');
    arrival.resolve(); relay.gate = null; await app.settled();
    assert.deepEqual(shown(), unreceived, 'the request the page gave up does not reach the relay once its way is clear');
    // The retry is the same request, and the relay takes it.
    app.clickRetry(); await app.settled();
    assert.deepEqual(app.posts, [post, post]);
    assert.deepEqual(pick(rec.receipt(), ['requestId', 'phase']), { requestId: post.requestId, phase: 'accepted' });
  } finally { app.close(); }
});

// What a loop that failed with the host's fold in hand leaves the relay, and what the resumed session's relay
// on the same store answers: the fold it had delivered is handed over again (tools/game-loop.js
// pauseBarrier :8537-8547, server/action-receipts.js deliver). And a status read that meets the control
// file as the loop replaces it (tools/session-control.js:19-20, :40-46) does not know the gate: `paused` is null.
test('#397: the relay hands a delivered fold to the resumed loop again, and does not know the gate while its file is replaced', POLL, async () => {
  const { rec, app } = recordedTable();
  try {
    app.commit(rec.publish(FOLD_VIEW));
    await app.loading; await app.opened(); await app.settled();
    rec.wait(FOLD.decisionId);
    const { sent } = await app.pressFold(); await sent; await app.settled();
    const { requestId } = app.posts[0];
    const receipt = () => pick(rec.receipt(), ['requestId', 'phase', 'paused']);
    assert.deepEqual({ took: rec.took(FOLD.decisionId), receipt: receipt() }, { took: true, receipt: { requestId, phase: 'delivered', paused: false } });
    // #397 b5: a pause closes the gate: the read that meets the write of it, and the next one.
    rec.unreadable();
    assert.deepEqual(receipt(), { requestId, phase: 'delivered', paused: null }, 'the gate is unknown while its file is replaced');
    rec.pausing();
    assert.deepEqual(receipt(), { requestId, phase: 'delivered', paused: true }, 'and closed once it has been');
    // Then the loop fails. The resumed session's relay: the new loop has taken nothing, and republishes the view.
    app.drop(); await app.settled();
    app.commit(rec.restart());
    assert.deepEqual({ took: rec.took(FOLD.decisionId), receipt: receipt() }, { took: false, receipt: { requestId, phase: 'delivered', paused: true } }, 'the receipt outlives the relay');
    assert.equal(rec.drain(), true, 'the resumed loop drains the fold');
    assert.deepEqual({ took: rec.took(FOLD.decisionId), receipt: receipt() }, { took: true, receipt: { requestId, phase: 'delivered', paused: true } });
    app.commit(rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId }));
    rec.paused();
    resumePlay(app, rec);
    assert.equal(await app.reconnect(), true, 'the transport reconnects to the resumed relay');
    await app.settled();
    assert.deepEqual({ revision: app.revision(), bar: app.dock().bar, retry: app.offered('action-retry'), posts: app.posts.length },
      { revision: rec.revision, bar: false, retry: false, posts: 1 }, 'the table shows the fold applied, sent once');
  } finally { app.close(); }
});

// #397: the provenance checks, each shown to catch what it is for: a stream record the relay did not write
// (made by hand, or written in another history) or delivered out of its order, a stream served for another
// request, an answer with no recording behind it or one that is not what the relay gave that request (for
// another request, of another kind, from before it arrived, or edited), and an app server refusal of a
// request the relay saw. Several of these fail the table's fetch, which app.js swallows as a failed read.
test('#397: what did not come from the recorded relay or the app server is reported at the next settle', POLL, async (t) => {
  const other = relayRecording();
  const elsewhere = other.publish(NEXT_VIEW);
  for (const [label, act, reported] of [
    ['a frame made by hand', ({ app }) => app.forge(`id: 2\ndata: ${JSON.stringify({ view: NEXT_VIEW })}`), /a stream record the relay did not write/],
    ['a frame of another history', ({ app }) => app.forge(elsewhere.record), /a stream record the relay did not write/],
    // The status read app.js starts when the relay's 'hint-clear' for the accepted fold arrives.
    ['a status read answered with no recording (a cancellation made up)', ({ relay, app }) => { relay.forge = { endpoint: 'action-status', answer: () => ({ status: 200, text: JSON.stringify({ ok: true, decisionId: FOLD.decisionId, requestId: null, phase: 'unreceived', cancelled: ['x'], paused: false }) }) }; app.clickFold(); }, /an answer of no known source/],
    ['a status read answered with a relay answer copied and edited', ({ relay, rec, app }) => { relay.forge = { endpoint: 'action-status', answer: (exchange) => ({ ...rec.status(exchange), text: '{}' }) }; app.clickFold(); }, /an answer of no known source/],
    ['a status read answered with an app server refusal copied and edited', ({ relay, app }) => { relay.forge = { endpoint: 'action-status', answer: (exchange) => ({ ...appRefusal('RELAY_UNAVAILABLE', exchange), status: 200, text: '{}' }) }; app.clickFold(); }, /an answer of no known source/],
    ['a stream copied and given another body', async ({ relay, app }) => {
      relay.forge = { endpoint: 'events?', answer: (exchange, serve, signal) => ({ ...serve(exchange.endpoint, signal), body: new ReadableStream() }) };
      app.drop(); await app.settled(); await app.reconnect();
    }, /an answer of no known source/],
    ['an action answered with the relay\'s answer to another body', ({ relay, rec, app }) => {
      relay.forge = { endpoint: 'action', answer: (exchange) => rec.action({ ...exchange, body: JSON.stringify({ ...JSON.parse(exchange.body), action: 'call' }) }).answer }; app.clickFold();
    }, /a relay answer recorded for another request/],
    ['an action whose body is changed on its way to the relay', ({ relay, rec, app }) => { relay.forge = { endpoint: 'action', answer: (exchange) => { exchange.body = '{}'; return rec.action(exchange).answer; } }; app.clickFold(); }, /a failure inside the page's fetch: Cannot assign to read only property/],
    ['a status read answered with the relay\'s answer to another request', ({ relay, rec, app }) => { relay.forge = { endpoint: 'action-status', answer: () => rec.status({ endpoint: 'action-status', forwarded: false, admit: () => {} }) }; app.clickFold(); }, /a relay answer recorded for another request/],
    ['a status read answered with the relay\'s snapshot for that very request', ({ relay, rec, app }) => { relay.forge = { endpoint: 'action-status', answer: (exchange) => rec.snapshot(exchange) }; app.clickFold(); }, /a relay snapshot answer to a request for action-status/],
    ['a status read answered where the relay stood before the request arrived', ({ relay, rec, app }) => { const before = rec.node.parent; relay.forge = { endpoint: 'action-status', answer: (exchange) => rec.status(exchange, before) }; app.clickFold(); }, /a failure inside the page's fetch: the relay answered action-status where it stood after the request arrived/],
    ['the relay\'s own answer edited after it was given', ({ relay, rec, app }) => { relay.forge = { endpoint: 'action-status', answer: (exchange) => { const answer = rec.status(exchange); answer.text = '{}'; return answer; } }; app.clickFold(); }, /a failure inside the page's fetch: Cannot assign to read only property/],
    ['an assertion that fails on an answer, which app.js swallows', ({ relay, app }) => { relay.forge = { endpoint: 'action-status', answer: (exchange) => appRefusal('BAD_ACTION', exchange) }; app.clickFold(); }, /a failure inside the page's fetch: an app server refusal: BAD_ACTION/],
    ['a stream served with another cursor than the request\'s', async ({ relay, app }) => {
      relay.forge = { endpoint: 'events?', answer: (exchange, serve, signal) => serve('events?after=0', signal) };
      app.drop(); await app.settled(); await app.reconnect();
    }, /a stream served for events\?after=0 on the request for events\?after=1/],
    ['an accepted action\'s hint-clear delivered before a frame the relay wrote before it', ({ rec, app }) => { app.commit(rec.publish(FOLD_VIEW)); app.clickFold(); }, /a stream record delivered before 1 the relay wrote before it/],
    // A frame app.js cannot apply: the bar it would paint throws.
    ['a relay frame app.js fails to apply', ({ rec, app }) => { app.breakPaint(); app.commit(rec.publish(FOLD_VIEW)); app.broadcast(); }, /the page reported an error: UI_RENDER_FAILED/],
    ['an action the relay saw, answered with an app server refusal', ({ relay, rec, app }) => { relay.forge = { endpoint: 'action', answer: (exchange) => { rec.action(exchange); return appRefusal('RELAY_UNAVAILABLE', exchange); } }; app.clickFold(); }, /an app server refusal of a request the relay saw/],
  ]) {
    await t.test(label, async () => {
      const { relay, rec, app } = recordedTable();
      try {
        app.commit(rec.publish(FOLD_VIEW));
        await app.loading; await app.opened(); await app.settled();
        await assert.rejects(async () => { await act({ relay, rec, app }); await app.settled(); }, reported);
      } finally { app.close(); }
    });
  }
});

// #397: the recording is a function of the input history: the same history recorded from two fresh stores
// gives the same bytes, a stream's cursor, the history's eviction (restored by a restart), a second request of a decision and its
// cancellation, a parked poll and a restart included, and nothing of the store's path or the relay's port is in them.
test('#397: the same input history recorded on two fresh stores gives the same bytes', POLL, () => withViews(LATE_VIEWS, async () => {
  const body = (value) => JSON.stringify(value), fold = (n) => ({ endpoint: 'action', forwarded: false, admit: () => {},
    body: body({ decisionId: FOLD.decisionId, requestId: `00000000-0000-4000-8000-00000000000${n}`, action: 'fold', note: '' }) });
  const reads = [{ type: 'snapshot' }, { type: 'status' }, { type: 'attach', after: 0 }, { type: 'attach', after: 1 }, { type: 'heartbeat' }];
  // The inputs as the loop and the table give them (relayRecording), then each node of that history again from
  // the root, on another fresh store: what its op produced, and the answers of the reads there.
  const recordOn = (oracle) => {
    const rec = relayRecording(oracle);
    rec.publish(FOLD_VIEW);
    // #397 b5: the finished hands' notes come while the host decides, before the loop fails: a resumed session's
    // coach would reserve a hand it has no note of again, at another generation (tools/coach-control.js
    // reserve :1062-1071), and prove its note with that.
    for (let hand = 1; hand < FOLD_VIEW.handNo; hand += 1) rec.publish(undefined, sideNote(hand));
    rec.wait(FOLD.decisionId);
    assert.equal(rec.action(fold(1)).ok, true);
    // #397 b4: a pause closes the gate before the loop has applied the fold it took: another page's fold of the
    // decision is refused with the proof of its cancellation, which the relay keeps. Then the loop fails.
    rec.pausing();
    const refused = rec.action(fold(2)), refusedAt = rec.node;
    const [taken, cancelled] = [1, 2].map((n) => JSON.parse(fold(n).body).requestId);
    assert.deepEqual({ status: refused.answer.status, body: JSON.parse(refused.answer.text) },
      { status: 409, body: { ok: false, code: 'GAME_PAUSED', cancelled: { decisionId: FOLD.decisionId, requestId: cancelled } } }, 'a fold the closed gate refuses');
    const receipt = () => pick(rec.receipt(), ['requestId', 'phase', 'cancelled', 'paused']);
    const kept = { requestId: taken, phase: 'delivered', cancelled: [cancelled], paused: true };
    assert.deepEqual(receipt(), kept);
    rec.restart();
    assert.deepEqual(receipt(), kept, 'the resumed session\'s relay keeps the receipt and the cancellation');
    assert.equal(rec.drain(), true, 'the resumed loop takes the delivered fold');
    rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId });
    // #397 b9: the view published has no decision of the host's open: its receipt is of none, and lists no
    // cancellation, which was of the decision the fold closed (server/action-receipts.js status).
    assert.deepEqual(rec.receipt(), { ok: true, decisionId: null, requestId: null, phase: 'unreceived', paused: true }, 'the receipt once the fold is applied');
    rec.paused(); rec.resumePlay();
    const nodes = [];
    for (let at = rec.node; at.parent; at = at.parent) nodes.unshift(at);
    assert.ok(nodes.includes(refusedAt));
    return { frames: rec.frames, rows: nodes.map((at) => ({ op: at.op.type, output: oracle.output(at), reads: reads.map((request) => oracle.read(at, request)) })) };
  };
  const oracles = ['one', 'two'].map((label) => createRelayOracle({ token: 'session-token-383', label: `lobby-engine-fault determinism ${label}` }));
  const [one, two] = oracles.map(recordOn);
  assert.deepEqual(oracles.map(({ violations }) => violations), [[], []], 'and each history replayed from its root');
  assert.equal(JSON.stringify(one.rows), JSON.stringify(two.rows), 'the same bytes');
  const text = JSON.stringify(one.rows);
  assert.ok(!text.includes('127.0.0.1') && !text.includes('relay-oracle') && !text.includes(fs.realpathSync(os.tmpdir())), 'no store path or port in the recording');
  // #397 b1: after each op an attach replays exactly the frames the relay's history keeps after its cursor,
  // as heldFrames computes them apart: the notes push the first frames out once their JSON passes 1 MiB, and
  // not before.
  let evicted = 0, committed = 0;
  for (const [index, { op, reads: [, , all, after1] }] of one.rows.entries()) {
    if (op === 'publish') committed += 1;
    const frames = one.frames.slice(0, committed), { held, bytes, withOneMore } = heldFrames(frames);
    for (const [cursor, attach] of [[0, all], [1, after1]]) {
      assert.deepEqual(attach.records, ['retry: 3000', ...held.filter(({ revision }) => revision > cursor).map(({ record }) => record)], `the attach after ${cursor} at ${index}`);
    }
    assert.ok(bytes <= HISTORY_BUDGET_BYTES && (withOneMore === null || withOneMore > HISTORY_BUDGET_BYTES), `the kept frames fit the budget, and no more would: ${bytes}, ${withOneMore}`);
    evicted = frames.length - held.length;
  }
  assert.equal(committed, one.frames.length);
  assert.ok(evicted > 0, 'the notes pushed the first frames out of the history');
}));

// #397 b2: the edge of that budget (server/server.js trimHistoryBudget): a history of exactly 1 MiB is kept
// whole, and one byte more drops its oldest frame. The last note's text sets the size, a byte a character.
test('#397: the relay keeps a replay history of exactly 1 MiB whole, and drops its oldest frame at one byte more', POLL, () => withViews(LATE_VIEWS, async () => {
  // The frames of the decision and of the notes of hands 1 to 16, then of hand 17's, `length` characters long.
  const historyWith = (length) => {
    const rec = relayRecording();
    rec.publish(FOLD_VIEW);
    for (let hand = 1; hand <= 16; hand += 1) rec.publish(undefined, sideNote(hand));
    rec.publish(undefined, sideNote(17, 'a'.repeat(length)));
    return rec;
  };
  const room = HISTORY_BUDGET_BYTES - historyWith(1).held().bytes;
  assert.ok(room > 0 && room < 60000, `the last note fills the budget: ${room} more bytes`);
  for (const [length, bytes, oldest] of [[1 + room, HISTORY_BUDGET_BYTES, 1], [2 + room, HISTORY_BUDGET_BYTES + 1, 2]]) {
    const rec = historyWith(length), { held, withOneMore } = rec.held();
    assert.deepEqual({ bytes: oldest === 1 ? rec.held().bytes : withOneMore, oldest: held[0].revision, frames: rec.frames.length }, { bytes, oldest, frames: 18 });
    // What the relay itself replays (attach checks it against the kept frames, computed apart).
    const { records } = rec.attach(0);
    assert.deepEqual(records.slice(1).map((record) => Number(/^id: (\d+)\n/.exec(record)[1])), Array.from({ length: 19 - oldest }, (_, i) => oldest + i), `a history of ${bytes} bytes`);
  }
}));

// #397 b1: a call the recording's worker does not answer in time leaves its answer on the way; taken by the
// next call it would be recorded under another history. The oracle ends there. (#397 b2: a worker that never
// answers, and one that never starts, not one that is only slow.)
test('#397: an oracle call that runs out of time ends the oracle, and no later call is answered', POLL, () => {
  const oracle = createRelayOracle({ token: 'session-token-383', label: 'lobby-engine-fault timeout', callTimeoutMs: 50, fault: { stall: 'call' } });
  assert.throws(() => oracle.read(oracle.root, { type: 'snapshot' }), /a recording took over 50 ms/);
  for (const type of ['status', 'snapshot']) assert.throws(() => oracle.read(oracle.root, { type }), /the recording oracle is broken: .*took over 50 ms/);
  // #397 b3: nor is one it had recorded before.
  const later = createRelayOracle({ token: 'session-token-383', label: 'lobby-engine-fault timeout after a call', callTimeoutMs: 50, fault: { stall: 'call', after: 1 } });
  assert.equal(JSON.parse(later.read(later.root, { type: 'status' }).text).phase, 'unreceived');
  assert.equal(later.read(later.root, { type: 'status' }).status, 200, 'recorded: answered without a call');
  assert.throws(() => later.read(later.root, { type: 'snapshot' }), /a recording took over 50 ms/);
  assert.throws(() => later.read(later.root, { type: 'status' }), /the recording oracle is broken: .*took over 50 ms/);
});
// The file's cases share one oracle (relayOracle() above): one whose worker does not start is kept, broken,
// so each case fails at once instead of waiting for a new worker.
test('#397: an oracle whose worker does not start is made once, and every call of it fails at once', POLL, () => {
  const oracle = createRelayOracle({ token: 'session-token-383', label: 'lobby-engine-fault start', startTimeoutMs: 50, fault: { stall: 'start' } });
  for (const type of ['snapshot', 'status']) assert.throws(() => oracle.read(oracle.root, { type }), /the recording oracle is broken: the recording worker did not start in 50 ms/);
});
// #397 b2: an op that fails after the relay took it (here a publication whose frame the recording never sees)
// leaves that relay ahead of the history the recording knows: nothing more is recorded from it. #397 b3: nor
// does the loop's side here (relayRecording) go on as if it had been: the same publication is then the next.
test('#397: an op that fails once the relay has taken it leaves nothing of it in what is recorded next', POLL, () => {
  const oracle = createRelayOracle({ token: 'session-token-383', label: 'lobby-engine-fault lost frame', fault: { loseFrame: 2 } });
  const rec = relayRecording(oracle);
  rec.publish(FOLD_VIEW);
  const first = rec.node;
  assert.throws(() => rec.publish(FOLD_VIEW), /timed out waiting for the frame of revision 2/);
  assert.deepEqual({ node: rec.node === first, revision: rec.revision, frames: rec.frames.length, relay: rec.current().revision }, { node: true, revision: 1, frames: 1, relay: 1 }, 'the relay of the first publication alone');
  rec.publish(FOLD_VIEW);
  assert.deepEqual({ op: JSON.parse(rec.node.op.body).publishId, parent: rec.node.parent === first, revision: rec.revision, relay: rec.current().revision }, { op: 2, parent: true, revision: 2, relay: 2 },
    'and the failed op is recorded when it is asked again');
  assert.deepEqual(oracle.violations, []);
});

// #397 b4: a publication the relay does not commit is no step of the recorded history either: the loop's next one
// follows the last the relay committed.
test('#397: a publication the relay refuses leaves nothing of it in what is recorded next', POLL, () => {
  const rec = relayRecording();
  rec.publish(FOLD_VIEW);
  const first = rec.node;
  // A level clock the relay does not take (server/server.js validateLevelClock, 400 BAD_LEVEL_CLOCK).
  for (let time = 1; time <= 2; time += 1) {
    assert.throws(() => rec.publish(FOLD_VIEW, { levelClock: {} }), /the relay did not commit the publication: 400 .*BAD_LEVEL_CLOCK/, `asked ${time} times`);
    assert.deepEqual({ node: rec.node === first, revision: rec.revision, frames: rec.frames.length, relay: rec.current().revision }, { node: true, revision: 1, frames: 1, relay: 1 });
  }
  rec.publish(FOLD_VIEW);
  assert.deepEqual({ op: JSON.parse(rec.node.op.body).publishId, parent: rec.node.parent === first, revision: rec.revision, relay: rec.current().revision }, { op: 2, parent: true, revision: 2, relay: 2 });
});
// #397 b4: the recording takes no input the loop or the app server does not give the relay (here, in a solo game).
test('#397: the recording refuses a decision left without the host\'s action, a step left out, and an action while a resumed session starts', POLL, () => {
  const rec = relayRecording(), fold = () => ({ endpoint: 'action', forwarded: false, admit: () => {}, body: JSON.stringify({ decisionId: FOLD.decisionId, requestId: randomUUID(), action: 'fold', note: '' }) });
  rec.publish(FOLD_VIEW);
  for (const view of [APPLIED_VIEW, NEXT_VIEW]) assert.throws(() => rec.publish(view), /the loop leaves the decision .* of user only with that seat's action/);
  rec.restart();
  assert.throws(() => rec.action(fold()), /the app server refuses an action itself while a resumed session starts/);
  assert.equal(rec.drain(), false, 'the relay holds no fold');
  rec.paused();
  assert.equal(rec.action(fold()).answer.status, 409, 'once the pause holds the relay answers it');
  // #397 b8: hand 1 goes on after the host's fold: the next decision is not the loop's next publication.
  const played = relayRecording();
  played.publish(FOLD_VIEW); played.wait(FOLD.decisionId); played.action(fold());
  played.publish(APPLIED_VIEW, { applied: FOLD.decisionId });
  assert.throws(() => played.publish(NEXT_VIEW), /the loop publishes the engine's next step, none left out/);
});

// #397 b7: nor, in a game with a participant, a step that leaves the participant's turn without its action, a step
// of the engine's left out, a hand that starts while the result of the last is still shown, or a publication from
// before the last one.
test('#397: the recording refuses a participant\'s turn left without its action, and a hand started before the last one\'s result has been shown', POLL, () => withViews(SPECTATOR_VIEWS, async () => {
  const rec = relayRecording();
  const fold = () => ({ endpoint: 'action', forwarded: false, admit: () => {}, body: JSON.stringify({ decisionId: FOLD.decisionId, requestId: randomUUID(), action: 'fold', note: '' }) });
  rec.publish(FOLD_VIEW); rec.wait(FOLD.decisionId); rec.action(fold());
  rec.publish(APPLIED_VIEW, { applied: FOLD.decisionId });
  const folded = viewAfter(APPLIED_VIEW, 1), dealt = viewAfter(APPLIED_VIEW, 2);
  for (const view of [folded, NEXT_VIEW]) assert.throws(() => rec.publish(view), /the loop leaves the decision .* of h1 only with that seat's action/);
  assert.throws(() => rec.publish(folded, { applied: rec.turn.decisionId }), /the loop took the action of .* it acknowledges/);
  playTo(rec, folded);
  // Hand 1 ended at 00:00:44, with no street run out: its result is shown until four seconds later.
  assert.throws(() => rec.publish(dealt, { at: '2026-12-15T00:00:47.999Z' }), /the loop publishes at 2026-12-15T00:00:48.000Z or later/);
  rec.publish(dealt);
  assert.equal(rec.current().turnDeadline.at, '2026-12-15T00:10:48.000Z', 'hand 2 starts as the hold ends');
  rec.wait(rec.turn.decisionId); rec.participantActs({ playerId: 'h1', action: 'fold' });
  assert.throws(() => rec.publish(viewAfter(APPLIED_VIEW, 3), { applied: rec.turn.decisionId, at: '2026-12-15T00:00:47.000Z' }), /the loop publishes at 2026-12-15T00:00:48.000Z or later/);
  // The AI seat's turn: its all-in opens the host's decision (NEXT_VIEW), which the host's call ends (OUT_VIEW).
  rec.publish(viewAfter(APPLIED_VIEW, 3), { applied: rec.turn.decisionId });
  assert.equal(rec.turn, null);
  assert.throws(() => rec.publish(SPECTATOR_VIEWS.OUT_VIEW), /the loop publishes the engine's next step, none left out/);
}));
// #397 b8: the loop writes the control file beside it and renames that over it (tools/app-files.js
// writePrivateJson): a write that fails leaves the old one, as readable as it was, and is no step of the recorded
// history. And the relay meets a replacement only where one is under way: the write that finishes it comes next.
test('#397: a control file the loop fails to write stays as it was, and one it is replacing is unreadable until the write is done', POLL, () => {
  const oracle = createRelayOracle({ token: 'session-token-383', label: 'lobby-engine-fault failed gate', fault: { failGate: ['write', 'rename'] } }), rec = relayRecording(oracle);
  const gate = () => [rec.playState, rec.receipt().paused];
  rec.publish(FOLD_VIEW);
  const played = rec.node;
  // #397 b9: the product's writer fails as it writes the new file, then as it puts it in place of the old one
  // (tools/app-files.js writePrivateJson); on the store it failed on, the old file is there whole and the relay says
  // the gate is open.
  for (const [step, code] of [['write', 'ENOSPC'], ['rename', 'EIO']]) {
    let failure = null;
    try { rec.pausing(); } catch (error) { failure = error; }
    const found = /the control file was not written; the store after it: (\{.*\})/.exec(String(failure?.message));
    assert.ok(found, `the pause's write fails at its ${step}: ${failure?.message}`);
    const after = JSON.parse(found[1]);
    assert.equal(JSON.parse(after.before).playState, 'playing', `the control file before the failed ${step}`);
    assert.deepEqual({ code: after.code, after: after.after, status: after.status.status, paused: JSON.parse(after.status.text).paused },
      { code, after: after.before, status: 200, paused: false }, `the failed ${step} leaves the old file whole, and the gate open`);
    assert.equal(rec.node === played, true, 'the failed write is no step');
  }
  assert.deepEqual(gate(), ['playing', false], 'and the next history goes on from the open gate');
  rec.unreadable();
  assert.deepEqual(gate(), ['playing', null]);
  assert.throws(() => rec.publish(FOLD_VIEW), /the loop's write of the control file that replaces it comes next/);
  rec.pausing();
  assert.deepEqual(gate(), ['pausing', true]);
  assert.deepEqual(oracle.violations, []);
});

// #397: the relay writes the 'hint-clear' of an action it accepts to the host's stream before it answers
// the action (server/server.js handleAction, clearHintClients at :1694). The answer and the stream are two
// connections, so a client cannot see that order; it is observed here on the relay's own writes, in this
// thread.
// (What the loop's publisher sends for a view, tools/publish.js buildBody, as relayRecording's publish.)
const publicationOf = (publishId, view, viewOnly = false) => JSON.stringify({ publishId, view, views: { [HOST_ID]: view }, ...(viewOnly ? { viewOnly } : { events: EVENTS_OF.get(view) }) });
test('#397: the relay writes an accepted action\'s hint-clear to the host stream before it answers the action', POLL, async (t) => {
  // (#397 b4: a case that runs out of time lets its stream go, so that its relay closes; #397 b5: also one whose
  // time runs out while the relay starts.)
  const stream = new AbortController();
  t.signal.addEventListener('abort', () => stream.abort(), { once: true });
  const dir = path.join(createOwnedTempDir('relay-write-order'), 'store');
  fs.mkdirSync(dir, { mode: 0o700 });
  createSessionControl(dir, GAME_EPOCH);
  const token = 'session-token-383';
  const relay = await startServer({ gameDir: dir, port: 0, token, controlProtocolVersion: 1 });
  const url = (endpoint) => `http://127.0.0.1:${relay.port}/api/${endpoint}${endpoint.includes('?') ? '&' : '?'}token=${token}`;
  const writes = [];
  const { write, end } = http.ServerResponse.prototype;
  try {
    assert.equal((await fetch(url('publish'), { method: 'POST', signal: stream.signal, headers: { 'content-type': 'application/json' }, body: publicationOf(1, FOLD_VIEW) })).status, 200);
    const events = await fetch(url('events?after=1'), { signal: stream.signal });
    const reader = events.body.getReader();
    let opened = '';
    while (!opened.includes('\n\n')) { const { value, done } = await reader.read(); assert.equal(done, false, `the stream's first record whole: ${JSON.stringify(opened)}`); opened += Buffer.from(value).toString('latin1'); }
    assert.match(opened, /^retry: 3000\n\n/);
    http.ServerResponse.prototype.write = function (chunk, ...rest) { writes.push({ path: new URL(this.req.url, 'http://relay').pathname, written: String(chunk) }); return write.call(this, chunk, ...rest); };
    http.ServerResponse.prototype.end = function (chunk, ...rest) { writes.push({ path: new URL(this.req.url, 'http://relay').pathname, ended: chunk === undefined ? '' : String(chunk) }); return end.call(this, chunk, ...rest); };
    const answer = await fetch(url('action'), { method: 'POST', signal: stream.signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ decisionId: FOLD.decisionId, requestId: randomUUID(), action: 'fold' }) });
    assert.deepEqual({ status: answer.status, body: await answer.json() }, { status: 200, body: { ok: true } });
    const clear = writes.findIndex(({ path: at, written }) => at === '/api/events' && written?.startsWith('event: hint-clear\n'));
    const answered = writes.findIndex(({ path: at, ended }) => at === '/api/action' && ended !== undefined);
    assert.ok(clear >= 0 && answered >= 0 && clear < answered, `the hint-clear before the answer: ${JSON.stringify(writes)}`);
    // The record as the relay writes it (server/server.js clearHintClients): the game's epoch and the decision.
    assert.equal(writes[clear].written, `event: hint-clear\ndata: ${JSON.stringify({ gameEpoch: GAME_EPOCH, decisionId: FOLD.decisionId })}\n\n`);
  } finally {
    Object.assign(http.ServerResponse.prototype, { write, end });
    stream.abort();
    await relay.close();
  }
});

// #397 b3: what `end` (appTable) hands the table, seen on the relay itself: one that stops (server/server.js
// close) ends the host's stream cleanly, after the last frame it wrote.
test('#397: a relay that stops ends the host\'s stream with no error, after its last frame', POLL, async (t) => {
  // (#397 b4: a case that runs out of time lets its stream go, so that its relay closes; #397 b5: also one whose
  // time runs out while the relay starts.)
  const stream = new AbortController();
  t.signal.addEventListener('abort', () => stream.abort(), { once: true });
  const dir = path.join(createOwnedTempDir('relay-stream-end'), 'store');
  fs.mkdirSync(dir, { mode: 0o700 });
  createSessionControl(dir, GAME_EPOCH);
  const token = 'session-token-383';
  const relay = await startServer({ gameDir: dir, port: 0, token, controlProtocolVersion: 1 });
  const url = (endpoint) => `http://127.0.0.1:${relay.port}/api/${endpoint}${endpoint.includes('?') ? '&' : '?'}token=${token}`;
  const publish = async (body) => assert.equal((await fetch(url('publish'), { method: 'POST', signal: stream.signal, headers: { 'content-type': 'application/json' }, body })).status, 200);
  let closing = null;
  try {
    await publish(publicationOf(1, FOLD_VIEW));
    const reader = (await fetch(url('events?after=0'), { signal: stream.signal })).body.getReader(), decoder = new TextDecoder();
    let text = '';
    const until = async (revision) => {
      while (!text.includes(`\nid: ${revision}\n`) || !text.endsWith('\n\n')) {
        const { value, done } = await reader.read();
        assert.equal(done, false, `the stream goes on to revision ${revision}`);
        text += decoder.decode(value, { stream: true });
      }
    };
    await until(1);
    await publish(publicationOf(2, FOLD_VIEW, true));
    await until(2);
    const ids = [...text.matchAll(/^id: (\d+)$/gm)].map(([, id]) => Number(id));
    closing = relay.close();
    assert.deepEqual({ ids, end: await reader.read() }, { ids: [1, 2], end: { value: undefined, done: true } }, 'the end of the body, with no error and nothing after the last frame');
  } finally { stream.abort(); await (closing ?? relay.close()); }
});

// #397 b2: an answer still on its way when its table goes is checked once it comes, and what it breaks is kept
// for the last case here.
test('#397: an answer that comes after its table has gone is still checked', POLL, async () => {
  const { relay, rec, app } = recordedTable();
  app.commit(rec.publish(FOLD_VIEW));
  await app.loading; await app.opened(); await app.settled();
  const arrival = deferred();
  relay.forge = { endpoint: 'action-status', answer: async () => { await arrival.promise; return { status: 200, contentType: JSON_CONTENT_TYPE, text: '{}' }; } };
  app.clickFold(); await settled();
  app.close();
  assert.deepEqual({ stray: STRAY, onTheirWay: ON_THEIR_WAY.size }, { stray: [], onTheirWay: 1 }, 'nothing has come yet');
  arrival.resolve(); await settled();
  assert.deepEqual({ stray: STRAY.splice(0), onTheirWay: ON_THEIR_WAY.size }, { stray: ['an answer of no known source (action-status)'], onTheirWay: 0 });
});
// This case stays the file's last. #397 b3: and no answer is still on its way, so each has been checked.
test('#397: no table of this file left an answer behind that broke provenance', POLL, async () => {
  for (let turn = 0; ON_THEIR_WAY.size > 0 && turn < 100; turn += 1) await settle();
  await settled();
  assert.deepEqual({ stray: STRAY, onTheirWay: ON_THEIR_WAY.size }, { stray: [], onTheirWay: 0 });
});
