// The lab page on a small DOM against a scripted study service: a copy of test/lab-flop-page.test.js's harness (that file
// keeps its own), for the tests of the lab's views (#445 PR-D). `service({ presets, answers })` takes answers of its own on
// top of the scripted ones: a function of (body, query, svc, base) for a route, `base` the scripted answer of that route.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { presetOptions, treePreset } from '../../training/solver/presets.js';
import { mountLab } from '../../server/drill-public/lab.js';
import { startReplayHeartbeat } from '../../server/drill-public/replay-library-state.js';
import { createMiniDocument } from './mini-dom.js';
export const TOKEN = 'flop-page-token';
export const HTML = fs.readFileSync(new URL('../../server/drill-public/lab.html', import.meta.url), 'utf8');
export const GIB = 1024 ** 3;
export const GAME = '0a1b2c3d-1111-4222-8333-444455556666';
export const REPLY_MS = 600_000;
export const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
export const turnOver = () => new Promise((resolve) => { setImmediate(resolve); });
export async function until(predicate, what) {
  for (let round = 0; round < 500; round += 1) { if (predicate()) return; await turnOver(); }
  // (What answers from another process or over a socket takes longer than turns of this loop.)
  for (let round = 0; round < 1000; round += 1) { if (predicate()) return; await new Promise((resolve) => { setTimeout(resolve, 5); }); }
  assert.fail(`never: ${what}`);
}

export const PRESETS = { ok: true, ...presetOptions(), boardCards: { flop: 3, turn: 4, river: 5 }, edit: true, trainerLog: true, replay: true, limitsVersion: 2,
  limits: { maxIterations: 1000, defaultIterations: { turn: 200, river: 400 }, deadlineMs: 120_000, queueMs: REPLY_MS,
    streets: { flop: { deadlineMs: 1_800_000, defaultIterations: 300, maxIterations: 800, replyMs: REPLY_MS },
      turn: { deadlineMs: 120_000, defaultIterations: 200, maxIterations: 1000, replyMs: 30_000 }, river: { deadlineMs: 120_000, defaultIterations: 400, maxIterations: 1000, replyMs: 30_000 } },
    memory: { bytes: 16 * GIB, total: 64 * GIB, defaultShare: 0.4, maxShare: 0.6 }, threads: { default: 8, max: 12 }, flopShape: { maxActions: 3_583_512, deepFrom: 60 } },
  pushFold: { tables: { pair: 'present', triple: 'missing', tripleFile: 'allin3-v1.bin', build: ['node a', 'node b'] } } };
// The same service of before the flop: no streets of its own, no trees by street.
export const OLD_PRESETS = (() => {
  const { streetTrees: _a, flopTrees: _b, flopDepths: _c, custom: _d, limitsVersion: _e, limits, ...rest } = PRESETS;
  return { ...rest, streets: ['turn', 'river'], limits: { maxIterations: 1000, defaultIterations: limits.defaultIterations, deadlineMs: 120_000 } };
})();
export const ESTIMATE = { street: 'flop', actions: 1_234_567, maxActions: 3_583_512, cells: 1, bytes: 5.25 * GIB, limit: 16 * GIB, threads: 8, fits: true, perIterationMs: 420 };

