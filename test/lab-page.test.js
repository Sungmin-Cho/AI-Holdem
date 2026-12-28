// #358: the solver lab page (server/drill-public/lab.js) as the user sees it. The page is mounted on a small DOM built
// from the elements lab.html gives an id, and talks to a real study listener (real worker, real gate, real store)
// through a fetch the test can make fail or hold. What is checked is what the paint puts on screen for the states
// the controller reaches: the cover over content, the measurement-run lock, a solve the page stopped following, a
// played hand's spot under the hand it came from, the page leaving and coming back, and the two retry buttons.
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startDrillServer } from '../tools/drill-server.js';
import { mountLab } from '../server/drill-public/lab.js';
import { LAB_NOT_RECORDED_KO, LAB_NOTHING_SOLVED_KO, LAB_RECORD_UNCONFIRMED_KO, LAB_SAMPLING_KO, LAB_STALLED_KO, LAB_TRAINER_SAVED_KO, LAB_WINDOW_ONLY_KO, botLabel, botNodeLine, botSummaryLines, labError } from '../server/drill-public/lab-format.js';
import { startReplayHeartbeat } from '../server/drill-public/replay-library-state.js';
import { createMiniDocument } from './helpers/mini-dom.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { playScriptedHands } from './helpers/solver-replay-fixture.mjs';

// The lab's worker is unref'd (the listener keeps a study service alive); the test holds the loop while it waits.
const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

const TOKEN = 'lab-page-token';
const HTML = fs.readFileSync(new URL('../server/drill-public/lab.html', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(predicate, what, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`never: ${what}`);
    await sleep(5);
  }
}
// A node drawn by the page, and every node it was drawn into, not hidden (the static panels are judged by `shown`).
const unhidden = (node) => { for (let at = node; at; at = at.parentNode) if (at.hidden) return false; return true; };
const deferred = () => { let resolve; let reject; const promise = new Promise((done, fail) => { resolve = done; reject = fail; }); return { promise, resolve, reject }; };
// `promise`, or a failure naming `what` once `ms` have passed without it.
async function within(promise, ms, what) {
  let timer;
  const late = new Promise((_, fail) => { timer = setTimeout(() => fail(new Error(`never: ${what}`)), ms); });
  try { return await Promise.race([promise, late]); } finally { clearTimeout(timer); }
}

// For every element lab.html gives an id, the ids of the elements it sits in (the small DOM puts them side by side,
// so whether one can be seen is read from the page's own nesting).
const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const ANCESTORS = (() => {
  const within = new Map();
  const stack = [];
  for (const [, closing, tag, attrs] of HTML.matchAll(/<(\/?)([a-z][a-z0-9]*)\b([^>]*)>/g)) {
    if (closing) {
      const at = stack.map((entry) => entry.tag).lastIndexOf(tag);
      if (at >= 0) stack.length = at;
      continue;
    }
    const id = /\bid="([^"]+)"/.exec(attrs)?.[1] ?? null;
    if (id) within.set(id, stack.map((entry) => entry.id).filter(Boolean));
    if (!VOID.has(tag) && !attrs.trimEnd().endsWith('/')) stack.push({ tag, id });
  }
  return within;
})();
test('#358 the page model: the nesting the test reads visibility from is lab.html\'s', () => {
  assert.deepEqual(ANCESTORS.get('solve-recheck'), ['solve-panel']);
  assert.deepEqual(ANCESTORS.get('occupied-replace'), ['solve-panel', 'occupied']);
  assert.deepEqual(ANCESTORS.get('f-turn'), ['spot-form', 'f-turn-field']);
  assert.deepEqual(ANCESTORS.get('lab-view'), []);
});

/** Every element lab.html gives an id, with its initial hidden/checked/disabled state, on a small DOM. */
function buildPage() {
  const doc = createMiniDocument();
  for (const [, tag, attrs] of HTML.matchAll(/<([a-z][a-z0-9]*)\b([^>]*\bid="[^"]+"[^>]*)>/g)) {
    const node = doc.createElement(tag);
    node.id = /\bid="([^"]+)"/.exec(attrs)[1];
    const flag = (name) => new RegExp(`(^|\\s)${name}(\\s|$)`).test(attrs);
    node.hidden = flag('hidden');
    node.checked = flag('checked');
    node.disabled = flag('disabled');
    doc.body.append(node);
  }
  const events = (target) => {
    const handlers = new Map();
    target.addEventListener = (type, handler, options) => { if (!handlers.has(type)) handlers.set(type, []); handlers.get(type).push({ handler, once: options?.once === true }); };
    target.fire = (type, event = {}) => {
      for (const entry of [...(handlers.get(type) ?? [])]) {
        if (entry.once) handlers.set(type, handlers.get(type).filter((other) => other !== entry));
        entry.handler({ type, ...event });
      }
    };
    return target;
  };
  events(doc);
  doc.visibilityState = 'visible';
  doc.defaultView = events({});
  return doc;
}

/**
 * A real study listener on its own store, and the page mounted against it. `faults` are consulted for every request
 * in order: the first whose `match(pathname, init)` holds answers instead of the service (once, unless `keep`);
 * `answer` is { status, body }, 'throw' (the connection fails), or a function of the service's own answer.
 */
async function open(t, { storeDir = createOwnedTempDir('lab-page'), search = '', faults: early = [], waitPresets = true, hidden = false } = {}) {
  const server = await startDrillServer({ storeDir, token: TOKEN });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.port}`;
  // (Faults that must be in place before the page asks for anything: the presets are asked for at once.)
  const faults = [...early];
  const sent = [];
  const fetcher = async (pathname, init) => {
    sent.push(`${init.method} ${pathname}`);
    const at = faults.findIndex((fault) => fault.match(pathname, init));
    const fault = at < 0 ? null : faults[at];
    if (fault && !fault.keep) faults.splice(at, 1);
    // A fault watching its answer (`answered`) is told when there is none (`failed`): the page's request failed.
    try { return await respond(pathname, init, fault); } catch (error) { fault?.failed?.(error); throw error; }
  };
  const respond = async (pathname, init, fault) => {
    if (fault?.hold) await fault.hold;
    if (fault?.answer === 'throw') throw new TypeError('fetch failed');
    let status;
    let body;
    if (fault && typeof fault.answer === 'object') ({ status, body } = fault.answer);
    else {
      const response = await fetch(`${base}${pathname}`, { method: init.method, headers: init.headers, body: init.body });
      status = response.status;
      body = await response.json();
      if (fault && typeof fault.answer === 'function') body = fault.answer(body);
    }
    // The answer is handed to the page now (a fault's `answered` says when), or once `holdAnswer` lets it go: an
    // answer the service has already given, kept from the page for a while.
    fault?.answered?.({ status, body });
    if (fault?.holdAnswer) await fault.holdAnswer;
    return { ok: status >= 200 && status < 300, status, json: async () => body };
  };
  const doc = buildPage();
  // (A page opened in a tab that is not in view: mounted out of view.)
  if (hidden) doc.visibilityState = 'hidden';
  const deadlines = [];
  const repeats = [];
  const page = { reloads: 0, heartbeatStopped: false, repeatsStopped: [], paintErrors: [], beat: null };
  const location = { href: `${base}/lab.html${search}#token=${TOKEN}`, reload() { page.reloads += 1; } };
  const controller = mountLab({ doc, location, history: { replaceState() {} }, fetcher,
    controllerOptions: {
      // Progress is polled at once rather than a second later.
      setTimer: (fn) => setTimeout(fn, 5), clearTimer: (id) => clearTimeout(id),
      // The minute a gate answer covers is the test's to end.
      setDeadline: (fn) => { const entry = { fn, live: true }; deadlines.push(entry); return entry; },
      clearDeadline: (entry) => { entry.live = false; },
      // A paint that throws is the test's to see (the page reports it and goes on).
      onPaintError: (error) => { page.paintErrors.push(error); },
    },
    every: (fn) => { repeats.push(fn); return repeats.length; }, stopEvery: (handle) => { page.repeatsStopped.push(handle); },
    // The page's own keepalive; its 30 s beat is the test's to give (`page.beat()`).
    heartbeat: (options) => startReplayHeartbeat({ ...options, setInterval: (fn) => { page.beat = fn; return 'beat'; }, clearInterval: () => { page.heartbeatStopped = true; } }) });
  t.after(() => doc.defaultView.fire('pagehide', { persisted: false }));
  // A paint that threw and that the test did not take (`page.paintErrors.splice(0)`) fails it.
  t.after(() => assert.deepEqual(page.paintErrors.map((error) => error.message), [], 'no paint threw that the test did not expect'));
  const $ = (id) => doc.getElementById(id);
  Object.assign(page, {
    doc, $, controller, faults, sent, storeDir, server,
    // Seen: neither the element nor any element it sits in is hidden.
    shown: (id) => [id, ...(ANCESTORS.get(id) ?? [])].every((each) => !$(each).hidden),
    text: (id) => $(id).textContent,
    view: () => $('lab-view').textContent,
    has: (selector) => $('lab-view').querySelectorAll(selector).length > 0,
    // On screen: there, neither it nor anything it was drawn into hidden, and the view it is in not hidden.
    seen: (selector) => page.shown('lab-view') && [...$('lab-view').querySelectorAll(selector)].some(unhidden),
    // A played hand's decisions, listed where the user can see them.
    listed: (hand) => page.shown('hand-panel') && page.text('hand-panel').includes(`핸드 ${hand}의 내 결정`),
    buttonsIn: (id) => [...$(id).querySelectorAll('button')].map((b) => b.textContent),
    click: (id) => { $(id).click(); },
    clickIn: (id, label) => {
      assert.ok(page.shown(id), `${id} is not on screen`);
      const b = [...$(id).querySelectorAll('button')].find((node) => node.textContent === label && unhidden(node));
      assert.ok(b, `no "${label}" button on screen in ${id}`);
      b.click();
    },
    // The gate check the page repeats every 30 s, now.
    repeatGate: () => { for (const fn of repeats) fn(); },
    // The minute since the gate last said "open" is over.
    endMinute: () => { const live = deadlines.filter((entry) => entry.live); assert.ok(live.length > 0, 'no minute is running'); for (const entry of live) { entry.live = false; entry.fn(); } },
    settled: () => controller.settled(),
  });
  // The form is filled once the presets have arrived (after the paint that shows it).
  if (waitPresets) await until(() => page.$('f-seated').children.length > 0, 'the presets arrived');
  return page;
}

// Makes a river spot from the form (a random board) and waits for its solution to be on screen.
async function riverSpot(page) {
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  page.$('spot-form').dispatch('submit');
  await until(() => page.has('.lab-matrix'), 'the solution is on screen');
}

test('#358 the cover: content leaves the screen while the gate has not said "open", and comes back when it does', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  assert.ok(page.shown('solve-panel'));
  assert.ok(page.shown('solve-more'));
  // The page comes back into view: covered at once, before the gate has answered.
  const gate = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/gate', hold: gate.promise, answer: { status: 200, body: { ok: true, locked: false, retry: true } } });
  page.doc.fire('visibilitychange');
  await until(() => !page.has('.lab-matrix'), 'the content is covered');
  assert.match(page.view(), /내용을 보여도 되는지 학습 서비스에 확인하고 있습니다/);
  assert.deepEqual(page.buttonsIn('lab-view'), ['지금 다시 확인']);
  assert.equal(page.shown('solve-more'), false, 'nothing of the covered solve is offered');
  // The gate cannot say ("ask again"): still covered, and the page says it could not check.
  gate.resolve();
  await until(() => /확인하지 못했습니다/.test(page.view()), 'the page says it could not check');
  assert.equal(page.has('.lab-matrix'), false);
  // "Check now" asks the gate (open this time): the content is read again and shown.
  page.clickIn('lab-view', '지금 다시 확인');
  await until(() => page.has('.lab-matrix'), 'the content is back');
  assert.ok(page.shown('solve-more'));
  // A minute after the gate last said "open", the content is covered by itself, without a request.
  const before = page.sent.length;
  page.endMinute();
  await until(() => !page.has('.lab-matrix'), 'the content is covered after the minute');
  assert.equal(page.sent.length, before, 'covering asked nothing');
  // The repeated check finds the gate open: back.
  page.repeatGate();
  await until(() => page.has('.lab-matrix'), 'the content is back after the next check');
});

test('#358 a measurement run: everything comes off the screen, and "check now" brings back an empty lab once it is over', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const session = path.join(page.storeDir, '.training', 'drill-session.json');
  fs.writeFileSync(session, JSON.stringify({ sessionId: '11111111-1111-4111-8111-111111111111', mode: 'assessment', queue: [{}], index: 0, answers: [], pending: null }));
  page.repeatGate();
  await until(() => page.view().includes(labError('GRID_LOCKED')), 'the lock is on screen');
  assert.equal(page.has('.lab-matrix'), false);
  assert.deepEqual(page.buttonsIn('lab-view'), ['지금 다시 확인']);
  assert.equal(page.shown('solve-panel'), false, 'the solve is gone with the spot');
  assert.equal(page.shown('lab-retry'), false);
  assert.equal(page.shown('lab-retry-change'), false);
  // Still running: still locked.
  page.clickIn('lab-view', '지금 다시 확인');
  await page.settled();
  assert.ok(page.view().includes(labError('GRID_LOCKED')));
  // Over: the lock goes, and what was on screen before it stays gone.
  fs.rmSync(session);
  page.clickIn('lab-view', '지금 다시 확인');
  await until(() => page.view().includes('스팟을 만들면 여기에 풀이가 나옵니다.'), 'the lab is open again');
  assert.equal(page.text('lab-status').includes(labError('GRID_LOCKED')), false);
  await riverSpot(page);
});

