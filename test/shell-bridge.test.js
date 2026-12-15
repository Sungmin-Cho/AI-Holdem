import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createShellBridge, sanitizeContext } from '../server/public/shell-bridge.js';

const ORIGIN = 'http://127.0.0.1:4000';
const GAME = { gameId: '0b3c2d6e-1111-4222-8333-944455556666', gameEpoch: 'ab'.repeat(32) };

function fakeWindow() {
  const listeners = new Map();
  const observers = [];
  return {
    location: { origin: ORIGIN },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    dispatch(type, event) { listeners.get(type)?.(event); },
    MutationObserver: class {
      constructor(fn) { this.fn = fn; observers.push(this); }
      observe(node, options) { this.node = node; this.options = options; }
      disconnect() { this.disconnected = true; }
    },
    observers,
  };
}
function fakeFrame() {
  const posted = [];
  const listeners = new Map();
  const frame = {
    contentWindow: { postMessage(message, origin) { posted.push({ message, origin }); } },
    addEventListener(type, fn) { listeners.set(type, fn); },
    removeEventListener(type) { listeners.delete(type); },
    load() { listeners.get('load')?.(); },
    posted,
  };
  return frame;
}
const context = (extra = {}) => ({ type: 'holdem:context', v: 1, ...GAME, handNo: 7, handLimit: 20, blinds: [25, 50],
  sessionNet: -1250, conn: 'on', retryCount: 0, gameOver: false, handInProgress: true, mode: 'cash-training', ...extra });

function setup(identity = GAME) {
  const win = fakeWindow();
  const frame = fakeFrame();
  const seen = [];
  let current = identity;
  const bridge = createShellBridge({ win, frame, identity: () => current, onContext: (value) => seen.push(value) });
  return { win, frame, seen, bridge, setIdentity: (value) => { current = value; } };
}

test('every iframe load announces the parent with the selected game, to this origin only', () => {
  const { frame } = setup();
  frame.load();
  frame.load();
  assert.equal(frame.posted.length, 2);
  assert.deepEqual(frame.posted[0], { message: { type: 'holdem:shell-ready', v: 1, ...GAME }, origin: ORIGIN });
});

test('no announcement without a selected game', () => {
  const { frame } = setup(null);
  frame.load();
  assert.deepEqual(frame.posted, []);
});

test('contexts from another origin, another window, a bad schema or another game are ignored', () => {
  const { win, frame, seen } = setup();
  win.dispatch('message', { origin: 'http://evil.example', source: frame.contentWindow, data: context() });
  win.dispatch('message', { origin: ORIGIN, source: {}, data: context() });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context({ v: 2 }) });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context({ type: 'holdem:other' }) });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context({ conn: 'maybe' }) });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context({ gameId: 'f'.repeat(8) }) });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context({ gameEpoch: 'cd'.repeat(32) }) });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: 'holdem:context' });
  assert.deepEqual(seen, []);
});

test('an accepted context keeps only allowlisted public fields', () => {
  const { win, frame, seen, bridge } = setup();
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow,
    data: context({ holeCards: ['As', 'Kd'], token: 'secret', decisionId: 'd-1', blinds: [25, 'x'] }) });
  assert.equal(seen.length, 1);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['ante', 'blinds', 'conn', 'gameEpoch', 'gameId', 'gameOver', 'handInProgress', 'handLimit',
    'handNo', 'level', 'levelLeft', 'levelSecondsLeft', 'mode', 'retryCount', 'sessionNet'].sort());
  assert.equal(seen[0].blinds, null, 'malformed optional fields become null, not partial values');
  assert.equal(bridge.context.handNo, 7);
  assert.doesNotMatch(JSON.stringify(seen), /secret|As|d-1/);
});

test('a new iframe source clears the header before any message from the next document', () => {
  const { win, frame, seen, bridge, setIdentity } = setup();
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context() });
  assert.equal(win.observers[0].options.attributeFilter[0], 'src');
  win.observers[0].fn();
  assert.equal(bridge.context, null);
  assert.equal(seen.at(-1), null);
  // A late message from the previous game is rejected once the selection moved on.
  setIdentity({ gameId: '1c3c2d6e-1111-4222-8333-944455556666', gameEpoch: 'ef'.repeat(32) });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context() });
  assert.equal(bridge.context, null);
  frame.load();
  assert.equal(frame.posted.at(-1).message.gameEpoch, 'ef'.repeat(32));
});

test('a table that loaded before the parent listened can ask for the announcement of its own game only', () => {
  const { win, frame } = setup();
  const hello = { type: 'holdem:shell-hello', v: 1, ...GAME };
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: hello });
  win.dispatch('message', { origin: 'http://evil.example', source: frame.contentWindow, data: hello });
  // The previous game's document (same WindowProxy after navigation) asks late.
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: { ...hello, gameEpoch: 'cd'.repeat(32) } });
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: { type: 'holdem:shell-hello', v: 1 } });
  assert.equal(frame.posted.length, 1);
});

test('sanitizeContext rejects non-objects and requires identity and connection state', () => {
  for (const bad of [null, [], 'x', 1, { type: 'holdem:context', v: 1 }, context({ gameEpoch: undefined })]) {
    assert.equal(sanitizeContext(bad), null);
  }
  assert.equal(sanitizeContext(context({ handNo: -1 })).handNo, null);
  assert.equal(sanitizeContext(context({ mode: 'weird' })).mode, null);
  // The big-blind ante (issue 406) is a positive chip amount or nothing.
  // It follows the blinds, which a long game can raise past the safe integers.
  for (const blinds of [[0, 50], [50, 2 ** 53]]) assert.deepEqual(sanitizeContext(context({ blinds })).blinds, blinds);
  for (const blinds of [[25.5, 50], [-1, 50], [50, Infinity], ['25', 50]]) assert.equal(sanitizeContext(context({ blinds })).blinds, null, String(blinds));
  for (const ante of [1, 50, 2 ** 53]) assert.equal(sanitizeContext(context({ ante })).ante, ante);
  for (const ante of [undefined, null, 0, -50, 12.5, Infinity, NaN, '50', ['As']]) assert.equal(sanitizeContext(context({ ante })).ante, null, String(ante));
});