/** A scripted service. `flop` is its flop solve's state; `locked` a measurement run (or the code of another refusal). */
export function service({ presets = PRESETS, answers: own = {} } = {}) {
  let made = 0;
  let solves = 0;
  const svc = { requests: [], locked: null, failed: false, solve: null, spot: null, streets: {}, nodes: 0, estimate: ESTIMATE, refusals: {}, holds: [] };
  const no = (code, extra = {}) => ({ ok: false, code, ...extra });
  const known = () => (svc.failed ? { solveId: svc.solve.solveId, spotId: svc.solve.spotId, state: 'failed' } : svc.solve);
  // What a flop solve of `iteration` iterations says; the numbers name the iteration they were measured at.
  svc.at = (iteration, state, extra = {}) => { svc.solve = { solveId: svc.solve.solveId, spotId: svc.solve.spotId, state, iteration, revision: iteration, target: 300, running: state === 'running', stopped: state === 'done' ? 'stopped' : null,
    exploitabilityBb: 0.1, exploitabilityShare: iteration / 10_000, measuredAt: iteration, converged: false, elapsedMs: iteration * 1000, decisions: 9, hands: [100, 100],
    ...(state === 'running' && svc.spot?.street === 'flop' ? { limitMs: 1_800_000 } : {}), ...extra }; };
  const answers = {
    '/api/lab/presets': () => presets,
    '/api/lab/gate': () => (svc.locked ? { ok: true, locked: true, code: svc.locked } : { ok: true, locked: false }),
    '/api/health': () => ({ ok: true }), '/api/replay-heartbeat': () => ({ ok: true }),
    '/api/lab/spot': (body) => {
      made += 1;
      const flop = body.street === 'flop';
      const tree = typeof body.tree === 'string' ? treePreset(body.tree, body.street) : body.tree;
      svc.spot = { spotId: `spot-${made}`, street: body.street };
      svc.streets[svc.spot.spotId] = body.street;
      return { ok: true, spotId: svc.spot.spotId, spec: { street: body.street, board: ['Ks', '9d', '4c', '7h', '2s'].slice(0, { flop: 3, turn: 4, river: 5 }[body.street]), pot: 5.5, stack: 97.5, tree, iterations: null },
        context: { origin: 'preset', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: flop ? [] : [{ street: 'flop', line: 'xx' }], tree: typeof body.tree === 'string' ? body.tree : 'custom', ...(flop ? { depth: body.depth } : {}) },
        ...(flop ? { estimate: svc.estimate } : {}) };
    },
    '/api/lab/spot-ranges': (body) => (svc.locked ? no(svc.locked) : { ok: true, spotId: body.spotId, ranges: [{ AA: 1 }, { KK: 1 }], defaults: [{ AA: 1, QQ: 1 }, { KK: 1 }] }),
    '/api/lab/spot-edit': (body) => {
      if (svc.locked) return no(svc.locked);
      const { edited } = { edited: answers['/api/lab/spot']({ street: 'flop', tree: 'light', depth: 100 }) };
      return { ...edited, context: { ...edited.context, edited: [true, false] }, defaults: body.ranges };
    },
    '/api/lab/estimate': () => (svc.locked ? no(svc.locked) : { ok: true, estimate: svc.estimate }),
    '/api/lab/solve': (body, query) => {
      // (A look is of the solve it names: another in its place is not that one.)
      if (body === undefined) return svc.locked ? no(svc.locked) : svc.solve?.solveId !== query.get('id') ? no('LAB_NOT_FOUND') : { ok: true, solve: known() };
      if (svc.locked) return no(svc.locked);
      // Going on by the solve's id, as the real one does: that solve if it is live, and of that spot; if it is not, nothing is
      // started or ended (and the settings are those it was started with).
      if (body.solveId !== undefined && !(svc.solve && svc.solve.solveId === body.solveId && svc.solve.spotId === body.spotId && !svc.failed)) return no('LAB_NOT_FOUND');
      // (A start goes on with the solve as the real one does: the same spot, the same settings; what is not named is its own way.)
      const settings = JSON.stringify([body.threads ?? null, body.memoryShare ?? null]);
      const continues = svc.solve && svc.solve.spotId === body.spotId && !svc.failed && (body.solveId !== undefined || svc.settings === settings);
      if (!continues) { solves += 1; svc.failed = false; svc.settings = settings; svc.solve = { solveId: `solve-${solves}`, spotId: body.spotId, state: svc.streets[body.spotId] === 'flop' ? 'starting' : 'running' }; } else if ((body.iterations ?? 300) > (svc.solve.iteration ?? 0)) svc.at(svc.solve.iteration ?? 0, 'running', { target: body.iterations ?? 300 });
      return { ok: true, solve: svc.solve };
    },
    '/api/lab/stop': () => {
      if (svc.solve?.state === 'running') svc.at(svc.solve.iteration, 'done');
      return svc.locked ? no(svc.locked) : svc.failed ? no('LAB_FAILED') : { ok: true, solve: svc.solve };
    },
    '/api/lab/node': (body) => {
      if (svc.locked) return no(svc.locked);
      if (svc.failed) return no('LAB_FAILED');
      if (body.revision !== svc.solve.revision) return no('LAB_STALE');
      svc.nodes += 1;
      if (body.path.at(-1) === 1) return { ok: true, node: { kind: 'chance', street: 'turn', cards: ['2c', '3c'] } };
      // (Which answer it is, and of which revision, can be read off the pot it says.)
      return { ok: true, node: { kind: 'decision', street: 'flop', player: 0, pot: 1000 * svc.solve.revision + svc.nodes, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c'], reached: true, lineShare: 1,
        actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 2.75, supported: true }], overall: [0.5, 0.5],
        classes: [{ cls: 'AA', combos: 6, share: 0.5, freq: [0.25, 0.75], ev: [1, 2] }], opponent: [{ cls: 'KK', share: 1 }],
        ...(body.detail ? { detail: [{ cards: ['As', 'Ad'], share: 0.1, freq: [0.25, 0.75], ev: [1, 2] }] } : {}) } };
    },
    '/api/lab/hand': () => ({ ok: true, bigBlind: 100, decisions: [{ decisionId: 'd1', street: 'turn', action: 'check', amount: 0, eligible: true, reason: null }] }),
    '/api/lab/hand-spot': () => ({ ok: true, eligible: false, reason: 'evidence' }),
    '/api/lab/pushfold-solve': () => no('LAB_BUSY'),
  };
  for (const [route, answer] of Object.entries(own)) { const base = answers[route]; answers[route] = (body, query) => answer(body, query, svc, base); }
  svc.answers = answers;
  svc.fetcher = async (pathname, init) => {
    // (What follows the first `?`, whole: the route reads all of it.)
    const mark = pathname.indexOf('?');
    const [route, search] = mark < 0 ? [pathname, ''] : [pathname.slice(0, mark), pathname.slice(mark + 1)];
    const body = init.body ? JSON.parse(init.body) : undefined;
    const request = { route, body, method: init.method, search };
    svc.requests.push(request);
    const at = svc.holds.findIndex((hold) => hold.match(route, body));
    const hold = at < 0 ? null : svc.holds.splice(at, 1)[0];
    hold?.reached.resolve();
    // `asked`: the service gets it once it is let go; otherwise it has answered already, and the answer is kept.
    if (hold && !hold.answered) await hold.go.promise;
    const refusal = svc.refusals[route];
    if (refusal) delete svc.refusals[route];
    const answer = structuredClone(refusal ?? answers[route]?.(body, new URLSearchParams(search)) ?? no('NOT_FOUND'));
    if (hold?.answered) await hold.go.promise;
    // (What was done and could not be said: the answer is another by the time it is written.)
    if (hold && svc.answerWith) { const said = svc.answerWith; svc.answerWith = null; return { ok: false, status: 409, json: async () => said }; }
    return { ok: answer.ok === true, status: answer.ok === true ? 200 : 409, json: async () => answer };
  };
  const everHeld = [];
  /** Lets go of all that was kept: a request still waiting keeps its deadline's timer, and with it the process of a test that failed. */
  svc.letGo = () => { for (const go of everHeld.splice(0)) go.resolve(); };
  /** Keeps the next request `match` picks: its answer (made already) with `answered`, or the request itself. */
  svc.hold = (match, { answered = true } = {}) => { const entry = { match: typeof match === 'string' ? (route) => route === match : match, answered, go: deferred(), reached: deferred() }; svc.holds.push(entry); everHeld.push(entry.go); return { go: entry.go.resolve, reached: entry.reached.promise }; };
  svc.sent = (route, method = null) => svc.requests.filter((request) => request.route === route && (method === null || request.method === method));
  return svc;
}
export const statusRead = (route, body) => route === '/api/lab/solve' && body === undefined;