test('#358 a solve the page stopped following: every tab says so, and "look again" is on offer until it is used', async (t) => {
  const page = await open(t);
  // The start is answered "running", and the progress cannot be read.
  page.faults.push({ match: (p, init) => p === '/api/lab/solve' && init.method === 'POST', answer: (body) => ({ ...body, solve: { ...body.solve, state: 'running' } }) });
  const unreadable = { match: (p) => p.startsWith('/api/lab/solve?id='), answer: 'throw', keep: true };
  page.faults.push(unreadable);
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  page.$('spot-form').dispatch('submit');
  await until(() => page.shown('solve-recheck'), 'the page stopped following the solve');
  assert.ok(page.text('lab-status').includes(labError('CONNECTION')));
  assert.ok(page.view().includes(LAB_STALLED_KO), 'the spot tab');
  page.click('tab-trainer');
  await until(() => page.$('tab-trainer').getAttribute('aria-pressed') === 'true', 'the trainer tab is open');
  assert.equal(page.$('tab-spot').getAttribute('aria-pressed'), 'false');
  assert.ok(page.view().includes(LAB_STALLED_KO), 'the trainer tab');
  assert.ok(page.shown('solve-recheck'));
  page.click('tab-mine');
  await page.settled();
  assert.ok(page.shown('solve-recheck'), 'the button stays with the solve on every tab');
  assert.equal(page.view().includes(LAB_STALLED_KO), false, 'the played-hand tab does not show a preset spot');
  page.click('tab-spot');
  await page.settled();
  assert.ok(page.view().includes(LAB_STALLED_KO));
  // Looked at again, with the progress readable: the solution comes, the button goes.
  page.faults.splice(page.faults.indexOf(unreadable), 1);
  page.click('solve-recheck');
  await until(() => page.has('.lab-matrix'), 'the solution is on screen');
  assert.equal(page.shown('solve-recheck'), false);
  assert.equal(page.view().includes(LAB_STALLED_KO), false);
});

test('#358 a played hand\'s spot is shown only under the hand it came from', async (t) => {
  const storeDir = createOwnedTempDir('lab-page');
  const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
  const played = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
  const game = await playScriptedHands(storeDir, { hands: [played, played] });
  // Another game, with a hand 1 of its own.
  const other = await playScriptedHands(storeDir, { hands: [played] });
  const page = await open(t, { storeDir, search: `?game=${game.gameId}&hand=1` });
  await until(() => page.listed(1), 'hand 1 is listed');
  assert.equal(page.$('tab-mine').getAttribute('aria-pressed'), 'true');
  assert.equal(page.shown('spot-form'), false);
  // The lightest tree: what is checked is where the comparison is shown, not the solve (the standard tree took over
  // 20 s on a loaded CI runner).
  page.$('f-tree').value = 'light';
  const trees = [];
  page.faults.push({ match: (p, init) => { if (p === '/api/lab/hand-spot') trees.push(JSON.parse(init.body).tree); return false; }, keep: true });
  page.clickIn('hand-panel', page.buttonsIn('hand-panel').find((label) => label.includes('턴')));
  await until(() => page.seen('.lab-grade'), 'the decision is compared with the solution', 90_000);
  assert.deepEqual(trees, ['light']);
  assert.match(page.view(), /내 패/);
  const current = () => [...page.$('hand-panel').querySelectorAll('button')].filter((b) => b.getAttribute('aria-current') === 'true').map((b) => b.textContent);
  assert.equal(current().length, 1);
  assert.match(current()[0], /턴/);
  // Another hand is listed: the spot on screen is not its own.
  void page.controller.openHand(game.gameId, 2);
  await until(() => page.listed(2), 'hand 2 is listed');
  assert.equal(page.has('.lab-grade'), false);
  assert.match(page.view(), /다른 핸드\(핸드 1\)의 결정입니다/);
  assert.deepEqual(current(), []);
  // Hand 1 of another game is not the hand it came from either.
  void page.controller.openHand(other.gameId, 1);
  await until(() => page.controller.state.hand?.gameId === other.gameId && page.listed(1), 'the other game\'s hand 1 is listed');
  await page.settled();
  assert.equal(page.has('.lab-grade'), false, 'shown under another game\'s hand of the same number');
  assert.deepEqual(current(), []);
  // Back to the hand it came from: shown again.
  void page.controller.openHand(game.gameId, 1);
  await until(() => page.seen('.lab-grade'), 'the comparison is back under hand 1', 90_000);
  assert.equal(current().length, 1);
  // The preset tabs do not show a played hand's spot.
  page.click('tab-spot');
  await page.settled();
  assert.equal(page.has('.lab-grade'), false);
  assert.match(page.view(), /플레이한 핸드의 스팟입니다/);
});

test('#358 leaving the page takes the content off first and stops everything; a page restored from the back/forward cache starts over', async (t) => {
  const storeDir = createOwnedTempDir('lab-page');
  const game = await playScriptedHands(storeDir, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] } } }] });
  const page = await open(t, { storeDir, search: `?game=${game.gameId}&hand=1` });
  await until(() => page.listed(1), 'hand 1 is listed');
  // The lightest tree: what is checked is where the comparison is shown, not the solve (the standard tree took over
  // 20 s on a loaded CI runner).
  page.$('f-tree').value = 'light';
  const trees = [];
  page.faults.push({ match: (p, init) => { if (p === '/api/lab/hand-spot') trees.push(JSON.parse(init.body).tree); return false; }, keep: true });
  page.clickIn('hand-panel', page.buttonsIn('hand-panel').find((label) => label.includes('턴')));
  await until(() => page.seen('.lab-grade'), 'the decision is compared with the solution', 90_000);
  assert.deepEqual(trees, ['light']);
  assert.ok(page.$('hand-panel').children.length > 0, 'the hand panel has something to take off');
  // An answer on its way when the page leaves: the gate, held — asked by the periodic check, which covers nothing, so
  // the comparison is still on screen when the page leaves.
  const gate = deferred();
  const answered = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/gate', hold: gate.promise, answered: answered.resolve, failed: answered.reject });
  page.repeatGate();
  await until(() => page.sent.at(-1) === 'GET /api/lab/gate', 'the gate is asked');
  assert.ok(page.seen('.lab-grade'), 'the comparison is on screen when the page leaves');
  page.doc.defaultView.fire('pagehide', { persisted: true });
  assert.equal(page.$('lab-view').children.length, 0);
  assert.equal(page.$('hand-panel').children.length, 0);
  assert.equal(page.shown('solve-panel'), false);
  for (const id of ['solve-line', 'solve-note', 'lab-status']) assert.equal(page.text(id), '', id);
  assert.equal(page.heartbeatStopped, true);
  // The gate check the page repeats (the one handle it was given) is what was stopped.
  assert.deepEqual(page.repeatsStopped, [1]);
  // The held answer arrives ("open"), and the page has done with it: nothing comes back on screen.
  gate.resolve();
  const answer = await within(answered.promise, 20_000, 'the held answer reached the page');
  assert.deepEqual([answer.status, answer.body.ok, answer.body.locked], [200, true, false]);
  await page.settled();
  await sleep(20);
  assert.equal(page.$('lab-view').children.length, 0);
  assert.equal(page.$('hand-panel').children.length, 0);
  assert.equal(page.shown('solve-panel'), false);
  // Nothing is asked or painted afterwards.
  const before = page.sent.length;
  await page.controller.checkGate();
  page.repeatGate();
  await sleep(50);
  assert.equal(page.sent.length, before);
  assert.equal(page.$('lab-view').children.length, 0);
  // Shown again without the cache: nothing to do. From the cache: the page loads again.
  page.doc.defaultView.fire('pageshow', { persisted: false });
  assert.equal(page.reloads, 0);
  page.doc.defaultView.fire('pageshow', { persisted: true });
  assert.equal(page.reloads, 1);
});

test('#358 the two retry buttons: each shows only for a request of its own kind that still applies', async (t) => {
  const page = await open(t);
  assert.equal(page.shown('lab-retry'), false);
  assert.equal(page.shown('lab-retry-change'), false);
  // A read of the solution the service was too busy for.
  page.faults.push({ match: (p) => p === '/api/lab/node', answer: { status: 409, body: { ok: false, code: 'LAB_BUSY' } } });
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  page.$('spot-form').dispatch('submit');
  await until(() => page.shown('lab-retry'), 'the read can be tried again');
  assert.equal(page.shown('lab-retry-change'), false);
  assert.ok(page.text('lab-status').includes(labError('LAB_BUSY')));
  // Covered: no read is offered; uncovered, the same retry is back (the read is not made behind the user's back).
  const gate = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/gate', hold: gate.promise });
  page.doc.fire('visibilitychange');
  await until(() => /확인하고 있습니다/.test(page.view()), 'covered');
  assert.equal(page.shown('lab-retry'), false);
  gate.resolve();
  await until(() => page.shown('lab-retry'), 'the retry is back');
  assert.equal(page.has('.lab-matrix'), false);
  page.click('lab-retry');
  await until(() => page.has('.lab-matrix'), 'the solution is on screen');
  assert.equal(page.shown('lab-retry'), false);
  // A change (a new spot) the drill lock was too busy for: its own button, with its own words.
  page.faults.push({ match: (p) => p === '/api/lab/spot', answer: { status: 409, body: { ok: false, code: 'LOCKED' } } });
  page.$('spot-form').dispatch('submit');
  await until(() => page.shown('lab-retry-change'), 'the change can be made again');
  assert.equal(page.text('lab-retry-change'), '스팟 만들기·풀이 시작 다시 시도');
  assert.equal(page.shown('lab-retry'), false);
  assert.ok(page.has('.lab-matrix'), 'the solve that stands stays on screen');
  const standing = page.controller.state.spot.spotId;
  page.click('lab-retry-change');
  // Made: another spot, its solve, and its solution on screen (not the old one left standing).
  const { state } = page.controller;
  await until(() => !page.shown('lab-retry-change') && state.spot?.spotId !== standing && state.solve?.spotId === state.spot?.spotId
    && state.node !== null && page.has('.lab-matrix'), 'the change was made');
  assert.equal(page.sent.filter((line) => line === 'POST /api/lab/spot').length, 3);
});

test('#358 a hand list the service was too busy for is retried by the change button, with its own words', async (t) => {
  const storeDir = createOwnedTempDir('lab-page');
  const game = await playScriptedHands(storeDir, { hands: [{ hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] } } }] });
  const page = await open(t, { storeDir, search: `?game=${game.gameId}&hand=1` });
  await until(() => page.listed(1), 'hand 1 is listed');
  // Ask for it again with the list refused once.
  page.faults.push({ match: (p) => p.startsWith('/api/lab/hand?'), answer: { status: 409, body: { ok: false, code: 'LOCKED' } } });
  void page.controller.openHand(game.gameId, 1);
  await until(() => page.shown('lab-retry-change'), 'the list can be asked for again');
  assert.equal(page.text('lab-retry-change'), '핸드 요청 다시 시도');
  assert.equal(page.shown('lab-retry'), false);
  page.click('lab-retry-change');
  await until(() => page.listed(1) && !page.shown('lab-retry-change'), 'hand 1 is listed again');
});

test('#364 the range editor: opened from the spot\'s card, painted in place, solved as a spot of its own under its badge', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  const inEditor = (key) => [...page.$('range-editor').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  assert.ok(inView('toggle'), 'the toggle is on the spot\'s card');
  assert.equal(page.shown('range-editor'), false);
  assert.equal(page.$('range-editor').children.length, 0, 'no weight is on the page before it is read');
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open');
  assert.equal(page.$('range-editor').querySelectorAll('.lab-cell').length, 169);
  assert.equal(inView('toggle').getAttribute('aria-expanded'), 'true');
  // A cell painted with the brush: the same node, brought up to date in place, the focus where it was.
  const cell = inEditor('cell:72o');
  const brush = cell.textContent === '72o 100%' ? 0 : 1;
  inEditor(`brush:${brush}`).click();
  await until(() => inEditor(`brush:${brush}`).getAttribute('aria-pressed') === 'true', 'the brush is chosen');
  cell.focus();
  cell.click();
  await until(() => cell.textContent === `72o ${brush ? '100%' : '0%'}`, 'the cell is painted');
  // (Nodes are compared by identity as a truth value: a failed comparison of two nodes would print the whole page.)
  assert.ok(inEditor('cell:72o') === cell, 'brought up to date in place, not drawn anew');
  assert.ok(page.doc.activeElement === cell, 'the focus stays on the cell');
  assert.match(inEditor('summary').textContent, /기본값과 다름/);
  assert.equal(inEditor('submit').disabled, false);
  // Solved: a spot of its own takes the screen, with its badge and its note; the editor went with the spot it was for.
  inEditor('submit').click();
  await until(() => page.view().includes('직접 고친 레인지') && page.has('.lab-matrix'), 'the edited spot is solved and on screen', 60_000);
  assert.match(page.view(), /이 풀이는 직접 고친 레인지 기준입니다/);
  assert.match(page.view(), /레인지: BB 직접 고침 · BTN 기준표 v3/);
  assert.equal(page.shown('range-editor'), false);
  assert.equal(page.$('range-editor').children.length, 0);
  // The edited spot is edited further from its own ranges; another tab takes the editor off the page.
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open on the edited spot');
  assert.equal(inEditor('cell:72o').textContent, `72o ${brush ? '100%' : '0%'}`);
  page.click('tab-trainer');
  await until(() => !page.shown('range-editor'), 'the editor leaves with the tab');
  assert.equal(page.$('range-editor').children.length, 0);
  assert.ok(inView('toggle') === null, 'no toggle on the trainer tab');
  page.click('tab-spot');
  await page.settled();
  assert.equal(page.shown('range-editor'), false, 'not opened again behind the user\'s back');
  // Leaving the page takes the editor off with the rest.
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'opened again');
  page.doc.defaultView.fire('pagehide', { persisted: true });
  assert.deepEqual([page.shown('range-editor'), page.$('range-editor').children.length], [false, 0]);
});

// A wait with an end: a promise that never settles fails the test where it waits, not at the file's timeout.
function bounded(promise, what, ms = 20_000) {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`never: ${what}`)), ms); })]).finally(() => clearTimeout(timer));
}