test('dispose detaches listeners and the observer', () => {
  const { win, frame, bridge, seen } = setup();
  bridge.dispose();
  win.dispatch('message', { origin: ORIGIN, source: frame.contentWindow, data: context() });
  assert.deepEqual(seen, []);
  assert.equal(win.observers[0].disconnected, true);
});

test('the header context shows hand, blinds, net and a lost connection, and clears on null', async () => {
  const { createMiniDocument } = await import('./helpers/mini-dom.js');
  const { paintShellContext } = await import('../server/public/shell-context.js');
  const doc = createMiniDocument();
  const node = doc.createElement('p');
  paintShellContext(node, { handNo: 3, handLimit: 20, level: null, blinds: [25, 50], sessionNet: -150, conn: 'retry' }, { doc, preference: 'bb' });
  assert.equal(node.hidden, false);
  assert.match(node.textContent, /핸드 3\/20/);
  assert.match(node.textContent, /블라인드 25\/50/);
  assert.match(node.textContent, /손익 [−-]3 BB/);
  assert.match(node.textContent, /연결 재연결 중/);
  assert.equal(node.querySelector('.shell-conn')?.textContent, '재연결 중', 'the phone header finds the lost connection to show it first');
  assert.ok(node.querySelector('.ui-neg'), 'a loss wears the negative colour');
  assert.doesNotMatch(node.textContent, /앤티/);
  assert.equal(node.querySelector('.shell-ante'), null);
  paintShellContext(node, { handNo: 3, handLimit: null, level: 2, blinds: [500, 1000], ante: 1000, sessionNet: null, conn: 'on' }, { doc, preference: 'bb' });
  assert.match(node.textContent, /레벨 2 · 500\/1,000앤티 1,000/);
  assert.equal(node.querySelector('.shell-ante')?.textContent, '1,000', 'the header finds the ante to give the line the room it needs');
  assert.equal(node.querySelector('.shell-conn'), null);
  paintShellContext(node, { handNo: 3, handLimit: null, level: null, blinds: null, sessionNet: null, conn: 'off' }, { doc, preference: 'bb' });
  assert.equal(node.textContent, '핸드 3연결 종료');
  paintShellContext(node, null, { doc });
  assert.equal(node.hidden, true);
  assert.equal(node.textContent, '');
});

test('the header shows the next level as time for a timed tournament, hands otherwise, and paused while the game is', async () => {
  const { createMiniDocument } = await import('./helpers/mini-dom.js');
  const { paintShellContext } = await import('../server/public/shell-context.js');
  const doc = createMiniDocument();
  const node = doc.createElement('p');
  const base = { handNo: 4, handLimit: null, level: 2, blinds: [50, 100], sessionNet: null, conn: 'on', gameOver: false };
  paintShellContext(node, { ...base, levelLeft: null, levelSecondsLeft: 65 }, { doc, preference: 'bb' });
  assert.match(node.textContent, /다음 레벨 1:05/);
  paintShellContext(node, { ...base, levelLeft: null, levelSecondsLeft: 65 }, { doc, preference: 'bb', paused: true });
  assert.match(node.textContent, /다음 레벨 일시정지/);
  assert.doesNotMatch(node.textContent, /1:05/);
  paintShellContext(node, { ...base, levelLeft: null, levelSecondsLeft: 0 }, { doc, preference: 'bb' });
  assert.match(node.textContent, /다음 레벨 다음 핸드/);
  paintShellContext(node, { ...base, levelLeft: 3, levelSecondsLeft: null }, { doc, preference: 'bb' });
  assert.match(node.textContent, /다음 레벨 3핸드/);
  paintShellContext(node, { ...base, gameOver: true, levelLeft: null, levelSecondsLeft: 30 }, { doc, preference: 'bb' });
  assert.doesNotMatch(node.textContent, /다음 레벨/);
});

test('a timed level counts down only while play time runs and stops at zero', async () => {
  const { levelSecondsLeft, formatLevelSeconds } = await import('../server/public/table-controls.js');
  const at = Date.parse('2026-01-01T00:00:00.000Z');
  const clock = { levelMs: 120000, remainingMs: 65000, at: new Date(at).toISOString(), running: true, nextBlinds: [50, 100] };
  assert.equal(levelSecondsLeft(clock, at), 65);
  assert.equal(levelSecondsLeft(clock, at + 4500), 61);
  assert.equal(levelSecondsLeft(clock, at + 90000), 0);
  assert.equal(levelSecondsLeft(clock, at - 5000), 65, 'a server clock behind the stamp never adds time');
  assert.equal(levelSecondsLeft({ ...clock, running: false }, at + 90000), 65);
  for (const bad of [null, { ...clock, at: 'later' }, { ...clock, remainingMs: undefined }]) assert.equal(levelSecondsLeft(bad, at), null);
  assert.equal(formatLevelSeconds(65), '1:05');
  assert.equal(formatLevelSeconds(600), '10:00');
  assert.equal(formatLevelSeconds(0), '다음 핸드');
  assert.equal(formatLevelSeconds(null), null);
});