export function buildPage() {
  const doc = createMiniDocument();
  for (const [, tag, attrs] of HTML.matchAll(/<([a-z][a-z0-9]*)\b([^>]*\bid="[^"]+"[^>]*)>/g)) {
    const node = doc.createElement(tag);
    node.id = /\bid="([^"]+)"/.exec(attrs)[1];
    const flag = (name) => new RegExp(`(^|\\s)${name}(\\s|$)`).test(attrs);
    node.hidden = flag('hidden'); node.checked = flag('checked'); node.disabled = flag('disabled');
    doc.body.append(node);
  }
  const events = (target) => {
    const handlers = new Map();
    target.addEventListener = (type, handler) => { if (!handlers.has(type)) handlers.set(type, []); handlers.get(type).push(handler); };
    target.fire = (type, event = {}) => { for (const handler of [...(handlers.get(type) ?? [])]) handler({ type, ...event }); };
    return target;
  };
  events(doc);
  doc.visibilityState = 'visible';
  doc.defaultView = events({});
  return doc;
}
// Everything ever put into a box, as the box read right after it.
export function kept(node) {
  const log = [];
  const append = node.append.bind(node);
  node.append = (...nodes) => { append(...nodes); log.push(node.textContent); };
  return log;
}

export async function open(t, { svc = service(), search = '', now = null } = {}) {
  const doc = buildPage();
  const timers = [];
  const deadlines = [];
  const repeats = [];
  const paintErrors = [];
  const withdrawals = [];
  const $ = (id) => doc.getElementById(id);
  const views = kept($('lab-view'));
  const solveLine = $('solve-line'); // (read off the element itself: a test may keep the page from finding it)
  const lines = kept(solveLine);
  const [notes, estimates, statuses] = [$('solve-note'), $('flop-estimate'), $('lab-status')].map(kept);
  const controller = mountLab({ doc, location: { href: `http://127.0.0.1:1/lab.html${search}#token=${TOKEN}`, reload() {} }, history: { replaceState() {} }, fetcher: svc.fetcher,
    controllerOptions: { setTimer: (fn, ms) => { const timer = { fn, ms, live: true }; timers.push(timer); return timer; }, clearTimer: (timer) => { timer.live = false; },
      setDeadline: (fn) => { const entry = { fn, live: true }; deadlines.push(entry); return entry; }, clearDeadline: (entry) => { entry.live = false; },
      onPaintError: (error) => paintErrors.push(error), onWithdraw: (kind) => withdrawals.push(kind), ...(now ? { now } : {}) },
    every: (fn) => { repeats.push(fn); return repeats.length; }, stopEvery() {},
    heartbeat: (options) => startReplayHeartbeat({ ...options, setInterval: () => 'beat', clearInterval() {} }) });
  t.after(() => doc.defaultView.fire('pagehide', { persisted: false }));
  t.after(() => svc.letGo?.());
  t.after(() => assert.deepEqual(paintErrors.map((error) => error.stack), [], 'no paint threw'));
  await until(() => $('f-seated').children.length > 0, 'the presets arrived');
  await controller.settled();
  const page = { svc, doc, $, controller, views, lines, notes, estimates, statuses, timers, withdrawals,
    view: () => $('lab-view').textContent, line: () => solveLine.textContent, status: () => $('lab-status').textContent,
    estimate: () => $('flop-estimate').textContent,
    live: () => timers.filter((timer) => timer.live),
    // The next look at the solve comes due.
    poll: async ({ wait = true } = {}) => { const due = page.live(); assert.equal(due.length, 1, 'one look at the solve is due'); due[0].live = false; due[0].fn(); if (wait) await controller.settled(); },
    hide: () => { doc.visibilityState = 'hidden'; doc.fire('visibilitychange'); },
    back: () => { doc.visibilityState = 'visible'; doc.fire('visibilitychange'); },
    endMinute: () => { const live = deadlines.filter((entry) => entry.live); assert.equal(live.length, 1, 'one minute is running'); live[0].live = false; live[0].fn(); },
    checkGate: () => { for (const fn of repeats) fn(); },
    // How many minutes were begun: one with each answer that came through the gate.
    minutes: () => deadlines.length,
    pick: (id, value) => { $(id).value = value; $(id).dispatch('change'); },
    press: (label) => { const b = [...$('lab-view').querySelectorAll('button')].find((node) => node.textContent === label); assert.ok(b, `no "${label}" button on screen`); b.click(); },
    // Goes on after an action of the node on screen.
    after: (label) => { const row = [...$('lab-view').querySelectorAll('.lab-action')].find((node) => node.querySelector('.lab-action-label').textContent === label); assert.ok(row, `no "${label}" on screen`); row.querySelector('button').click(); },
    settled: () => controller.settled(),
    // From now on no paint gets further than the solve's line (or the element `at`); the function it gives lets them again, and paints.
    breakPaint: (at = 'solve-line') => {
      const lookup = doc.getElementById;
      doc.getElementById = (id) => { if (id === at) throw new Error('a paint that fails'); return lookup.call(doc, id); };
      return ({ paint = true } = {}) => { doc.getElementById = lookup; page.clearPaintErrors(); if (paint) controller.repaint(); };
    },
    clearPaintErrors: () => { assert.ok(paintErrors.length > 0, 'a paint did fail'); paintErrors.length = 0; } };
  return page;
}
/** A flop spot made from the form. */
export async function flopSpot(page, { depth = '100', tree = 'light' } = {}) {
  page.pick('f-street', 'flop');
  page.$('f-depth').value = depth;
  page.pick('f-tree', tree);
  page.$('spot-form').dispatch('submit');
  await page.settled();
}
/** A river solve that stands at iteration 40, its first node on screen, and the form set to a flop. */
export async function riverThenFlopForm(page) {
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
  assert.match(page.view(), /팟 40001BB/);
  flopForm(page);
}
/** The form set to a flop, and nothing asked for yet. */
export function flopForm(page) {
  page.pick('f-street', 'flop');
  page.$('f-depth').value = '100';
  page.pick('f-tree', 'light');
}
/** A flop solve that runs, at iteration 40, its line on screen. */
export async function runningFlop(page) {
  await flopSpot(page);
  page.$('flop-solve').click();
  await page.settled();
  page.svc.at(40, 'running');
  const minutes = page.minutes();
  await page.poll();
  assert.equal(page.minutes(), minutes + 1, 'what came through the gate may be shown for a minute from now');
  assert.match(page.line(), /반복 40\/300 · 균형까지 팟의 0\.40%/);
}
/** A flop solve stopped at iteration 40, its first node on screen. */
export async function stoppedFlop(page) {
  await runningFlop(page);
  page.svc.at(40, 'done');
  await page.poll();
  assert.match(page.line(), /중지함 · 반복 40 · 균형까지 팟의 0\.40%/);
  assert.match(page.view(), /팟 40001BB/);
}