test('#364 the editor\'s weights leave the page whatever else happens: a paint that fails, an opening called off, the page left with one on its way', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  const inEditor = (key) => [...page.$('range-editor').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  const cells = () => page.$('range-editor').querySelectorAll('.lab-cell').length;
  const reads = () => page.sent.filter((line) => line === 'POST /api/lab/spot-ranges').length;
  // Opened from the toggle: the focus goes into the card (which comes before the toggle in the page).
  inView('toggle').focus();
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open');
  assert.equal(cells(), 169);
  assert.equal(page.doc.activeElement?.dataset?.labEdit, 'title');
  // Closed while the rest of the page fails to paint: the weights come off all the same, and the focus that was in
  // the card goes to the toggle.
  // (The paint fails at its first step; a box that cannot be emptied one way is emptied another.)
  const tab = page.$('tab-spot');
  tab.setAttribute = function fail() { delete tab.setAttribute; throw new Error('paint failed'); };
  inEditor('close').focus();
  inEditor('close').click();
  assert.deepEqual([page.paintErrors.splice(0).map((error) => error.message), cells(), page.shown('range-editor')], [['paint failed'], 0, false]);
  assert.equal(page.doc.activeElement?.dataset?.labEdit, 'toggle');
  // The next paint (after a gate check) draws the page as it is.
  page.repeatGate();
  await bounded(page.settled(), 'the queue is through');
  assert.equal(inView('toggle').getAttribute('aria-expanded'), 'false');
  // An opening waiting behind a gate check is called off from beside the toggle: the focus follows, nothing is read.
  const gate = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/gate', hold: gate.promise });
  page.repeatGate();
  await until(() => page.sent.at(-1) === 'GET /api/lab/gate', 'the gate is asked');
  const before = reads();
  inView('toggle').focus();
  inView('toggle').click();
  assert.deepEqual([inView('toggle').disabled, inView('cancel')?.disabled], [true, false]);
  assert.ok(page.doc.activeElement === inView('cancel'), 'the focus moves to "cancel" while the toggle cannot take it');
  inView('cancel').click();
  assert.deepEqual([inView('cancel') === null, inView('toggle').disabled, page.doc.activeElement === inView('toggle')], [true, false, true]);
  gate.resolve();
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([reads(), cells(), page.shown('range-editor')], [before, 0, false]);
  // Left with an opening's answer on its way (the service has given it, weights and all): nothing of it reaches the
  // page.
  const held = deferred();
  const given = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/spot-ranges', answered: (answer) => given.resolve(answer), holdAnswer: held.promise });
  inView('toggle').click();
  const answer = await bounded(given.promise, 'the service answered the open');
  assert.deepEqual([answer.status, answer.body.ok, Object.keys(answer.body.ranges[0]).length > 0], [200, true, true], 'a real answer, with weights');
  page.doc.defaultView.fire('pagehide', { persisted: true });
  held.resolve();
  await bounded(page.settled(), 'the queue is through');
  await sleep(20);
  assert.deepEqual([cells(), page.shown('range-editor'), page.controller.state.editor.shown, page.controller.state.editor.waiting], [0, false, false, null]);
});

test('#364 a lost authorization told by the keepalive takes the weights off at once: an answer held past it paints nothing, and nothing more is sent', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  const cells = () => page.$('range-editor').querySelectorAll('.lab-cell').length;
  const held = deferred();
  const given = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/spot-ranges', answered: (answer) => given.resolve(answer), holdAnswer: held.promise });
  inView('toggle').click();
  const answer = await bounded(given.promise, 'the service answered the open');
  assert.deepEqual([answer.status, answer.body.ok, Object.keys(answer.body.ranges[0]).length > 0], [200, true, true], 'a real answer, with weights');
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 401, body: { ok: false, code: 'UNAUTHORIZED' } } });
  await bounded(page.beat(), 'the keepalive beat');
  assert.equal(page.controller.state.lost, true);
  assert.ok((page.text('lab-status') + page.view()).includes(labError('UNAUTHORIZED')), 'the page says so');
  // The answer that was on its way (the service gave it: the weights are real) arrives: nothing is painted.
  held.resolve();
  await bounded(page.settled(), 'the queue is through');
  await sleep(20);
  assert.deepEqual([cells(), page.shown('range-editor'), page.$('range-editor').children.length], [0, false, 0]);
  // What cannot be answered any more is not on offer, and nothing the service gave stays: the solution, its progress.
  assert.deepEqual([page.shown('solve-more'), page.shown('solve-panel'), page.$('spot-submit').disabled, page.has('.lab-matrix'), page.has('.lab-summary')], [false, false, true, false, false]);
  // Nothing more is sent with the same credentials: not the gate check, not another open, not the keepalive.
  const before = page.sent.length;
  page.repeatGate();
  assert.ok(inView('toggle') === null, 'no edit toggle is offered once the authorization was refused');
  await bounded(page.beat(), 'the keepalive beat');
  await bounded(page.settled(), 'the queue is through');
  await sleep(20);
  assert.equal(page.sent.length, before);
});

test('#363 the trainer record on the page: its card on the trainer tab with or without a spot, an answer sent by its id, a row not kept said, leaving the page takes it off', async (t) => {
  const page = await open(t);
  const card = () => page.$('lab-view').querySelectorAll('.lab-history')[0] ?? null;
  const load = () => card().querySelectorAll('[data-history="load"]')[0];
  const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  const rows = () => { const file = path.join(page.storeDir, '.training', 'lab-trainer.json'); return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).rows.length : 0; };
  page.click('tab-trainer');
  await until(() => card() !== null, 'the card on the trainer tab, with no spot yet');
  assert.match(card().textContent, /최근 7일/);
  load().click();
  await until(() => card()?.textContent.includes('이 기간에 기록된 답이 없습니다.'), 'an empty record');
  assert.match(card().textContent, /남아 있는 답 0개/);
  // A spot solved, a question on the trainer tab, answered: by its id, and kept.
  page.click('tab-spot');
  await riverSpot(page);
  page.click('tab-trainer');
  await until(() => choices().length > 1, 'a question');
  choices()[0].click();
  await until(() => page.view().includes('고른 행동'), 'its feedback');
  assert.deepEqual([page.has('.lab-unrecorded'), rows(), page.sent.includes('POST /api/lab/answer'), page.sent.includes('POST /api/lab/grade')], [false, 1, true, false]);
  assert.ok(page.view().includes('별개의 집계'), 'where the answer went is said');
  assert.deepEqual([page.shown('help-trainer-log'), page.shown('help-trainer-none')], [true, false], 'the help says this service keeps answers');
  load().click();
  await until(() => card()?.textContent.includes('남아 있는 답 1개'), 'the record holds the answer');
  // A record the service cannot write to (a newer build's file, put there by a restore): the service says the row was
  // not kept, the page says so under the feedback (and does not say it was kept), and the record's card says why it
  // cannot be read.
  const file = path.join(page.storeDir, '.training', 'lab-trainer.json');
  const newer = JSON.stringify({ schemaVersion: 2, kind: 'lab-trainer', rows: [] });
  fs.writeFileSync(file, newer);
  page.clickIn('lab-view', '다음 문제');
  await until(() => choices().length > 1 && !choices()[0].disabled, 'the next question');
  choices()[0].click();
  await until(() => page.has('.lab-unrecorded'), 'the notice');
  assert.equal(page.view().includes('별개의 집계'), false, 'nothing says this answer was kept');
  assert.equal(fs.readFileSync(file, 'utf8'), newer, 'the newer file is left as it was');
  load().click();
  await until(() => page.has('.lab-history-unavailable'), 'the reason the record cannot be read');
  assert.match(card().textContent, /기록을 읽을 수 없습니다/);
  assert.equal(card().textContent.includes('남아 있는 답'), false);
  // Leaving the page takes the trends off with the rest.
  page.doc.defaultView.fire('pagehide', { persisted: true });
  assert.equal(page.view().includes('기록을 읽을 수 없습니다'), false);
});

test('#363 an older service that keeps no record: no card, and the answer is graded by the old route', async (t) => {
  const page = await open(t, { faults: [{ match: (p) => p.split('?')[0] === '/api/lab/presets', answer: (body) => { const { trainerLog: _kept, ...older } = body; return older; } }] });
  const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  page.click('tab-trainer');
  await page.settled();
  assert.equal(page.has('.lab-history'), false);
  page.click('tab-spot');
  await riverSpot(page);
  page.click('tab-trainer');
  await until(() => choices().length > 1, 'a question');
  choices()[0].click();
  await until(() => page.view().includes('고른 행동'), 'its feedback');
  assert.deepEqual([page.has('.lab-history'), page.sent.includes('POST /api/lab/grade'), page.sent.includes('POST /api/lab/answer')], [false, true, false]);
  assert.ok(page.view().includes('저장하지 않습니다'));
  assert.deepEqual([page.shown('help-trainer-log'), page.shown('help-trainer-none')], [false, true], 'the help says this service keeps nothing');
  assert.equal(fs.existsSync(path.join(page.storeDir, '.training', 'lab-trainer.json')), false);
});

test('#364 the page is left the same way whichever way it is left: closing its controller, or a pagehide whose paint fails', async (t) => {
  for (const how of ['dispose', 'pagehide']) {
    const page = await open(t);
    await riverSpot(page);
    const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
    const cells = () => page.$('range-editor').querySelectorAll('.lab-cell').length;
    inView('toggle').click();
    await until(() => page.shown('range-editor'), 'the editor is open');
    assert.equal(cells(), 169);
    if (how === 'dispose') page.controller.dispose();
    else {
      const lab = page.$('lab-view');
      lab.replaceChildren = function fail() { delete lab.replaceChildren; throw new Error('paint failed'); };
      page.doc.defaultView.fire('pagehide', { persisted: true });
    }
    assert.deepEqual([cells(), page.shown('range-editor'), page.controller.state.editor.shown], [0, false, false], how);
    // The solution goes too, even when emptying the view the first way fails.
    assert.deepEqual([page.$('lab-view').children.length, page.has('.lab-matrix')], [0, false], how);
    assert.deepEqual([page.heartbeatStopped, page.repeatsStopped.length], [true, 1], `${how}: everything stopped`);
    assert.equal(page.text('lab-status'), '');
  }
});

test('#364 the keyboard keeps its place in the card: a reset or a submit that cannot be used any more hands the focus to the title', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  const inEditor = (key) => [...page.$('range-editor').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open');
  // (As a browser may: the focus leaves a control the moment it is disabled.)
  const blurs = (node) => {
    let value = node.disabled;
    Object.defineProperty(node, 'disabled', { configurable: true, get: () => value,
      set: (next) => { value = next; if (next && page.doc.activeElement === node) page.doc.activeElement = page.doc.body; } });
  };
  inEditor('cell:72o').click();
  assert.equal(inEditor('reset-side').disabled, false);
  blurs(inEditor('reset-side'));
  blurs(inEditor('submit'));
  inEditor('reset-side').focus();
  inEditor('reset-side').click();
  assert.deepEqual([inEditor('reset-side').disabled, page.doc.activeElement === inEditor('title')], [true, true]);
  // The submit, held while it is on its way.
  inEditor('cell:72o').click();
  const held = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/spot-edit', hold: held.promise });
  inEditor('submit').focus();
  inEditor('submit').click();
  assert.deepEqual([inEditor('submit').disabled, page.doc.activeElement === inEditor('title')], [true, true]);
  held.resolve();
  await bounded(page.settled(), 'the queue is through');
});

test('#364 the editor\'s weights leave the page even when emptying the card itself fails: closing it, a cover, or the page left', async (t) => {
  for (const how of ['close', 'cover', 'dispose']) {
    const page = await open(t);
    await riverSpot(page);
    const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
    const inEditor = (key) => [...page.$('range-editor').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
    const cells = () => page.$('range-editor').querySelectorAll('.lab-cell').length;
    inView('toggle').click();
    await until(() => page.shown('range-editor'), 'the editor is open');
    assert.equal(cells(), 169);
    const box = page.$('range-editor');
    box.replaceChildren = function fail() { delete box.replaceChildren; throw new Error('emptying failed'); };
    if (how === 'close') inEditor('close').click();
    else if (how === 'cover') page.controller.resume();
    else page.controller.dispose();
    assert.deepEqual([cells(), page.shown('range-editor'), box.hidden], [0, false, true], how);
    await bounded(page.settled(), 'the queue is through');
  }
});

test('#364 a solve the page stopped following, then a refused authorization: no way to look again is offered, and the solve comes off', async (t) => {
  const page = await open(t);
  page.faults.push({ match: (p, init) => p === '/api/lab/solve' && init.method === 'POST', answer: (body) => ({ ...body, solve: { ...body.solve, state: 'running' } }) });
  page.faults.push({ match: (p) => p.startsWith('/api/lab/solve?id='), answer: 'throw', keep: true });
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  page.$('spot-form').dispatch('submit');
  await until(() => page.shown('solve-recheck'), 'the page stopped following the solve');
  assert.ok(page.view().includes(LAB_STALLED_KO));
  assert.ok(page.text('solve-line').length > 0);
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
  await bounded(page.beat(), 'the keepalive beat');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([page.shown('solve-recheck'), page.view().includes(LAB_STALLED_KO), page.shown('solve-panel'), page.text('solve-line'), page.text('lab-status')],
    [false, false, false, '', labError('FORBIDDEN')]);
  // Asked to look again all the same: nothing is sent.
  const before = page.sent.length;
  page.controller.recheck();
  await bounded(page.settled(), 'the queue is through');
  await sleep(20);
  assert.deepEqual([page.sent.length, page.controller.state.stalled, page.controller.state.solve], [before, false, null]);
});

test('#364 the editor\'s card is emptied by the next way when the first keeps failing: one child at a time, or its text', async (t) => {
  for (const how of ['removeChild', 'textContent']) {
    const page = await open(t);
    await riverSpot(page);
    const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
    const inEditor = (key) => [...page.$('range-editor').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
    const cells = () => page.$('range-editor').querySelectorAll('.lab-cell').length;
    inView('toggle').click();
    await until(() => page.shown('range-editor'), 'the editor is open');
    assert.equal(cells(), 169);
    // A card whose `replaceChildren` always throws, with the child links a browser has (the small DOM has none).
    const box = page.$('range-editor');
    const used = [];
    box.replaceChildren = () => { used.push('replaceChildren'); throw new Error('emptying failed'); };
    Object.defineProperty(box, 'lastChild', { configurable: true, get: () => box.children.at(-1) ?? null });
    Object.defineProperty(box, 'firstChild', { configurable: true, get: () => box.children[0] ?? null });
    const remove = box.removeChild.bind(box);
    box.removeChild = (child) => { used.push('removeChild'); if (how === 'textContent') throw new Error('removing failed'); return remove(child); };
    // (A browser's text setter does not go through `replaceChildren`.)
    if (how === 'textContent') {
      Object.defineProperty(box, 'textContent', { configurable: true, get: () => '', set: () => { used.push('textContent'); for (const child of box.children) child.parentNode = null; box.children = []; } });
    }
    inEditor('close').click();
    assert.deepEqual([cells(), page.shown('range-editor'), box.hidden], [0, false, true], how);
    assert.deepEqual([...new Set(used)], how === 'removeChild' ? ['replaceChildren', 'removeChild'] : ['replaceChildren', 'removeChild', 'textContent'], how);
    await bounded(page.settled(), 'the queue is through');
  }
});

test('#364 a cover, practice that moves on meanwhile, the cover lifted, the editor opened again: nothing of it comes back by itself, and its charts are on record under the new run before a weight is painted', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const ledger = path.join(page.storeDir, '.training', 'grid-exposure-log.json');
  const rows = () => (fs.existsSync(ledger) ? JSON.parse(fs.readFileSync(ledger, 'utf8')).rows : []);
  const keys = [...new Set(rows().map((row) => row.spotKey))].sort();
  assert.ok(keys.length >= 2, 'the spot\'s charts were recorded when it was made');
  const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  const cells = () => page.$('range-editor').querySelectorAll('.lab-cell').length;
  const opens = () => page.sent.filter((line) => line.endsWith(' /api/lab/spot-ranges')).length;
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open');
  // The page comes back into view: covered, the weights leave at once.
  const nodeReads = () => page.sent.filter((line) => line.endsWith(' /api/lab/node')).length;
  const readsBefore = nodeReads();
  const back = page.controller.resume();
  assert.deepEqual([cells(), page.shown('range-editor')], [0, false]);
  // Practice moves on meanwhile: a free run starts.
  const before = rows().length;
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.writeFileSync(path.join(page.storeDir, '.training', 'drill-session.json'), JSON.stringify({ sessionId: '22222222-2222-4222-8222-222222222222', mode: 'free', queue: [{}, {}], index: 0, answers: [], pending: null }));
  const opened = opens();
  await bounded(back, 'the gate check');
  await bounded(page.settled(), 'the queue is through');
  await until(() => page.has('.lab-matrix'), 'the solution is back');
  assert.deepEqual([cells(), page.shown('range-editor'), opens()], [0, false, opened], 'lifting the cover opens nothing of the editor');
  // Nothing read while the cover was lifted put the charts on record under the new run (the solution shown is the
  // one read before): what the reopening records below is its own.
  assert.deepEqual([nodeReads(), rows().length], [readsBefore, before], 'no content read and no record while uncovering');
  // Opened again by the user: when the service answers, the charts are on record under the new run and no weight
  // has been painted.
  let atAnswer = null;
  page.faults.push({ match: (p) => p === '/api/lab/spot-ranges', answered: () => { atAnswer = { keys: rows().slice(before).map((row) => row.spotKey).sort(), cells: cells() }; } });
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open again');
  assert.deepEqual(atAnswer, { keys, cells: 0 });
  assert.equal(cells(), 169);
});

test('#363 t2: trends the authorization no longer covers leave the page even when the rest of it fails to paint; so does leaving the page', async (t) => {
  for (const how of ['keepalive', 'pagehide', 'focus']) {
    const page = await open(t);
    const card = () => page.$('lab-view').querySelectorAll('.lab-history')[0] ?? null;
    page.click('tab-trainer');
    await until(() => card() !== null, 'the card');
    card().querySelectorAll('[data-history="load"]')[0].click();
    await until(() => card()?.textContent.includes('남아 있는 답 0개'), 'the trends');
    const painted = card();
    const lab = page.$('lab-view');
    // The redraw fails where it puts the page back together (`keepalive`: the tabs; `pagehide`: the first way of
    // emptying the view), or (`focus`) where it first looks at the page.
    if (how === 'focus') lab.contains = function fail() { delete lab.contains; throw new Error('focus look failed'); };
    else if (how === 'keepalive') failPaints(page, 1);
    else lab.replaceChildren = function fail() { delete lab.replaceChildren; throw new Error('paint failed'); };
    if (how === 'focus') {
      page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
      await bounded(page.beat(), 'the keepalive beat');
      assert.equal(Object.hasOwn(lab, 'contains'), false, 'the look for the focus was made, and failed');
      assert.equal(page.controller.state.history, null);
    } else if (how === 'keepalive') {
      page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
      await bounded(page.beat(), 'the keepalive beat');
      assert.deepEqual(page.paintErrors.splice(0).map((error) => error.message), ['paint failed']);
      assert.equal(page.controller.state.history, null);
    } else page.doc.defaultView.fire('pagehide', { persisted: true });
    // The card the trends were painted on is still in the page (its paint failed), hidden and empty.
    assert.equal(painted.parentNode === lab || painted.parentNode === null, true);
    assert.deepEqual([painted.hidden, painted.textContent.includes('남아 있는 답'), page.view().includes('남아 있는 답')], [true, false, false], how);
  }
});

test('#364 i5: after a refused authorization a trainer question, its grade and "next question" come off; nothing is sent', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  page.click('tab-trainer');
  const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  const next = () => [...page.$('lab-view').querySelectorAll('button')].find((button) => button.textContent === '다음 문제') ?? null;
  await until(() => choices().length > 1 && !choices()[0].disabled, 'a question');
  choices()[0].click();
  await until(() => next() !== null, 'its feedback and "next question"');
  assert.equal(next().disabled, false);
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 401, body: { ok: false, code: 'UNAUTHORIZED' } } });
  await bounded(page.beat(), 'the keepalive beat');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([next(), choices().length, page.has('.lab-grade'), page.shown('solve-panel'), page.text('lab-status')], [null, 0, false, false, labError('UNAUTHORIZED')]);
  const before = page.sent.length;
  await page.controller.deal();
  await page.controller.answer(0);
  await bounded(page.settled(), 'the queue is through');
  assert.equal(page.sent.length, before, 'nothing is sent');
});

test('#364 i5: a solve stopped before its first iteration, then a refused authorization: the solve and its hint come off', async (t) => {
  const page = await open(t);
  page.faults.push({ match: (p, init) => p === '/api/lab/solve' && init.method === 'POST', answer: (body) => ({ ...body, solve: { ...body.solve, state: 'done', running: false, iteration: 0, revision: 0, stopped: 'stopped' } }) });
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  page.$('spot-form').dispatch('submit');
  await until(() => page.text('solve-note') === LAB_NOTHING_SOLVED_KO, 'the hint to solve more');
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 401, body: { ok: false, code: 'UNAUTHORIZED' } } });
  await bounded(page.beat(), 'the keepalive beat');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([page.text('solve-note'), page.view().includes(LAB_NOTHING_SOLVED_KO), page.shown('solve-more'), page.shown('solve-panel')], ['', false, false, false]);
});

test('#363 t6: a refused authorization takes a trainer grade, a question\'s final refusal and the record\'s card (loaded or not) off the screen in its own step, even when the paint after it fails', async (t) => {
  for (const what of ['grade', 'final refusal', 'unloaded card']) {
    const page = await open(t);
    const card = () => page.$('lab-view').querySelectorAll('.lab-history')[0] ?? null;
    const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
    if (what === 'unloaded card') {
      page.click('tab-trainer');
      await until(() => card() !== null, 'the card');
    } else {
      await riverSpot(page);
      page.click('tab-trainer');
      await until(() => choices().length > 1 && !choices()[0].disabled, 'a question');
      if (what === 'final refusal') page.faults.push({ match: (p) => p === '/api/lab/answer', answer: { status: 409, body: { ok: false, code: 'LAB_ANSWERED' } } });
      choices()[0].click();
      if (what === 'grade') await until(() => page.has('.lab-grade'), 'its grade');
      else await until(() => page.view().includes(labError('LAB_ANSWERED')), 'the final refusal');
    }
    const painted = card();
    assert.ok(painted && !painted.hidden, `${what}: the record's card is on screen`);
    failPaints(page, 1);
    page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
    const before = page.sent.length;
    await bounded(page.beat(), 'the keepalive beat');
    assert.deepEqual(page.paintErrors.splice(0).map((error) => error.message), ['paint failed'], `${what}: the paint after the refusal failed`);
    assert.deepEqual([page.$('lab-view').children.length, page.has('.lab-grade'), page.view().includes(labError('LAB_ANSWERED')), painted.hidden, painted.children.length],
      [0, false, false, true, 0], what);
    await bounded(page.settled(), 'the queue is through');
    assert.deepEqual(page.sent.slice(before).filter((line) => !line.endsWith(' /api/heartbeat')), [], `${what}: nothing sent after the refusal`);
  }
});

test('#363 t7: a refusal heard while the page is first painted after the presets (the trainer tab picked meanwhile) leaves no record card on the page', async (t) => {
  const presets = deferred();
  const page = await open(t, { faults: [{ match: (p) => p.split('?')[0] === '/api/lab/presets', holdAnswer: presets.promise }], waitPresets: false });
  page.click('tab-trainer');
  // Heard as the paint made once the form is filled (the one after the presets) puts the record's card into the view;
  // the paints that follow fail (so none of them clears what that paint goes on to put in).
  const lab = page.$('lab-view');
  const proto = Object.getPrototypeOf(lab);
  const own = proto.append;
  t.after(() => { proto.append = own; });
  let heard = false;
  let heldInside = null;
  proto.append = function hearing(...nodes) {
    if (!heard && page.$('f-seated').children.length > 0 && nodes.some((node) => node?.classList?.contains?.('lab-history'))) {
      heard = true;
      failPaints(page, 50);
      page.controller.heard('FORBIDDEN');
      // A paint made the way every other is: the refusal waits for it to be over.
      heldInside = !page.controller.authLost();
    }
    return own.apply(this, nodes);
  };
  presets.resolve();
  await until(() => heard, 'the refusal is heard as the card goes in');
  await bounded(page.settled(), 'the queue is through');
  await new Promise((resolve) => setTimeout(resolve, 10));
  proto.append = own;
  const cards = [...lab.querySelectorAll('.lab-history')].filter((card) => !card.hidden);
  delete page.$('tab-spot').setAttribute;
  const failed = page.paintErrors.splice(0).map((error) => error.message);
  assert.ok(failed.length > 0 && failed.every((message) => message === 'paint failed'), failed.join(' / '));
  assert.deepEqual([heldInside, cards.length, page.controller.authLost()], [true, 0, true]);
});

test('#363 after a refused authorization the trends\' card comes off, and nothing asks for them: not its old button, not another period', async (t) => {
  const page = await open(t);
  const card = () => page.$('lab-view').querySelectorAll('.lab-history')[0] ?? null;
  const load = () => card()?.querySelectorAll('[data-history="load"]')[0] ?? null;
  page.click('tab-trainer');
  await until(() => load() !== null, 'the card');
  const held = load();
  const period = page.controller.state.historyPeriod;
  assert.equal(held.disabled, false);
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
  await bounded(page.beat(), 'the keepalive beat');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([card(), page.view().includes('트레이너 기록'), page.text('lab-status')], [null, false, labError('FORBIDDEN')]);
  const before = page.sent.filter((line) => line.endsWith(' /api/lab/trainer-history')).length;
  held.click();
  page.controller.loadHistory();
  page.controller.setHistoryPeriod(period === '7d' ? '30d' : '7d');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([page.sent.filter((line) => line.endsWith(' /api/lab/trainer-history')).length, page.controller.state.historyLoading, page.controller.state.history,
    page.controller.state.historyPeriod], [before, false, null, period]);
});

test('#364 a redraw whose look for the focus fails still takes weights the grant no longer covers off the page, and paints the rest', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  const cells = () => page.$('range-editor').querySelectorAll('.lab-cell').length;
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open');
  assert.equal(cells(), 169);
  const lab = page.$('lab-view');
  let looked = 0;
  lab.contains = function fail() { looked += 1; delete lab.contains; throw new Error('focus look failed'); };
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
  await bounded(page.beat(), 'the keepalive beat');
  assert.equal(looked, 1, 'the look for the focus failed at the redraw that withdrew the grant');
  // The rest is painted: the notice of the refusal, and the editor's toggle is no longer offered.
  assert.deepEqual([cells(), page.shown('range-editor'), page.text('lab-status'), inView('toggle')?.disabled ?? true], [0, false, labError('FORBIDDEN'), true]);
});

const refuse = async (page, code = 'FORBIDDEN') => {
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: code === 'UNAUTHORIZED' ? 401 : 403, body: { ok: false, code } } });
  await bounded(page.beat(), 'the keepalive beat');
  await bounded(page.settled(), 'the queue is through');
};
// The elements matching `inner` inside the first `selector` of the view (the small DOM has no descendant selectors).
const inside = (page, selector, inner) => [...(page.$('lab-view').querySelectorAll(selector)[0]?.querySelectorAll(inner) ?? [])];
// A paint that fails `times` times, at its first step (whatever it was about to draw is not drawn).
const failPaints = (page, times) => {
  const tab = page.$('tab-spot');
  const set = tab.setAttribute;
  let left = times;
  tab.setAttribute = function failing(...args) { if (left > 0) { left -= 1; if (left === 0) delete tab.setAttribute; throw new Error('paint failed'); } return set.apply(this, args); };
};

test('#364 i7: after a refused authorization nothing the service gave stays on the page, whatever tab it was on: the solution, a question, a running solve, a played hand', async (t) => {
  // The solution, with its path and moves.
  const page = await open(t);
  await riverSpot(page);
  await page.controller.descend(0);
  await until(() => inside(page, '.lab-crumbs', 'button').length === 2, 'a step down the path');
  const names = inside(page, '.lab-matrix', '.lab-cell').map((cell) => cell.getAttribute('aria-label'));
  assert.ok(names.length === 169 && page.has('.lab-summary'));
  assert.equal(new Set(names.filter((name) => typeof name === 'string' && name.length > 0)).size, 169, 'every cell has a name of its own');
  await refuse(page);
  assert.deepEqual([page.$('lab-view').children.length, page.shown('solve-panel'), page.text('lab-status')], [0, false, labError('FORBIDDEN')]);
  const before = page.sent.length;
  await page.controller.descend(0);
  await page.controller.back(0);
  await page.controller.more();
  await bounded(page.settled(), 'the queue is through');
  assert.equal(page.sent.length, before, 'nothing is sent');
  // An unanswered question.
  const trainer = await open(t);
  await riverSpot(trainer);
  trainer.click('tab-trainer');
  const choices = () => [...(trainer.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  await until(() => choices().length > 1 && choices().every((button) => !button.disabled), 'an unanswered question');
  await refuse(trainer, 'UNAUTHORIZED');
  assert.deepEqual([choices().length, trainer.$('lab-view').children.length, trainer.text('lab-status')], [0, 0, labError('UNAUTHORIZED')]);
  // A solve still running: its stop goes with it.
  const running = await open(t);
  running.faults.push({ match: (p, init) => p === '/api/lab/solve' && init.method === 'POST', answer: (body) => ({ ...body, solve: { ...body.solve, state: 'running', running: true } }) });
  running.faults.push({ match: (p) => p.startsWith('/api/lab/solve?id='), answer: (body) => ({ ...body, solve: { ...body.solve, state: 'running', running: true } }), keep: true });
  running.$('f-street').value = 'river';
  running.$('f-street').dispatch('change');
  running.$('spot-form').dispatch('submit');
  await until(() => running.shown('solve-stop') && !running.$('solve-stop').disabled, 'the stop is offered');
  await refuse(running);
  assert.deepEqual([running.shown('solve-stop'), running.shown('solve-panel'), running.text('solve-line')], [false, false, '']);
  // A solve stopped before its first iteration, seen from the trainer tab.
  const zero = await open(t);
  zero.faults.push({ match: (p, init) => p === '/api/lab/solve' && init.method === 'POST', answer: (body) => ({ ...body, solve: { ...body.solve, state: 'done', running: false, iteration: 0, revision: 0, stopped: 'stopped' } }) });
  zero.$('f-street').value = 'river';
  zero.$('f-street').dispatch('change');
  zero.$('spot-form').dispatch('submit');
  await until(() => zero.text('solve-note') === LAB_NOTHING_SOLVED_KO, 'the hint to solve more');
  zero.click('tab-trainer');
  await until(() => zero.view().includes(LAB_NOTHING_SOLVED_KO), 'the trainer tab says so too');
  await refuse(zero);
  assert.deepEqual([zero.view().includes(LAB_NOTHING_SOLVED_KO), zero.text('solve-note'), zero.$('lab-view').children.length], [false, '', 0]);
});

test('#364 i7: after a refused authorization a played hand\'s decisions come off, and no hint points at another way in', async (t) => {
  const storeDir = createOwnedTempDir('lab-page');
  const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
  const played = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
  const game = await playScriptedHands(storeDir, { hands: [played] });
  const page = await open(t, { storeDir, search: `?game=${game.gameId}&hand=1` });
  await until(() => page.listed(1), 'hand 1 is listed');
  const rows = () => [...(page.$('hand-panel').querySelectorAll('.lab-decisions')[0]?.querySelectorAll('button') ?? [])];
  assert.ok(rows().some((button) => !button.disabled), 'an eligible row is offered');
  await refuse(page);
  assert.deepEqual([rows().length, page.$('hand-panel').children.length, page.text('lab-status')], [0, 0, labError('FORBIDDEN')]);
});

test('#364 i7: a node whose paints failed is not shown first by a paint after the refusal, even when another tab was painted in between', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const root = inside(page, '.lab-crumbs', 'button').length;
  // The step down is read and installed, but neither its own paint nor the queue's last one draws it.
  failPaints(page, 2);
  await page.controller.descend(0);
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual(page.paintErrors.splice(0).map((error) => error.message), ['paint failed', 'paint failed']);
  assert.equal(inside(page, '.lab-crumbs', 'button').length, root, 'the step down was never drawn');
  // Another tab is painted, then the authorization is refused, then the spot tab is opened again.
  page.click('tab-mine');
  await bounded(page.settled(), 'the queue is through');
  await refuse(page);
  page.click('tab-spot');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([page.has('.lab-matrix'), page.has('.lab-crumbs'), page.text('lab-status')], [false, false, labError('FORBIDDEN')]);
});

test('#364 i7: an edited spot whose first paint failed is not shown first by the paint of a refusal of its solve', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
  inView('toggle').click();
  await until(() => page.shown('range-editor'), 'the editor is open');
  page.controller.paintClass('22');
  // Once the edit is made, the next paint fails, and the edited spot's solve is refused for its authorization.
  page.faults.push({ match: (p) => p === '/api/lab/spot-edit', answered: () => failPaints(page, 1) });
  page.faults.push({ match: (p, init) => p === '/api/lab/solve' && init.method === 'POST', answer: { status: 401, body: { ok: false, code: 'UNAUTHORIZED' } } });
  // Every badge put into the view is recorded as it is put in (a badge added and taken off between two looks counts).
  let badges = 0;
  const lab = page.$('lab-view');
  const own = Object.getPrototypeOf(lab).append;
  const holds = (node) => node?.classList?.contains?.('lab-edited') || (node?.querySelectorAll?.('.lab-edited').length ?? 0) > 0;
  lab.append = function counting(...nodes) { badges += nodes.filter(holds).length; return own.apply(this, nodes); };
  t.after(() => { delete lab.append; });
  await page.controller.submitEdit();
  await bounded(page.settled(), 'the queue is through');
  delete lab.append;
  assert.deepEqual(page.paintErrors.splice(0).map((error) => error.message), ['paint failed']);
  assert.deepEqual([page.has('.lab-edited'), page.has('.lab-summary'), badges, page.text('lab-status')], [false, false, 0, labError('UNAUTHORIZED')]);
});

test('#364 i9: a refusal, a cover or leaving the page, from inside the very insertion of the editor\'s weights or of the matrix, takes nothing back with it: once that paint is over they are off, and nothing more is sent', async (t) => {
  // Set off as the editor's card is filled with the weights (`replaceChildren` carrying them); as the matrix is put
  // into the view for a switch to the opponent's range (the `append` carrying the grid, a paint of the page alone).
  for (const how of ['refusal', 'cover', 'leave']) {
    for (const where of ['editor', 'matrix']) {
      const label = `${how}, ${where}`;
      const page = await open(t);
      await riverSpot(page);
      const box = page.$('range-editor');
      const lab = page.$('lab-view');
      const inView = (key) => [...lab.querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
      const cells = () => box.querySelectorAll('.lab-cell').length + lab.querySelectorAll('.lab-cell').length;
      let inside = null;
      const act = () => {
        // (Counted before the act, so that a request sent by the act itself is seen.)
        const sent = page.sent.length;
        if (how === 'refusal') page.controller.heard('FORBIDDEN');
        else if (how === 'cover') page.endMinute();
        else page.doc.defaultView.fire('pagehide', { persisted: true });
        inside = { held: !page.controller.authLost(), sent };
      };
      const proto = Object.getPrototypeOf(lab);
      const own = { replaceChildren: proto.replaceChildren, append: proto.append };
      const restore = () => Object.assign(proto, own);
      t.after(restore);
      let armed = false;
      const carries = (nodes, cls) => nodes.some((node) => node?.classList?.contains?.(cls) || (node?.querySelectorAll?.(`.${cls}`).length ?? 0) > 0);
      if (where === 'editor') {
        proto.replaceChildren = function hearing(...nodes) { if (armed && this === box && carries(nodes, 'lab-cell')) { armed = false; act(); } return own.replaceChildren.apply(this, nodes); };
        page.faults.push({ match: (p) => p === '/api/lab/spot-ranges', answered: () => { armed = true; } });
        inView('toggle').click();
      } else {
        assert.equal(lab.querySelectorAll('.lab-matrix').length, 1, label);
        proto.append = function hearing(...nodes) { if (armed && carries(nodes, 'lab-matrix')) { armed = false; act(); } return own.append.apply(this, nodes); };
        armed = true;
        page.controller.setView('opponent');
      }
      await until(() => inside !== null, `${label}: set off inside the insertion`);
      await bounded(page.settled(), 'the queue is through');
      restore();
      if (how === 'refusal') {
        assert.equal(inside.held, true, `${label}: held while the paint was going on`);
        assert.deepEqual([page.controller.authLost(), page.text('lab-status')], [true, labError('FORBIDDEN')], label);
      }
      if (how === 'cover') assert.equal(page.controller.state.veiled, true, label);
      // (A refusal drops the editor; a cover, or leaving, closes it: the weights come back only through a new read.)
      const editor = page.controller.state.editor;
      assert.deepEqual([cells(), box.children.length, box.hidden, how === 'refusal' ? editor : Boolean(editor?.open || editor?.shown)],
        [0, 0, true, how === 'refusal' ? null : false], label);
      if (how === 'leave') assert.equal(lab.children.length, 0, `${label}: the view is empty`);
      assert.deepEqual(page.sent.slice(inside.sent).filter((line) => !line.endsWith(' /api/heartbeat')), [], `${label}: nothing sent after it`);
    }
  }
});

test('#364 i9: a refusal held during a paint keeps everything from being sent, the keepalive too, and still takes effect when the page is left before it did', async (t) => {
  // A keepalive beat set off inside the paint, just before the refusal is heard there: it runs before the refusal's
  // own turn, and sends nothing.
  const page = await open(t);
  await riverSpot(page);
  const tab = page.$('tab-spot');
  const set = tab.setAttribute;
  let fired = false;
  tab.setAttribute = function hearing(...args) {
    delete tab.setAttribute;
    fired = true;
    queueMicrotask(() => { void page.beat(); });
    page.controller.heard('FORBIDDEN');
    return set.apply(this, args);
  };
  const before = page.sent.length;
  page.controller.setView('opponent');
  await bounded(page.settled(), 'the queue is through');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(fired, true);
  assert.deepEqual([page.sent.slice(before), page.controller.authLost(), page.controller.state.spot], [[], true, null]);
});

test('#364 i10: a refusal heard during a paint and still held when the page is left takes effect all the same', async (t) => {
  // The page left right after a paint that heard a refusal, before the refusal's turn: it is withdrawn all the same.
  const left = await open(t);
  await riverSpot(left);
  const tab = left.$('tab-spot');
  const set = tab.setAttribute;
  let fired = false;
  tab.setAttribute = function hearing(...args) { delete tab.setAttribute; fired = true; left.controller.heard('FORBIDDEN'); return set.apply(this, args); };
  left.controller.setView('opponent');
  // Heard, and not yet taken effect: the page still holds its spot.
  assert.deepEqual([fired, left.controller.authLost(), Boolean(left.controller.state.spot), Boolean(left.controller.state.solve)], [true, false, true, true], 'held, not yet taken effect');
  left.doc.defaultView.fire('pagehide', { persisted: true });
  assert.deepEqual([left.controller.authLost(), left.controller.state.spot, left.controller.state.solve, left.controller.state.editor], [true, null, null, null]);
});

test('#364 i10: what a step takes down comes off even when the paint it happened in was the last of those the page makes in a row, and nothing is painted once the page is left', async (t) => {
  // (In a browser nothing reaches the controller from inside a DOM call: these set it off from there all the same.)
  // The view switched from inside each of three insertions of the matrix in a row; in the fourth, a cover — or a
  // refusal and the page being left.
  for (const how of ['cover', 'refusal and leave']) {
    const page = await open(t);
    await riverSpot(page);
    const lab = page.$('lab-view');
    const proto = Object.getPrototypeOf(lab);
    const own = proto.append;
    t.after(() => { proto.append = own; });
    // (A paint puts the grid in twice — into its frame, then the frame into the view: the first of each paint is the
    // one acted on. A paint starts by marking the tab that is open.)
    const tab = page.$('tab-spot');
    const mark = tab.setAttribute;
    let fresh = false;
    tab.setAttribute = function marking(...args) { if (args[0] === 'aria-pressed') fresh = true; return mark.apply(this, args); };
    let inserted = 0;
    const carries = (nodes) => nodes.some((node) => node?.classList?.contains?.('lab-matrix') || (node?.querySelectorAll?.('.lab-matrix').length ?? 0) > 0);
    proto.append = function hearing(...nodes) {
      if (fresh && carries(nodes) && inserted < 4) {
        fresh = false;
        inserted += 1;
        if (inserted < 4) page.controller.setView(inserted % 2 === 1 ? 'strategy' : 'opponent');
        else if (how === 'cover') page.endMinute();
        else { page.controller.heard('FORBIDDEN'); page.doc.defaultView.fire('pagehide', { persisted: true }); }
      }
      return own.apply(this, nodes);
    };
    page.controller.setView('opponent');
    await bounded(page.settled(), 'the queue is through');
    proto.append = own;
    delete tab.setAttribute;
    assert.equal(inserted, 4, `${how}: set off in the first insertion of the fourth paint`);
    assert.equal(lab.querySelectorAll('.lab-cell').length, 0, `${how}: no cell is left`);
  }
  // The page left, and a paint asked for from inside the leaving (as its status line is emptied): nothing is painted.
  const page = await open(t);
  await riverSpot(page);
  const status = page.$('lab-status');
  const lab = page.$('lab-view');
  let asked = false;
  const replace = status.replaceChildren;
  status.replaceChildren = function asking(...nodes) { if (!asked) { asked = true; page.controller.setView('opponent'); } return replace.apply(this, nodes); };
  page.doc.defaultView.fire('pagehide', { persisted: true });
  delete status.replaceChildren;
  assert.deepEqual([asked, lab.querySelectorAll('.lab-cell').length, page.text('solve-line'), page.$('spot-submit').disabled], [true, 0, '', true]);
});

test('#364 i10: a refusal or leaving the page sets the status line and turns the controls off even when writing them the usual way fails', async (t) => {
  for (const how of ['refusal', 'leave']) {
    const page = await open(t);
    await riverSpot(page);
    // A busy notice with its retry on screen.
    page.faults.push({ match: (p, init) => p === '/api/lab/spot' && init.method === 'POST', answer: { status: 409, body: { ok: false, code: 'LAB_BUSY' } } });
    page.$('spot-form').dispatch('submit');
    await until(() => page.shown('lab-retry-change'), `${how}: the retry on offer`);
    await bounded(page.settled(), 'the queue is through');
    const retry = page.$('lab-retry-change');
    assert.ok(page.text('lab-status').includes(labError('LAB_BUSY')), `${how}: a busy notice`);
    // From now on the status line's text, the retry's `hidden` and the submit button's `disabled` cannot be written.
    const restoreText = failText(page.$('lab-status'), Infinity);
    const submit = page.$('spot-submit');
    for (const [node, key] of [[retry, 'hidden'], [submit, 'disabled']]) {
      const value = node[key];
      Object.defineProperty(node, key, { configurable: true, get: () => value, set() { throw new Error('paint failed'); } });
    }
    if (how === 'refusal') page.controller.heard('FORBIDDEN');
    else page.doc.defaultView.fire('pagehide', { persisted: true });
    await bounded(page.settled(), 'the queue is through');
    await new Promise((resolve) => setTimeout(resolve, 10));
    // Only the failures this test makes: an unrelated one fails it.
    const failed = page.paintErrors.splice(0).map((error) => error.message);
    assert.ok(failed.every((message) => message === 'text failed' || message === 'paint failed'), `${how}: ${failed.join(' / ')}`);
    restoreText();
    assert.deepEqual([page.text('lab-status'), retry.getAttribute('hidden'), submit.getAttribute('disabled')],
      [how === 'refusal' ? labError('FORBIDDEN') : '', '', ''], how);
    delete retry.hidden;
    delete submit.disabled;
  }
});

test('#364 i10: every paint that fails is reported, whatever it threw', async (t) => {
  // Something that is not an error thrown by a paint.
  const page = await open(t);
  await riverSpot(page);
  const tab = page.$('tab-spot');
  tab.setAttribute = function failing() { delete tab.setAttribute; throw 0; };
  page.controller.setView('opponent');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual(page.paintErrors.splice(0), [0]);
  // Two paints that fail in a row, the second asked for from inside the first.
  const again = await open(t);
  await riverSpot(again);
  const tab2 = again.$('tab-spot');
  const set = tab2.setAttribute;
  let calls = 0;
  tab2.setAttribute = function failing(...args) {
    calls += 1;
    if (calls === 1) { again.controller.setView('strategy'); throw new Error('the first paint failed'); }
    if (calls === 2) { delete tab2.setAttribute; throw new Error('the second paint failed'); }
    return set.apply(this, args);
  };
  again.controller.setView('opponent');
  await bounded(again.settled(), 'the queue is through');
  assert.deepEqual(again.paintErrors.splice(0).map((error) => error.message).sort(), ['the first paint failed', 'the second paint failed']);
});

test('#364 i10: a cover from inside an update of the editor\'s card in place leaves no failure behind, and takes the weights off', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const box = page.$('range-editor');
  const lab = page.$('lab-view');
  [...lab.querySelectorAll('[data-lab-edit="toggle"]')][0].click();
  await until(() => box.querySelectorAll('.lab-cell').length === 169, 'the editor is open');
  await bounded(page.settled(), 'the queue is through');
  // The card's summary written in place, and a cover from inside that write.
  const summary = [...box.querySelectorAll('[data-lab-edit="summary"]')][0];
  let covered = false;
  let proto = Object.getPrototypeOf(summary);
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'textContent')) proto = Object.getPrototypeOf(proto);
  const own = Object.getOwnPropertyDescriptor(proto, 'textContent');
  Object.defineProperty(summary, 'textContent', { configurable: true, get() { return own.get.call(this); },
    set(value) { if (!covered) { covered = true; page.endMinute(); } own.set.call(this, value); } });
  const cell = [...box.querySelectorAll('.lab-cell')][0];
  cell.click();
  await bounded(page.settled(), 'the queue is through');
  delete summary.textContent;
  assert.deepEqual([covered, page.paintErrors.splice(0).map((error) => error.message), box.querySelectorAll('.lab-cell').length], [true, [], 0]);
});

// A property of a node whose writes fail the next `times` times (then are written as usual).
function failWrites(node, key, times) {
  let value = node[key];
  let left = times;
  Object.defineProperty(node, key, { configurable: true, get: () => value,
    set(next) { if (left > 0) { left -= 1; throw new Error('paint failed'); } value = next; } });
  return () => { delete node[key]; node[key] = value; };
}

test('#364 i11: leaving the page hides the solve\'s panel, and a refusal hides the read\'s retry, even when the usual write fails once', async (t) => {
  // The solve's panel (with its "solve more") on screen, the page left, the panel's `hidden` failing once.
  const page = await open(t);
  await riverSpot(page);
  assert.ok(page.shown('solve-panel'), 'the solve\'s panel is on screen');
  const panel = page.$('solve-panel');
  const restorePanel = failWrites(panel, 'hidden', 1);
  page.doc.defaultView.fire('pagehide', { persisted: true });
  assert.equal(panel.getAttribute('hidden'), '', 'the panel is hidden by its attribute');
  restorePanel();
  assert.deepEqual(page.paintErrors.splice(0), []);
  // The read's retry on screen, a refusal heard, the retry's `hidden` failing once.
  const again = await open(t);
  again.faults.push({ match: (p) => p === '/api/lab/node', answer: { status: 409, body: { ok: false, code: 'LAB_BUSY' } } });
  again.$('f-street').value = 'river';
  again.$('f-street').dispatch('change');
  again.$('spot-form').dispatch('submit');
  await until(() => again.shown('lab-retry'), 'the read can be tried again');
  await bounded(again.settled(), 'the queue is through');
  const retry = again.$('lab-retry');
  const restoreRetry = failWrites(retry, 'hidden', 1);
  again.controller.heard('FORBIDDEN');
  assert.equal(retry.getAttribute('hidden'), '', 'the retry is hidden by its attribute');
  await bounded(again.settled(), 'the queue is through');
  restoreRetry();
  const failed = again.paintErrors.splice(0).map((error) => error.message);
  assert.ok(failed.every((message) => message === 'paint failed'), failed.join(' / '));
});

test('#364 i11: a fill of the form that fails is reported and made again by the next paint, and the played hand of the link is read once', async (t) => {
  const storeDir = createOwnedTempDir('lab-page');
  const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
  const played = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
  const game = await playScriptedHands(storeDir, { hands: [played] });
  const presets = deferred();
  const page = await open(t, { storeDir, search: `?game=${game.gameId}&hand=1`, faults: [{ match: (p) => p.split('?')[0] === '/api/lab/presets', holdAnswer: presets.promise }], waitPresets: false });
  // The pot type's options cannot be put in the first time.
  const pot = page.$('f-pot');
  const own = pot.replaceChildren;
  let fails = 1;
  pot.replaceChildren = function failing(...nodes) { if (fails > 0) { fails -= 1; throw new Error('fill failed'); } return own.apply(this, nodes); };
  // The paint that opens the hand (before its read is sent) is the next one: the form is filled when the read goes out.
  const filledAtRead = [];
  page.faults.push({ match: (p) => { if (p.startsWith('/api/lab/hand?') && !/[&](street|ranges)=/.test(p)) filledAtRead.push(fails === 0 && pot.children.length > 0); return false; }, keep: true });
  presets.resolve();
  await until(() => page.listed(1), 'hand 1 is listed');
  assert.deepEqual(filledAtRead, [true], 'the form is filled by the paint after the one that failed');
  await bounded(page.settled(), 'the queue is through');
  delete pot.replaceChildren;
  assert.deepEqual(page.paintErrors.splice(0).map((error) => error.message), ['fill failed']);
  assert.ok(pot.children.length > 0 && page.$('f-seated').children.length > 0 && page.$('f-tree').children.length > 0, 'the form is filled');
  // (Its decisions once; and, each a list of its own: from a service with the lab's views its flop decisions once (#445 PR-D), from one that has a
  // preflop solve's ranges the decisions they may be asked for once (#498 PR-C3).)
  assert.deepEqual(page.sent.filter((line) => line.startsWith('GET /api/lab/hand?')).map((line) => line.split('&hand=1')[1]).sort(), ['&ante=1', '&ranges=preflop', '&street=flop&ante=1'], 'the hand is read once');
});

test('#364 i12: a link to the play record that cannot be put up the first time is put up by the next paint, and the played hand of the link is read once', async (t) => {
  const storeDir = createOwnedTempDir('lab-page');
  const BOARD = ['Ks', '9d', '4c', '7h', '2s'];
  const played = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: BOARD,
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
  const game = await playScriptedHands(storeDir, { hands: [played] });
  const presets = deferred();
  const page = await open(t, { storeDir, search: `?game=${game.gameId}&hand=1`, faults: [{ match: (p) => p.split('?')[0] === '/api/lab/presets', holdAnswer: presets.promise }], waitPresets: false });
  const link = page.$('to-replay');
  const restore = failWrites(link, 'hidden', 1);
  const shownAtRead = [];
  page.faults.push({ match: (p) => { if (p.startsWith('/api/lab/hand?') && !/[&](street|ranges)=/.test(p)) shownAtRead.push(link.hidden === false); return false; }, keep: true });
  presets.resolve();
  await until(() => page.listed(1), 'hand 1 is listed');
  await bounded(page.settled(), 'the queue is through');
  restore();
  assert.deepEqual(page.paintErrors.splice(0).map((error) => error.message), ['paint failed']);
  assert.deepEqual(shownAtRead, [true], 'the link is up by the paint after the one that failed');
  assert.equal(link.hidden, false);
  assert.equal(link.href, `/replay.html#${new URLSearchParams({ token: TOKEN })}`);
  assert.equal(page.shown('tab-mine'), true);
  // (Its decisions once; and, each a list of its own: from a service with the lab's views its flop decisions once (#445 PR-D), from one that has a
  // preflop solve's ranges the decisions they may be asked for once (#498 PR-C3).)
  assert.deepEqual(page.sent.filter((line) => line.startsWith('GET /api/lab/hand?')).map((line) => line.split('&hand=1')[1]).sort(), ['&ante=1', '&ranges=preflop', '&street=flop&ante=1'], 'the hand is read once');
});

test('#364 i11: after a refused authorization the status line keeps saying so, whatever tab is picked, and nothing is asked for', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  page.faults.push({ match: (p) => p === '/api/lab/gate', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
  page.repeatGate();
  await until(() => page.controller.authLost(), 'the refusal is heard');
  await bounded(page.settled(), 'the queue is through');
  assert.equal(page.text('lab-status'), labError('FORBIDDEN'));
  const sent = page.sent.length;
  for (const tab of ['tab-trainer', 'tab-spot']) {
    page.click(tab);
    await bounded(page.settled(), 'the queue is through');
    assert.equal(page.text('lab-status'), labError('FORBIDDEN'), tab);
  }
  assert.deepEqual(page.sent.slice(sent).filter((line) => !line.endsWith(' /api/heartbeat')), []);
});

// The element's text, failing to be written the next `times` times (then written as usual).
function failText(node, times) {
  let proto = Object.getPrototypeOf(node);
  while (proto && !Object.getOwnPropertyDescriptor(proto, 'textContent')) proto = Object.getPrototypeOf(proto);
  const own = Object.getOwnPropertyDescriptor(proto, 'textContent');
  let left = times;
  Object.defineProperty(node, 'textContent', { configurable: true, get() { return own.get.call(this); },
    set(value) { if (left > 0) { left -= 1; throw new Error('text failed'); } own.set.call(this, value); } });
  return () => { delete node.textContent; };
}

test('#364 i9: the solve\'s progress comes off on a refusal and when the page is left even when its text cannot be written; after a refusal the busy notice, its retry and the submit button go too', async (t) => {
  for (const how of ['refusal', 'leave']) {
    const page = await open(t);
    await riverSpot(page);
    assert.ok(page.text('solve-line') !== '' && page.text('solve-note') !== '', how);
    // (Writing the text fails every time: what takes it off has to empty the element another way.)
    const undo = [failText(page.$('solve-line'), Infinity), failText(page.$('solve-note'), Infinity)];
    if (how === 'refusal') {
      // (Every paint after the refusal fails: what is on screen is what the refusal's own step left.)
      failPaints(page, 50);
      page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
      await bounded(page.beat(), 'the keepalive beat');
      await bounded(page.settled(), 'the queue is through');
      const failed = page.paintErrors.splice(0).map((error) => error.message);
      assert.ok(failed.length >= 1 && failed.every((message) => message === 'paint failed'), String(failed));
    } else page.doc.defaultView.fire('pagehide', { persisted: true });
    assert.deepEqual([page.text('solve-line'), page.text('solve-note'), page.shown('solve-panel')], ['', '', false], how);
    for (const each of undo) each();
  }
  // A change refused as busy, with its retry on offer; then the keepalive is refused and the paint after it fails.
  const page = await open(t);
  page.faults.push({ match: (p, init) => p === '/api/lab/spot' && init.method === 'POST', answer: { status: 409, body: { ok: false, code: 'LAB_BUSY' } } });
  page.$('spot-form').dispatch('submit');
  await until(() => page.shown('lab-retry-change'), 'the retry on offer');
  assert.ok(page.text('lab-status').includes(labError('LAB_BUSY')));
  failPaints(page, 50);
  page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
  await bounded(page.beat(), 'the keepalive beat');
  await bounded(page.settled(), 'the queue is through');
  const failed = page.paintErrors.splice(0).map((error) => error.message);
  assert.ok(failed.length >= 1 && failed.every((message) => message === 'paint failed'), String(failed));
  assert.deepEqual([page.shown('lab-retry-change'), page.shown('lab-retry'), page.$('spot-submit').disabled, page.text('lab-status')], [false, false, true, labError('FORBIDDEN')]);
});

test('#364 i9: a refusal, a lock or a cover on an idle page takes off what it takes in its own step, whether the paint after it fails or not; a cover lifted by the gate puts the content back', async (t) => {
  // A refusal and a lock take the solve's progress with the content; a cover takes the content alone (the progress is
  // not content the gate lets through, and stays under the cover as it always did).
  for (const how of ['refusal', 'lock', 'cover']) {
    for (const fails of [true, false]) {
      const label = `${how}, the paint after it ${fails ? 'fails' : 'is made'}`;
      const page = await open(t);
      await riverSpot(page);
      const cells = () => page.$('lab-view').querySelectorAll('.lab-cell').length;
      assert.ok(cells() === 169 && page.shown('solve-panel') && page.text('solve-line') !== '' && page.text('solve-note') !== '', label);
      if (fails) failPaints(page, 1);
      if (how === 'refusal') {
        page.faults.push({ match: (p) => p === '/api/heartbeat', answer: { status: 403, body: { ok: false, code: 'FORBIDDEN' } } });
        await bounded(page.beat(), 'the keepalive beat');
      } else if (how === 'lock') {
        page.faults.push({ match: (p) => p === '/api/lab/gate', answer: { status: 200, body: { ok: true, locked: true } } });
        page.repeatGate();
        await until(() => page.controller.state.locked, 'the page is locked');
      } else page.endMinute();
      assert.deepEqual(page.paintErrors.splice(0).map((error) => error.message), fails ? ['paint failed'] : [], label);
      const keeps = how === 'cover';
      assert.deepEqual([cells(), page.shown('range-editor'), page.shown('solve-panel'), page.text('solve-line') !== '', page.text('solve-note') !== ''],
        [0, false, keeps, keeps, keeps], label);
      if (fails) assert.equal(page.$('lab-view').children.length, 0, `${label}: the view is empty`);
      if (how === 'cover' && !fails) {
        await bounded(page.settled(), 'the queue is through');
        assert.equal(cells(), 0, `${label}: still covered once the queue is through`);
        page.repeatGate();
        await until(() => cells() === 169, 'the gate says open: the content is back');
      }
    }
  }
});

test('#364 i8: leaving the page empties the view and a played hand\'s decisions even when looking them up fails then', async (t) => {
  // The view, with the solution on it.
  const page = await open(t);
  await riverSpot(page);
  const lab = page.$('lab-view');
  assert.ok(inside(page, '.lab-matrix', '.lab-cell').length === 169);
  const find = page.doc.getElementById;
  page.doc.getElementById = (id) => { if (id === 'lab-view' || id === 'hand-panel') throw new Error('lookup failed'); return find.call(page.doc, id); };
  page.doc.defaultView.fire('pagehide', { persisted: true });
  page.doc.getElementById = find;
  assert.deepEqual([lab.children.length, lab.querySelectorAll('.lab-cell').length], [0, 0]);
  // A played hand's decisions.
  const storeDir = createOwnedTempDir('lab-page');
  const played = { hero: 'BTN', holes: { user: ['As', 'Kd'] }, board: ['Ks', '9d', '4c', '7h', '2s'],
    script: { preflop: { BTN: [['raise', 125]], BB: [['call']] }, flop: { BB: [['check'], ['call']], BTN: [['raise', 90]] },
      turn: { BB: [['check'], ['call']], BTN: [['raise', 333]] }, river: { BB: [['check']], BTN: [['check']] } } };
  const game = await playScriptedHands(storeDir, { hands: [played] });
  const mine = await open(t, { storeDir, search: `?game=${game.gameId}&hand=1` });
  await until(() => mine.listed(1), 'hand 1 is listed');
  const handBox = mine.$('hand-panel');
  const listed = mine.doc.getElementById;
  mine.doc.getElementById = (id) => { if (id === 'lab-view' || id === 'hand-panel') throw new Error('lookup failed'); return listed.call(mine.doc, id); };
  mine.doc.defaultView.fire('pagehide', { persisted: true });
  mine.doc.getElementById = listed;
  assert.deepEqual([handBox.children.length, handBox.querySelectorAll('button').length], [0, 0]);
});

test('#364 i7: the refusal takes the weights and the solution off even when a lookup, the hiding or the first way of emptying fails', async (t) => {
  for (const fault of ['lookup', 'hidden', 'empty']) {
    const page = await open(t);
    await riverSpot(page);
    const inView = (key) => [...page.$('lab-view').querySelectorAll(`[data-lab-edit="${key}"]`)][0] ?? null;
    const box = page.$('range-editor');
    const lab = page.$('lab-view');
    const cells = () => box.querySelectorAll('.lab-cell').length;
    inView('toggle').click();
    await until(() => !box.hidden, 'the editor is open');
    assert.equal(cells(), 169);
    const find = page.doc.getElementById;
    let looked = 0;
    if (fault === 'lookup') {
      // Every lookup of the editor's card fails (the page has it from the start, and looks for it no more).
      page.doc.getElementById = (id) => { if (id === 'range-editor') { looked += 1; throw new Error('lookup failed'); } return find(id); };
    } else if (fault === 'hidden') {
      Object.defineProperty(box, 'hidden', { configurable: true, get: () => false, set: () => { throw new Error('hiding failed'); } });
    } else {
      lab.replaceChildren = function fail() { delete lab.replaceChildren; throw new Error('emptying failed'); };
    }
    await refuse(page);
    page.doc.getElementById = find;
    if (fault === 'hidden') Object.defineProperty(box, 'hidden', { configurable: true, writable: true, value: true });
    assert.deepEqual([cells(), box.children.length, page.has('.lab-matrix'), page.text('lab-status'), looked], [0, 0, false, labError('FORBIDDEN'), 0], fault);
  }
});

test('#363 t3: a choice a failed redraw left on the page answers nothing once another question took its place', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  page.click('tab-trainer');
  const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  await until(() => choices().length > 1 && !choices()[0].disabled, 'a question');
  const first = page.controller.state.question;
  assert.equal(typeof first.questionId, 'string');
  const stale = choices()[0];
  // Every redraw fails while the question on screen is not the first one: its choices stay on the page.
  const lab = page.$('lab-view');
  const own = Object.getPrototypeOf(lab).replaceChildren;
  lab.replaceChildren = function maybeFail(...nodes) {
    if (page.controller.state.question !== first) throw new Error('paint failed');
    return own.apply(this, nodes);
  };
  page.controller.deal();
  await until(() => page.controller.state.question && page.controller.state.question !== first, 'another question');
  await bounded(page.settled(), 'the queue is through');
  assert.ok(lab.contains(stale), 'the first question\'s choice is still on the page');
  // Both ways of answering (by id, and the older grade route) are counted.
  const answers = () => page.sent.filter((line) => line.endsWith(' /api/lab/answer') || line.endsWith(' /api/lab/grade')).length;
  const before = answers();
  stale.click();
  await bounded(page.settled(), 'the queue is through');
  await sleep(20);
  assert.deepEqual([answers(), page.controller.state.feedback, page.controller.state.grading], [before, null, false]);
  delete lab.replaceChildren;
  // The question that took its place, once painted, is answered: one request, and its grade.
  page.click('tab-spot');
  page.click('tab-trainer');
  await until(() => choices().length > 1 && !choices()[0].disabled && !lab.contains(stale), 'the question on screen');
  choices()[0].click();
  await until(() => page.controller.state.feedback !== null, 'its grade');
  assert.equal(answers(), before + 1);
  // (Every way of emptying the view goes through the failing call: the redraw is refused rather than drawn over it.)
  const errors = page.paintErrors.splice(0).map((error) => error.message);
  assert.ok(errors.length > 0 && errors.every((message) => message === 'paint failed' || message === 'the box could not be emptied'), errors.join());
});

test('#363 t3: what the page says of an answer\'s row is what the service said: saved, not saved, or (anything else) not known', async (t) => {
  for (const [said, expected] of [[true, 'saved'], [false, 'not saved'], [null, 'not known'], ['yes', 'not known'], ['absent', 'not known']]) {
    const page = await open(t);
    await riverSpot(page);
    page.click('tab-trainer');
    const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
    await until(() => choices().length > 1 && !choices()[0].disabled, 'a question');
    page.faults.push({ match: (p) => p === '/api/lab/answer', answer: (body) => {
      const { recorded: _recorded, ...rest } = body;
      return said === 'absent' ? rest : { ...rest, recorded: said };
    } });
    choices()[0].click();
    await until(() => page.controller.state.feedback !== null, 'the grade');
    await bounded(page.settled(), 'the queue is through');
    // The caption itself, whole (the three captions begin alike), and the banner on its own.
    const captions = [...page.$('lab-view').querySelectorAll('.ui-caption')].map((node) => node.textContent).filter((line) => line.startsWith(LAB_SAMPLING_KO));
    const banners = [...page.$('lab-view').querySelectorAll('.lab-unrecorded')].map((node) => node.textContent);
    const caption = { saved: LAB_TRAINER_SAVED_KO, 'not saved': LAB_WINDOW_ONLY_KO, 'not known': LAB_RECORD_UNCONFIRMED_KO }[expected];
    assert.deepEqual([captions, banners], [[`${LAB_SAMPLING_KO} ${caption}`], expected === 'not saved' ? [LAB_NOT_RECORDED_KO] : []], String(said));
  }
});

// ---- #371: what a read brings is shown only if no cover came while it was on its way --------------------------------
// The page goes out of view, or comes back into it, the way a browser tells it.
const goAway = (page) => { page.doc.visibilityState = 'hidden'; page.doc.fire('visibilitychange'); };
const comeBack = (page) => { page.doc.visibilityState = 'visible'; page.doc.fire('visibilitychange'); };
// Practice moves on to another run (a free run starts): the gate's session changes.
const nextRun = (page, id) => {
  fs.mkdirSync(path.join(page.storeDir, '.training'), { recursive: true });
  fs.writeFileSync(path.join(page.storeDir, '.training', 'drill-session.json'), JSON.stringify({ sessionId: id, mode: 'free', queue: [{}, {}], index: 0, answers: [], pending: null }));
};
const ledgerOf = (page) => {
  const file = path.join(page.storeDir, '.training', 'grid-exposure-log.json');
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).rows : [];
};

test('#371 a step down answered while the page is out of view, practice moving on meanwhile: it is drawn only by a read made once the page is back, and that read is on record under the new run', async (t) => {
  const page = await open(t);
  await riverSpot(page);
  const steps = () => inside(page, '.lab-crumbs', 'button').length;
  const nodeReads = () => page.sent.filter((line) => line === 'POST /api/lab/node').length;
  const root = steps();
  const reads = nodeReads();
  // The spot's chart views, as the root's read put them on record.
  const keys = new Set(ledgerOf(page).map((row) => row.spotKey));
  assert.ok(keys.size > 0, 'the root\'s read is on record');
  // The service answers the step down; the page gets the answer only when the test lets it.
  const served = deferred();
  const held = deferred();
  page.faults.push({ match: (p) => p === '/api/lab/node', answered: () => served.resolve(), holdAnswer: held.promise });
  const going = page.controller.descend(0);
  await bounded(served.promise, 'the service answered');
  goAway(page);
  nextRun(page, '33333333-3333-4333-8333-333333333333');
  const before = ledgerOf(page).length;
  held.resolve();
  await bounded(going, 'the answer reached the page');
  await bounded(page.settled(), 'the queue is through');
  assert.notEqual(steps(), root + 1, 'the step down is not drawn out of view');
  assert.equal(nodeReads(), reads + 1, 'nothing more is read out of view');
  // Back in view: the step down is read again, and on record under the new run by the time the service answers.
  let atAnswer = null;
  page.faults.push({ match: (p) => p === '/api/lab/node', answered: () => { atAnswer = { rows: ledgerOf(page).slice(before), steps: steps() }; } });
  comeBack(page);
  await until(() => steps() === root + 1, 'the step down is on screen');
  await bounded(page.settled(), 'the queue is through');
  assert.equal(nodeReads(), reads + 2, 'read once more');
  assert.ok(atAnswer, 'the read made on return was answered');
  assert.deepEqual(new Set(atAnswer.rows.map((row) => row.spotKey)), keys, 'the read made on return is on record, for the spot\'s charts, under the new run');
  assert.notEqual(atAnswer.steps, root + 1, 'and nothing of the step was drawn before it');
});

test('#371 a trainer answer whose reply reaches the page while it is out of view: sent again once it is back, the first reply comes back, and the record keeps one row', async (t) => {
  const page = await open(t);
  const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  const file = path.join(page.storeDir, '.training', 'lab-trainer.json');
  const rows = () => (fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).rows.length : 0);
  const answers = () => page.sent.filter((line) => line === 'POST /api/lab/answer');
  await riverSpot(page);
  page.click('tab-trainer');
  await until(() => choices().length > 1, 'a question');
  const served = deferred();
  const held = deferred();
  const bodies = [];
  const replies = [];
  page.faults.push({ match: (p, init) => { if (p === '/api/lab/answer') bodies.push(init.body); return p === '/api/lab/answer'; }, keep: true,
    answered: ({ body }) => { replies.push(body); served.resolve(); }, holdAnswer: held.promise });
  choices()[0].click();
  await bounded(served.promise, 'the service answered');
  assert.equal(rows(), 1, 'the row is written as the reply leaves');
  goAway(page);
  held.resolve();
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([page.view().includes('고른 행동'), answers().length], [false, 1], 'no feedback drawn, nothing sent, out of view');
  comeBack(page);
  await until(() => page.view().includes('고른 행동'), 'its feedback');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([answers().length, rows(), bodies.length, bodies[1]], [2, 1, 2, bodies[0]], 'the same answer sent again, no second row');
  assert.equal(replies[0].recorded, true, 'the first reply says the answer was kept');
  assert.deepEqual([replies[1].grade, replies[1].recorded], [replies[0].grade, replies[0].recorded], 'the reply to the answer sent again is the first one');
  assert.ok(page.view().includes('별개의 집계'), 'kept, as the first reply said');
  assert.equal(page.controller.state.results.length, 1, 'counted once in this window\'s practice');
});

test('#371 a page opened out of view starts covered, and reads nothing for the screen until it is in view: then the gate is asked and the cover lifted', async (t) => {
  const page = await open(t, { hidden: true });
  assert.equal(page.controller.state.veiled, true, 'covered from the start');
  // A spot made out of view is solved, but nothing of its solution is read meanwhile.
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  page.$('spot-form').dispatch('submit');
  await until(() => page.controller.state.solve?.state === 'done', 'the solve is done');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual([page.sent.filter((line) => line === 'POST /api/lab/node').length, page.has('.lab-matrix')], [0, false], 'nothing read out of view');
  // What happens once it is in view, in order: a gate answer, then the root's read.
  const order = [];
  page.faults.push({ match: (p) => p === '/api/lab/gate', keep: true, answered: () => order.push('gate answered') },
    { match: (p) => { if (p === '/api/lab/node') order.push('node sent'); return false; } });
  comeBack(page);
  await until(() => page.has('.lab-matrix'), 'the solution is on screen');
  assert.equal(page.controller.state.veiled, false);
  assert.ok(page.sent.includes('GET /api/lab/gate'), 'by the gate');
  assert.equal(page.sent.filter((line) => line === 'POST /api/lab/node').length, 1, 'its root read once');
  assert.equal(order.find((event) => event === 'gate answered' || event === 'node sent'), 'gate answered', 'the gate answered before the root was read');
});

// What a solve against a bot costs is the policy calls of its conversion (the bot's decisions x its hands x 32 seeds), so
// the three tests that run one to its end ask for the pair whose ranges are the narrowest of the form's: UTG opens, SB calls
// (the bot's side holds 97 hands, not the ~600 of the form's BTN against BB), about a third of the work and the same
// solve (#565: on a slow runner the default pair took 50 to 120 s, a wait of 120 s does not hold for it).
const NARROW_PAIR = 'UTG:SB';
const NARROW_SEAT = 'SB';
function narrowPair(page) {
  page.$('f-pair').value = NARROW_PAIR;
  page.$('f-pair').dispatch('change');
}

test('#487 a solve against a bot: picked on the form, named by every request to solve, said by phase, its findings shown once it has ended', async (t) => {
  const page = await open(t);
  // The bot is offered on the turn and the river (not the flop), its seat once one is picked.
  assert.ok(page.$('f-bot-field'), 'the form has a field for the bot');
  assert.ok(page.shown('f-bot-field'));
  assert.equal(page.shown('f-bot-side-wrap'), false);
  // The bots offered are the service's, each by its catalog name, after the choice of none (the small DOM's select takes
  // any value, so the options are read here).
  const policies = page.controller.state.presets.exploit.policies;
  assert.ok(policies.includes('calling-station-v3') && policies.length > 1);
  assert.deepEqual(page.$('f-bot').children.map((one) => [one.value, one.textContent]),
    [['', '없음(균형 풀이)'], ...policies.map((id) => [id, botLabel(id)])]);
  page.$('f-street').value = 'flop';
  page.$('f-street').dispatch('change');
  assert.equal(page.shown('f-bot-field'), false);
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  assert.ok(page.shown('f-bot-field'));
  page.$('f-bot').value = 'calling-station-v3';
  page.$('f-bot').dispatch('change');
  assert.ok(page.shown('f-bot-side-wrap'));
  // The bot acts first: the root is its decision.
  page.$('f-bot-side').value = '0';
  narrowPair(page);
  // What is asked: the spot without the bot, every solve with it. The first answer is made one of a solve that stood still
  // at its deadline in its equilibrium phase (the page cannot tell), so that "more" is asked for.
  const bodies = [];
  const answers = [];
  page.faults.push({ keep: true, match: (pathname, init) => { if (pathname === '/api/lab/spot') bodies.push(['spot', JSON.parse(init.body)]); return false; } });
  page.faults.push({ keep: true, match: (pathname, init) => { if (pathname !== '/api/lab/solve' || init.method !== 'POST') return false; bodies.push(['solve', JSON.parse(init.body)]); return true; },
    answer: (body) => {
      answers.push(body);
      if (answers.length > 1) return body;
      return { ...body, solve: { ...body.solve, state: 'done', running: false, stopped: 'deadline', iteration: 5, revision: 5, exploit: { ...body.solve.exploit, phase: 'solve' } } };
    } });
  page.$('spot-form').dispatch('submit');
  await until(() => page.shown('solve-more'), 'a solve that stood still offers more');
  assert.match(page.text('solve-line'), /콜을 많이 하는 유형\(콜링 스테이션\) 상대 · 균형 풀이 중/);
  assert.match(page.view(), /최적 대응까지 끝나야 내용을 보입니다/);
  assert.equal(page.sent.some((line) => line.startsWith('POST /api/lab/node')), false, 'nothing is read before it has ended');
  page.click('solve-more');
  await until(() => page.has('.lab-matrix'), 'the solution is on screen', 120_000);
  const spots = bodies.filter(([kind]) => kind === 'spot').map(([, body]) => body);
  const solves = bodies.filter(([kind]) => kind === 'solve').map(([, body]) => body);
  assert.equal(spots.length, 1);
  assert.equal(Object.hasOwn(spots[0], 'exploit'), false, 'the spot is made without the bot');
  assert.equal(solves.length, 2);
  for (const body of solves) assert.deepEqual(body.exploit, { policyId: 'calling-station-v3', side: 0 });
  assert.equal(answers[1].solve.solveId, answers[0].solve.solveId, 'the same solve went on');
  assert.match(page.text('solve-line'), /최적 대응까지 끝/);
  assert.match(page.view(), new RegExp(`상대 봇: 콜을 많이 하는 유형\\(콜링 스테이션\\) · 봇 자리: ${NARROW_SEAT}`));
  assert.match(page.view(), /봇의 결정입니다: 봇 정책을 이 트리로 옮긴 고정 전략입니다\./);
  assert.match(page.view(), /봇 공략 결과/);
  assert.match(page.view(), /최적 대응 값: 쌍당 -?[0-9.]+BB ± /);
  assert.match(page.view(), /공략 이득: /);
  assert.match(page.text('lab-honesty'), /봇 공략 값은/);
  assert.equal(page.shown('solve-more'), false, 'a solve against a bot that has ended has nothing to go on with');
  // The trainer: questions of the hero's side (the bot sits on side 0), graded by the old route, the answer said apart from
  // the practice mean.
  const deals = [];
  page.faults.push({ keep: true, match: (pathname, init) => { if (pathname === '/api/lab/deal') deals.push(JSON.parse(init.body)); return false; } });
  const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  page.click('tab-trainer');
  await until(() => choices().length > 1, 'a question');
  assert.equal(deals.at(-1).side, 1);
  choices()[0].click();
  await until(() => page.view().includes('고른 행동'), 'its feedback');
  assert.deepEqual([page.sent.includes('POST /api/lab/answer'), page.sent.includes('POST /api/lab/grade')], [false, true]);
  assert.match(page.view(), /이 창의 연습: 문제 0개 · 견줄 수 있었던 답 0개 · 고정한 상대로 답한 1개는 이 평균과 따로입니다/);
});

// The river form against the calling station, sitting first (side 0).
function pickBot(page, side = '0') {
  page.$('f-street').value = 'river';
  page.$('f-street').dispatch('change');
  page.$('f-bot').value = 'calling-station-v3';
  page.$('f-bot').dispatch('change');
  page.$('f-bot-side').value = side;
  narrowPair(page);
}

test('#487 a solve against a bot opened in the trainer: what it found comes with its first question, before any node is read', async (t) => {
  const page = await open(t);
  const choices = () => [...(page.$('lab-view').querySelectorAll('.lab-choices')[0]?.querySelectorAll('button') ?? [])];
  // The deal's summary with values that each read differently (as the service's do), kept as the page is told them (a copy:
  // what the page does with its own is not what it was told).
  const dealt = [];
  page.faults.push({ keep: true, match: (p) => p === '/api/lab/deal', answer: (body) => {
    const told = body.ok && body.exploit ? { ...body, exploit: { ...body.exploit, value: 1.234, valueSe: 0.056, gain: 0.432, gainSe: 0.012 } } : body;
    dealt.push(structuredClone(told));
    return told;
  } });
  page.click('tab-trainer');
  await until(() => page.$('tab-trainer').getAttribute('aria-pressed') === 'true', 'the trainer tab is open');
  pickBot(page);
  page.$('spot-form').dispatch('submit');
  await until(() => choices().length > 1, 'a question', 120_000);
  assert.equal(page.sent.includes('POST /api/lab/node'), false, 'no node was read');
  assert.ok(page.sent.includes('POST /api/lab/deal'));
  assert.match(page.view(), /봇 공략 결과/);
  assert.match(page.view(), /최적 대응 값: 쌍당 -?[0-9.]+BB ± /);
  assert.match(page.view(), /봇의 레이즈를 트리 크기로 옮긴 것: [0-9,]+건/);
  // What is shown is what the deal answered, each line of it.
  const summary = dealt.findLast((body) => body.ok && body.exploit)?.exploit;
  assert.ok(summary, 'the deal answered what the solve found');
  assert.match(page.view(), /최적 대응 값: 쌍당 1\.23BB ± 0\.06/);
  assert.match(page.view(), /공략 이득: 0\.43BB ± 0\.01/);
  for (const line of botSummaryLines(summary)) assert.ok(page.view().includes(line), line);
});

test('#487 a bot\'s decision says how its raises were moved; a second spot against a bot shows nothing of what the first one found', async (t) => {
  const page = await open(t);
  const SIZES = { mapped: 2, unmapped: 1, p50: 0.05, p90: 0.1, max: 0.125 };
  // The node as the service answers it, with the moving of its raises said (as a bot's decision with moved raises is).
  page.faults.push({ keep: true, match: (p) => p === '/api/lab/node', answer: (body) => (body.node?.locked ? { ...body, node: { ...body.node, sizes: SIZES } } : body) });
  pickBot(page);
  page.$('spot-form').dispatch('submit');
  await until(() => page.has('.lab-matrix'), 'the solution is on screen', 120_000);
  const caption = '봇의 결정입니다: 봇 정책을 이 트리로 옮긴 고정 전략입니다. 이 결정에서 옮긴 레이즈: 2건, 옮기지 못한 것 1건 · 오차(팟 대비) 중앙 5.0% · 90% 10.0% · 최대 12.5%';
  assert.equal(botNodeLine({ locked: true, sizes: SIZES }), caption);
  assert.ok(page.view().includes(caption), 'the root, the bot\'s decision, says how its raises were moved');
  assert.match(page.view(), /봇 공략 결과/);
  // Another spot against another bot on the other seat, whose solve stands still in its conversion: nothing the first one
  // found is on the screen. It is asked against that bot on that seat, and the service solves it so.
  const posted = [];
  const answered = [];
  page.faults.push({ keep: true, match: (p, init) => { if (p !== '/api/lab/solve' || init.method !== 'POST') return false; posted.push(JSON.parse(init.body)); return true; },
    answer: (body) => { answered.push(body); return body.ok ? { ...body, solve: { ...body.solve, state: 'done', running: false, stopped: 'deadline', exploit: { ...body.solve.exploit, phase: 'convert' } } } : body; } });
  page.$('f-bot').value = 'tag-v3';
  page.$('f-bot').dispatch('change');
  page.$('f-bot-side').value = '1';
  page.$('spot-form').dispatch('submit');
  await until(() => page.shown('solve-more') && page.controller.state.spot?.exploit?.side === 1, 'the second solve stands still');
  await bounded(page.settled(), 'the queue is through');
  assert.deepEqual(posted.map((body) => body.exploit), [{ policyId: 'tag-v3', side: 1 }]);
  assert.deepEqual(answered.map((body) => [body.ok, body.solve?.exploit?.policyId, body.solve?.exploit?.side]), [[true, 'tag-v3', 1]]);
  assert.match(page.view(), /최적 대응까지 끝나야 내용을 보입니다/);
  assert.equal(page.view().includes('봇 공략 결과'), false, 'what the first solve found is gone');
  assert.equal(page.view().includes('최적 대응 값'), false);
});

test('#487 a service that offers no bots: the field for one is not on the form on any street, and a solve names none', async (t) => {
  const page = await open(t, { faults: [{ match: (p) => p.split('?')[0] === '/api/lab/presets', answer: (body) => { const { exploit: _none, ...older } = body; return older; } }] });
  assert.equal(Object.hasOwn(page.controller.state.presets, 'exploit'), false);
  for (const street of ['turn', 'river']) {
    page.$('f-street').value = street;
    page.$('f-street').dispatch('change');
    assert.equal(page.shown('f-bot-field'), false, street);
  }
  assert.deepEqual(page.$('f-bot').children.map((one) => one.value), ['']);
  const solves = [];
  page.faults.push({ keep: true, match: (pathname, init) => { if (pathname === '/api/lab/solve' && init.method === 'POST') solves.push(JSON.parse(init.body)); return false; } });
  page.$('spot-form').dispatch('submit');
  await until(() => page.controller.state.solve?.state === 'done', 'the solve is done');
  await bounded(page.settled(), 'the queue is through');
  assert.ok(solves.length > 0);
  for (const body of solves) assert.equal(Object.hasOwn(body, 'exploit'), false);
});
