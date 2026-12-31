// #445 PR-B2: flop solves on the lab page, as the user sees them. The page is mounted on a small DOM built from the elements
// lab.html gives an id, against a scripted service that says what the real one says of a flop solve (its values are made up).
// Everything ever put into the view and into the line of the solve is kept, so that a test sees what was on screen at any
// moment, not only at the end; polls and the gate's minute are the test's to give.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { presetOptions, treePreset } from '../training/solver/presets.js';
import { createLabController, mountLab } from '../server/drill-public/lab.js';
import { LAB_FLOP_LOCKED_KO, LAB_FLOP_NO_TRAINER_KO, LAB_FLOP_STREET_NOTE_KO, LAB_FLOP_UNSEEN_KO, LAB_FLOP_UNSOLVED_KO, LAB_HONESTY_KO, bytesLabel, durationLabel, flopEstimateLines, flopEstimateNotes, labError, limitLabel, parseSizes,
  solveLine, spotLines } from '../server/drill-public/lab-format.js';
import { startReplayHeartbeat } from '../server/drill-public/replay-library-state.js';
import { createMiniDocument } from './helpers/mini-dom.js';

const TOKEN = 'flop-page-token';
const HTML = fs.readFileSync(new URL('../server/drill-public/lab.html', import.meta.url), 'utf8');
const GIB = 1024 ** 3;
const GAME = '0a1b2c3d-1111-4222-8333-444455556666';
const REPLY_MS = 600_000;
const deferred = () => { let resolve; const promise = new Promise((done) => { resolve = done; }); return { promise, resolve }; };
const turnOver = () => new Promise((resolve) => { setImmediate(resolve); });
async function until(predicate, what) {
  for (let round = 0; round < 500; round += 1) { if (predicate()) return; await turnOver(); }
  assert.fail(`never: ${what}`);
}

const PRESETS = { ok: true, ...presetOptions(), boardCards: { flop: 3, turn: 4, river: 5 }, edit: true, trainerLog: true, replay: true, limitsVersion: 2,
  limits: { maxIterations: 1000, defaultIterations: { turn: 200, river: 400 }, deadlineMs: 120_000, queueMs: REPLY_MS,
    streets: { flop: { deadlineMs: 1_800_000, defaultIterations: 300, maxIterations: 800, replyMs: REPLY_MS },
      turn: { deadlineMs: 120_000, defaultIterations: 200, maxIterations: 1000, replyMs: 30_000 }, river: { deadlineMs: 120_000, defaultIterations: 400, maxIterations: 1000, replyMs: 30_000 } },
    memory: { bytes: 16 * GIB, total: 64 * GIB, defaultShare: 0.4, maxShare: 0.6 }, threads: { default: 8, max: 12 }, flopShape: { maxActions: 3_583_512, deepFrom: 60 } },
  pushFold: { tables: { pair: 'present', triple: 'missing', tripleFile: 'allin3-v1.bin', build: ['node a', 'node b'] } } };
// The same service of before the flop: no streets of its own, no trees by street.
const OLD_PRESETS = (() => {
  const { streetTrees: _a, flopTrees: _b, flopDepths: _c, custom: _d, limitsVersion: _e, limits, ...rest } = PRESETS;
  return { ...rest, streets: ['turn', 'river'], limits: { maxIterations: 1000, defaultIterations: limits.defaultIterations, deadlineMs: 120_000 } };
})();
const ESTIMATE = { street: 'flop', actions: 1_234_567, maxActions: 3_583_512, cells: 1, bytes: 5.25 * GIB, limit: 16 * GIB, threads: 8, fits: true, perIterationMs: 420 };

/** A scripted service. `flop` is its flop solve's state; `locked` a measurement run (or the code of another refusal). */
function service({ presets = PRESETS } = {}) {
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
  /** Keeps the next request `match` picks: its answer (made already) with `answered`, or the request itself. */
  svc.hold = (match, { answered = true } = {}) => { const entry = { match: typeof match === 'string' ? (route) => route === match : match, answered, go: deferred(), reached: deferred() }; svc.holds.push(entry); return { go: entry.go.resolve, reached: entry.reached.promise }; };
  svc.sent = (route, method = null) => svc.requests.filter((request) => request.route === route && (method === null || request.method === method));
  return svc;
}
const statusRead = (route, body) => route === '/api/lab/solve' && body === undefined;
// (#498) A preflop solve the service started for this page, and the form it was started from.
const PRE_META = Object.freeze({ solveId: `preflop-${'a'.repeat(24)}`, specHash: 'f'.repeat(64), state: 'starting', phase: null, iteration: 0, maxIterations: null, elapsedMs: 0, limitMs: 60_000, code: null });
const PRE_INPUT = Object.freeze({ seats: 2, stacksBb: [100, 100], anteBbPercent: 0, payouts: null });

function buildPage() {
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
function kept(node) {
  const log = [];
  const append = node.append.bind(node);
  node.append = (...nodes) => { append(...nodes); log.push(node.textContent); };
  return log;
}

async function open(t, { svc = service(), search = '' } = {}) {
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
      onPaintError: (error) => paintErrors.push(error), onWithdraw: (kind) => withdrawals.push(kind) },
    every: (fn) => { repeats.push(fn); return repeats.length; }, stopEvery() {},
    heartbeat: (options) => startReplayHeartbeat({ ...options, setInterval: () => 'beat', clearInterval() {} }) });
  t.after(() => doc.defaultView.fire('pagehide', { persisted: false }));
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
      return ({ paint = true } = {}) => { doc.getElementById = lookup; assert.ok(paintErrors.length > 0, 'a paint did fail'); paintErrors.length = 0; if (paint) controller.repaint(); };
    } };
  return page;
}
/** A flop spot made from the form. */
async function flopSpot(page, { depth = '100', tree = 'light' } = {}) {
  page.pick('f-street', 'flop');
  page.$('f-depth').value = depth;
  page.pick('f-tree', tree);
  page.$('spot-form').dispatch('submit');
  await page.settled();
}
/** A river solve that stands at iteration 40, its first node on screen, and the form set to a flop. */
async function riverThenFlopForm(page) {
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
  assert.match(page.view(), /팟 40001BB/);
  flopForm(page);
}
/** The form set to a flop, and nothing asked for yet. */
function flopForm(page) {
  page.pick('f-street', 'flop');
  page.$('f-depth').value = '100';
  page.pick('f-tree', 'light');
}
/** A flop solve that runs, at iteration 40, its line on screen. */
async function runningFlop(page) {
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
async function stoppedFlop(page) {
  await runningFlop(page);
  page.svc.at(40, 'done');
  await page.poll();
  assert.match(page.line(), /중지함 · 반복 40 · 균형까지 팟의 0\.40%/);
  assert.match(page.view(), /팟 40001BB/);
}
const MEASURED = /반복 \d|균형|덜 풀림|%/;
const NODE = /팟 4\d{4}BB|레인지와 전략|이 라인이 나오는 비율/;
/** What was put on screen since now: nothing of the solve that was known until now. */
function sinceNow(page) {
  const [view, line] = [page.views.length, page.lines.length];
  return { view: () => page.views.slice(view), line: () => page.lines.slice(line),
    nothing(what) {
      assert.deepEqual(this.view().filter((text) => NODE.test(text)), [], `${what}: no node`);
      assert.deepEqual(this.line().filter((text) => MEASURED.test(text)), [], `${what}: no measurement`);
      assert.doesNotMatch(page.view(), NODE, what);
      assert.doesNotMatch(`${page.line()}${page.$('solve-note').textContent}`, MEASURED, what);
    } };
}

test('a flop spot: made with its stack and tree, what solving it takes is shown first, and it is solved when told', async (t) => {
  const page = await open(t);
  assert.deepEqual([...page.$('f-street').children].map((node) => node.value), ['flop', 'turn', 'river']);
  assert.equal(page.$('f-street').value, 'turn', 'the street picked first is still the turn');
  assert.deepEqual([page.$('f-flop-field').hidden, page.$('f-depth-field').hidden, page.$('spot-submit').textContent], [false, true, '스팟 만들어 풀기']);
  page.pick('f-street', 'flop');
  assert.deepEqual([page.$('f-flop-field').hidden, page.$('f-turn-field').hidden, page.$('f-depth-field').hidden, page.$('spot-submit').textContent, page.$('f-board').placeholder], [true, true, false, '스팟 만들기', 'Ks 9d 4c']);
  assert.deepEqual([...page.$('f-depth').children].map((node) => node.value), ['5', '10', '20', '40', '60', '100']);
  assert.equal(page.$('f-depth').value, '100');
  assert.deepEqual([...page.$('f-tree').children].map((node) => node.value), ['minimal', 'light', 'standard', 'big', 'custom']);
  await flopSpot(page, { depth: '10', tree: 'minimal' });
  assert.deepEqual(page.svc.sent('/api/lab/spot').map((request) => request.body), [{ seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'flop', depth: 10, tree: 'minimal' }]);
  assert.equal(page.svc.sent('/api/lab/solve').length, 0, 'nothing is solved yet');
  assert.equal(page.$('flop-panel').hidden, false);
  // (With a time per iteration, what it is worth follows: an order of size, not a promise — #445 PR-D.)
  assert.equal(page.estimate(), [...flopEstimateLines(ESTIMATE), ...flopEstimateNotes()].join(''));
  assert.equal(page.svc.sent('/api/lab/estimate').length, 0, 'what the spot came with is not asked for again');
  assert.match(page.view(), /시작 스택 10BB · 레인지는 100BB 기준표 그대로입니다\(얕은 스택의 실제 레인지는 다릅니다\)/);
  assert.match(page.view(), /최소 · 벳 50%, 레이즈 없음/);
  assert.doesNotMatch(page.view(), /이전 라인/);
  assert.ok(page.view().includes(LAB_FLOP_UNSOLVED_KO));
  assert.equal(page.$('lab-honesty').textContent, LAB_HONESTY_KO);

  page.$('flop-solve').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/solve', 'POST').map((request) => request.body), [{ spotId: 'spot-1' }]);
  assert.equal(page.line(), '풀이를 시작하는 중입니다. 메모리를 잡고 스레드를 준비합니다.');
  assert.equal(page.$('solve-note').textContent, '');
  assert.equal(page.$('solve-stop').hidden, false, 'a solve that is starting can be stopped');
  assert.equal(page.$('flop-solve').hidden, true, 'it is under way with these settings');
  page.svc.at(60, 'running');
  await page.poll();
  assert.equal(page.line(), '푸는 중 · 반복 60/300 · 균형까지 팟의 0.60% · 1분/30분 · 길어야 4분 남음');
  assert.equal(page.live()[0].ms, 1000);

  // Asked to stop, it hears it when its iteration is over.
  const held = page.svc.hold('/api/lab/stop');
  page.$('solve-stop').click();
  await held.reached;
  await turnOver();
  assert.equal(page.line(), '멈추는 중입니다. 진행 중인 반복이 끝나면 멈춥니다.');
  assert.equal(page.$('solve-stop').disabled, true);
  held.go();
  await page.settled();
  await page.poll();
  assert.match(page.line(), /^중지함 · 반복 60 · 균형까지 팟의 0\.60% · 덜 풀림$/);
  assert.match(page.view(), /팟 60001BB/);
  assert.equal(page.live()[0].ms, 5000, 'one that stands is asked about all the same, less often');

  // Down a bet, to the card of the next street.
  page.after('벳 2.75');
  await page.settled();
  assert.match(page.view(), /턴 카드를 고르세요/);
  page.$('lab-view').querySelectorAll('.lab-card-btn')[0].click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/node').map((request) => [request.body.path, request.body.revision, request.body.detail]), [[[], 60, undefined], [[1], 60, undefined], [[1, '2c'], 60, undefined]]);

  // On with it: to twice what it has done, within what a flop may be asked for; by its id and its new target alone.
  page.$('solve-more').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-1', solveId: 'solve-1', iterations: 400 });
  assert.equal(page.controller.flopAsStarted(), true, 'the settings it goes on with are those it was started with');
  // (It is given its thirty minutes again, on top of the minute it had taken: the service says what that comes to, whoever
  // told it to go on, and how often.)
  page.svc.at(80, 'running', { target: 400, limitMs: 1_860_000 });
  await page.poll();
  assert.match(page.line(), /1분 20초\/31분 · 길어야 5분 20초 남음$/);
  page.svc.at(700, 'done');
  await page.poll();
  page.$('solve-more').click();
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/solve', 'POST').at(-1).body.iterations, 800);
  page.svc.at(800, 'done');
  await page.poll();
  assert.equal(page.$('solve-more').hidden, true);
});

test('what a flop solve takes: one that does not fit cannot be started, other settings are asked about, and a solve keeps its own', async (t) => {
  const svc = service();
  svc.estimate = { ...ESTIMATE, bytes: 17.01 * GIB, threads: 1, fits: false };
  const page = await open(t, { svc });
  await flopSpot(page, { tree: 'standard' });
  assert.match(page.estimate(), /스레드 하나로도 메모리 한도를 넘어 풀 수 없습니다\(필요 17\.1GB, 한도 16\.0GB\)/);
  assert.equal(page.$('flop-solve').disabled, true);
  assert.deepEqual([...page.$('flop-memory').children].map((node) => [node.value, node.textContent]), [['', '기본(16.0GB)'], ['0.4', '이 컴퓨터의 40%(25.6GB)'], ['0.45', '이 컴퓨터의 45%(28.8GB)'],
    ['0.5', '이 컴퓨터의 50%(32.0GB)'], ['0.55', '이 컴퓨터의 55%(35.2GB)'], ['0.6', '이 컴퓨터의 60%(38.4GB)']]);
  assert.deepEqual([...page.$('flop-threads').children].map((node) => node.value), ['', '1', '2', '3', '4', '5', '6', '7', '8']);

  // The estimate of the settings before is off at once; a late answer to it is not used.
  const held = svc.hold('/api/lab/estimate');
  page.pick('flop-memory', '0.5');
  assert.equal(page.estimate(), '');
  assert.equal(page.$('flop-solve').disabled, true);
  await held.reached;
  await turnOver();
  assert.match(page.estimate(), /계산하고 있습니다/);
  svc.estimate = { ...ESTIMATE, bytes: 17.01 * GIB, limit: 32 * GIB, threads: 3 };
  page.pick('flop-threads', '3');
  held.go();
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/estimate').map((request) => request.body), [{ spotId: 'spot-1', memoryShare: 0.5 }, { spotId: 'spot-1', threads: 3, memoryShare: 0.5 }]);
  assert.match(page.estimate(), /필요한 메모리 17\.1GB · 한도 32\.0GB · 스레드 3개/);
  assert.equal(page.$('flop-solve').disabled, false);

  page.$('flop-solve').click();
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-1', threads: 3, memoryShare: 0.5 });
  svc.at(40, 'done');
  await page.poll();
  assert.equal(page.$('flop-solve').hidden, true);
  // Other settings are another solve, in place of this one; going on with this one keeps the ones it was started with (it is
  // told to go on by its id and its new target alone).
  page.pick('flop-threads', '');
  await page.settled();
  assert.deepEqual([page.$('flop-solve').hidden, page.$('flop-solve').textContent], [false, '바꾼 설정으로 새로 풀기']);
  page.$('solve-more').click();
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-1', solveId: 'solve-1', iterations: 400 });
  svc.at(80, 'done');
  await page.poll();
  page.$('flop-solve').click();
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-1', memoryShare: 0.5, replace: 'solve-1' });
  assert.equal(page.controller.state.solve.solveId, 'solve-2', 'another solve');
  // Back to the lab's own settings: another one again.
  svc.at(40, 'done');
  await page.poll();
  page.pick('flop-memory', '');
  await page.settled();
  assert.equal(page.$('flop-solve').hidden, false);
  page.$('flop-solve').click();
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-1', replace: 'solve-2' });
  assert.equal(page.controller.state.solve.solveId, 'solve-3');
});

test('why a flop spot or solve was refused is said, with the numbers the service gave', async (t) => {
  const page = await open(t);
  page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: 4_000_000, maxActions: 3_583_512, depth: 60, limit: 1 };
  await flopSpot(page, { depth: '60', tree: 'standard' });
  assert.match(page.status(), /\(60BB\)는 이 연구실이 푸는 플랍의 크기를 넘습니다\(행동 4,000,000개, 상한 3,583,512개\)/);
  assert.equal(page.$('flop-panel').hidden, true);
  await flopSpot(page);
  assert.equal(page.status(), '');
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 20 * GIB, limit: 16 * GIB, threads: 1 };
  page.$('flop-solve').click();
  await page.settled();
  assert.match(page.status(), /메모리 20\.0GB가 필요한데 한도는 16\.0GB입니다/);
  // (The spot it was refused for is replaced by an edit of it: why goes with it.)
  page.controller.openEditor();
  await page.settled();
  page.controller.resetAll();
  await page.controller.submitEdit();
  await page.settled();
  assert.deepEqual([page.svc.sent('/api/lab/spot-edit', 'POST').length, page.status(), page.controller.state.error, page.controller.state.refused], [1, '', null, null]);
  // Another tab's solve is open: which one is all the service says of a flop.
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'other', spotId: 'spot-9', street: 'flop' } };
  page.$('flop-solve').click();
  await page.settled();
  assert.deepEqual([page.$('solve-panel').hidden, page.$('occupied').hidden, page.line()], [false, false, '']);
  page.$('occupied-replace').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-2', replace: 'other' });
});

test('bet sizes given by hand: read as percent of the pot, and nothing is sent while they are not', async (t) => {
  const page = await open(t);
  page.pick('f-street', 'flop');
  assert.equal(page.$('f-custom').hidden, true);
  page.pick('f-tree', 'custom');
  assert.equal(page.$('f-custom').hidden, false);
  assert.deepEqual([...page.$('f-raises').children].map((node) => node.value), Array.from({ length: PRESETS.custom.maxRaises + 1 }, (_, n) => String(n)));
  page.$('f-bet').value = '33, x';
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.match(page.$('f-custom-error').textContent, /쉼표로/);
  assert.equal(page.svc.sent('/api/lab/spot').length, 0);
  page.$('f-bet').value = '33, 75%';
  page.$('f-raise').value = '62.5';
  page.$('f-raises').value = '2';
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.equal(page.$('f-custom-error').textContent, '');
  assert.deepEqual(page.svc.sent('/api/lab/spot').at(-1).body.tree, { bet: [0.33, 0.75], raise: [0.625], maxRaises: 2 });
  assert.match(page.view(), /직접 정한 크기 · 벳 33\/75%, 레이즈 62\.5%\(2회\)/);
  // Another street does not have it.
  page.pick('f-street', 'river');
  assert.deepEqual([page.$('f-custom').hidden, page.$('f-tree').value], [true, 'light']);
});

test('the page shows no earlier measurement after a cover or GRID_LOCKED', async (t) => {
  await t.test('a look at the running solve is answered GRID_LOCKED', async (tt) => {
    const page = await open(tt);
    await runningFlop(page);
    const since = sinceNow(page);
    page.svc.locked = 'GRID_LOCKED';
    await page.poll();
    since.nothing('locked');
    assert.equal(page.line(), LAB_FLOP_LOCKED_KO);
    assert.match(page.view(), /평가·재평가·일반화 연습이 진행 중/);
    assert.equal(page.$('flop-panel').hidden, true);
    // It is asked about on, and can be stopped, though nothing is said of that.
    await page.poll();
    assert.equal(page.live()[0].ms, 5000);
    assert.deepEqual([page.$('solve-stop').hidden, page.$('solve-stop').disabled], [false, false]);
    page.$('solve-stop').click();
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/stop').length, 1);
    assert.equal(page.svc.solve.state, 'done');
    await page.poll();
    since.nothing('stopped under the lock');
    assert.equal(page.line(), LAB_FLOP_LOCKED_KO);
    // The run is over: what is drawn is what the service says now.
    page.svc.locked = null;
    page.svc.at(41, 'done');
    await page.poll();
    assert.match(page.line(), /중지함 · 반복 41 · 균형까지 팟의 0\.41%/);
    assert.match(page.view(), /팟 41001BB/);
    assert.equal(page.status(), '');
    assert.deepEqual(since.line().filter((text) => /0\.40%/.test(text)), []);
    assert.equal(page.$('flop-panel').hidden, false);
  });
  await t.test('a node of the stopped solve is answered GRID_LOCKED, or STUDY_BUSY, or the gate says the page is locked', async (tt) => {
    for (const [how, code] of [['node', 'GRID_LOCKED'], ['node', 'STUDY_BUSY'], ['estimate', 'GRID_LOCKED'], ['gate', 'GRID_LOCKED']]) {
      const page = await open(tt);
      await stoppedFlop(page);
      page.svc.locked = code;
      const refusal = page.svc.hold(`/api/lab/${how}`);
      if (how === 'node') page.after('체크');
      else if (how === 'estimate') page.pick('flop-threads', '2');
      else page.checkGate();
      await refusal.reached;
      await turnOver();
      // (Until it is heard, the node that is there stays.)
      const since = sinceNow(page);
      refusal.go();
      await page.settled();
      since.nothing(`${how} ${code}`);
      assert.equal(page.line(), code === 'GRID_LOCKED' ? LAB_FLOP_LOCKED_KO : LAB_FLOP_UNSEEN_KO);
      assert.equal(page.$('solve-stop').hidden, true, 'it was not running');
      const nodes = page.svc.sent('/api/lab/node').length;
      page.svc.locked = null;
      page.checkGate();
      await page.settled();
      assert.match(page.line(), /반복 40/);
      assert.equal(page.svc.sent('/api/lab/node').length, nodes + 1, 'the node on screen is a new one');
      assert.match(page.view(), /팟 40\d{3}BB/);
    }
  });
  await t.test('covered while a look at the solve is on its way: its answer is not used, and the same numbers are asked for again', async (tt) => {
    for (const [what, put, lift] of [
      ['out of view', (page) => page.hide(), (page) => page.back()],
      ['the minute is over', (page) => page.endMinute(), (page) => page.checkGate()],
      ['another kind of tab', (page) => page.$('tab-pushfold').click(), (page) => page.$('tab-spot').click()],
      ['the calculator', (page) => page.$('tab-icm').click(), (page) => page.$('tab-spot').click()],
    ]) {
      const page = await open(tt);
      await runningFlop(page);
      const held = page.svc.hold(statusRead);
      await page.poll({ wait: false });
      await held.reached;
      const since = sinceNow(page);
      put(page);
      since.nothing(`${what}: at once`);
      held.go();
      await page.settled();
      since.nothing(`${what}: the late answer`);
      const looks = page.svc.sent('/api/lab/solve', 'GET').length;
      const again = page.svc.hold(statusRead);
      lift(page);
      await again.reached;
      await turnOver();
      since.nothing(`${what}: back`);
      assert.equal(page.line(), LAB_FLOP_UNSEEN_KO);
      again.go();
      await page.settled();
      assert.equal(page.svc.sent('/api/lab/solve', 'GET').length, looks + 1);
      assert.match(page.line(), /반복 40\/300 · 균형까지 팟의 0\.40%/, `${what}: from the new answer`);
    }
  });
  await t.test('covered while the solve is being started: what the start said is not drawn either', async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
    page.$('solve-more').click();
    await held.reached;
    const since = sinceNow(page);
    page.hide();
    held.go();
    await page.settled();
    since.nothing('covered');
    assert.equal(page.$('solve-stop').hidden, false);
    assert.equal(page.live().length, 0, 'nothing is asked about a flop under the cover, one that runs or one that stands');
    page.svc.at(90, 'done');
    since.nothing('it ended under the cover');
    page.back();
    await page.settled();
    assert.match(page.line(), /반복 90/);
    assert.match(page.view(), /팟 90\d{3}BB/);
  });
  await t.test('a turn solve is covered as it always was: its line stays, and its node comes back without a request', async (tt) => {
    const page = await open(tt);
    page.pick('f-street', 'turn');
    page.$('spot-form').dispatch('submit');
    await page.settled();
    page.svc.at(40, 'done');
    await page.poll();
    assert.match(page.view(), /팟 40001BB/);
    assert.equal(page.live().length, 0);
    page.hide();
    assert.match(page.line(), /반복 40/);
    page.back();
    await page.settled();
    assert.match(page.view(), /팟 40001BB/);
    assert.equal(page.svc.nodes, 1);
  });
});

// Every request about a flop, answered after the flop has left the screen, and after it left and came back; every way it
// leaves; answered as asked and refused. What is on screen at any moment is what was asked for since the flop was last there.
test('no answer about a flop that was asked for before the flop left the screen is drawn, whichever request, whichever way it left, whatever it says', async (t) => {
  const MEMORY = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 20 * GIB, limit: 16 * GIB };
  const SHAPE = { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: 4_000_000, maxActions: 3_583_512, depth: 60 };
  const no = (code) => ({ ok: false, code });
  const start = (route, body) => route === '/api/lab/solve' && body !== undefined;
  // What the page asks, from where, and how it may be refused. (`failed`: the solve has failed then.)
  const requests = {
    'a spot is made': { from: stoppedFlop, match: '/api/lab/spot', ask: (page) => page.$('spot-form').dispatch('submit'), refusals: [no('LAB_BUSY'), SHAPE, no('LAB_RANGE_EMPTY')] },
    'the first spot': { from: async (page) => flopForm(page), match: '/api/lab/spot', ask: (page) => page.$('spot-form').dispatch('submit'), refusals: [no('LAB_BUSY'), SHAPE, no('LAB_RANGE_EMPTY')] },
    // (What there is of the river stays as it always did: only what is said of the flop is looked at.)
    'a spot after a river\'s': { from: riverThenFlopForm, river: true, match: '/api/lab/spot', ask: (page) => page.$('spot-form').dispatch('submit'), refusals: [no('LAB_BUSY'), SHAPE, no('LAB_RANGE_EMPTY')] },
    'a spot is edited': { from: async (page) => { await stoppedFlop(page); page.controller.openEditor(); await page.settled(); page.controller.resetAll(); }, match: '/api/lab/spot-edit', ask: (page) => page.controller.submitEdit(), refusals: [no('LAB_BUSY')] },
    'what it takes': { from: stoppedFlop, match: '/api/lab/estimate', ask: (page) => page.pick('flop-threads', '2'), refusals: [no('LOCKED')] },
    'a first start': { from: flopSpot, match: start, ask: (page) => page.$('flop-solve').click(), refusals: [MEMORY, no('LAB_BUSY'), { ...no('LAB_OCCUPIED'), solve: { solveId: 'other', spotId: 'spot-9', street: 'flop' } }] },
    'more': { from: stoppedFlop, match: start, ask: (page) => page.$('solve-more').click(), refusals: [no('LAB_FAILED'), no('LAB_BUSY')] },
    'other settings': { from: async (page) => { await stoppedFlop(page); page.pick('flop-threads', '2'); await page.settled(); }, match: start, ask: (page) => page.$('flop-solve').click(), refusals: [MEMORY] },
    'how it stands': { from: runningFlop, match: statusRead, ask: (page) => page.poll({ wait: false }), refusals: [no('LAB_FAILED'), no('LOCKED')] },
    'a node': { from: stoppedFlop, match: '/api/lab/node', ask: (page) => page.after('체크'), refusals: [no('LAB_FAILED'), no('LAB_STALE'), no('LAB_BUSY')] },
    'a stop': { from: runningFlop, match: '/api/lab/stop', ask: (page) => page.$('solve-stop').click(), refusals: [no('LAB_FAILED'), no('LAB_BUSY')] },
  };
  const tab = (name) => [(page) => page.$(`tab-${name}`).click(), (page) => page.$('tab-spot').click()];
  const ways = { 'my hands': tab('mine'), 'the trainer': tab('trainer'), 'the calculator': tab('icm'), 'push/fold': tab('pushfold'),
    'out of view': [(page) => page.hide(), (page) => page.back()], 'the minute': [(page) => page.endMinute(), (page) => page.checkGate()],
    // (Heard of behind the request that is out: the page cannot be locked before that is answered.)
    'a measurement run': [(page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); }, (page) => { page.svc.locked = null; page.checkGate(); }] };
  const EMPTY = labError('LAB_RANGE_EMPTY');
  const FLOP = { estimates: /5\.3GB|20\.0GB/, statuses: new RegExp(`20\\.0GB|4,000,000|${EMPTY.slice(0, 12)}`) };
  const ANY = { views: NODE, lines: MEASURED, notes: MEASURED, ...FLOP };
  let count = 0;
  for (const [what, { from, match, ask, refusals, river = false }] of Object.entries(requests)) await t.test(what, async (tt) => {
    const OLD = river ? FLOP : ANY;
    for (const [way, [leave, comeBack]] of Object.entries(ways)) for (const refusal of [null, ...refusals]) for (const order of ['away', 'back']) {
      const name = `${way}, ${refusal ? `${refusal.code} ${refusal.reason ?? ''}` : 'as asked'}, answered ${order}`;
      const locks = way === 'a measurement run';
      // (Nothing has passed the gate yet: there is no minute to be over.)
      if (what === 'the first spot' && way === 'the minute') continue;
      const page = await open(tt);
      await from(page);
      const { svc } = page;
      if (refusal) svc.refusals[typeof match === 'string' ? match : '/api/lab/solve'] = refusal;
      const held = svc.hold(match);
      ask(page);
      await held.reached;
      await turnOver();
      const since = Object.fromEntries(Object.keys(OLD).map((box) => [box, page[box].length]));
      const nothing = (when) => { for (const [box, old] of Object.entries(OLD)) {
        assert.deepEqual(page[box].slice(since[box]).filter((text) => old.test(text)), [], `${name}: ${box}, ${when}`);
        assert.doesNotMatch(page.$({ views: 'lab-view', lines: 'solve-line', notes: 'solve-note', estimates: 'flop-estimate', statuses: 'lab-status' }[box]).textContent, old, `${name}: ${box} on screen, ${when}`);
      } };
      // From here on the service says something else of it: a new estimate, other numbers, a failure.
      svc.estimate = { ...ESTIMATE, bytes: 6.5 * GIB };
      if (refusal?.code === 'LAB_FAILED') svc.failed = true;
      else if (svc.solve?.iteration) svc.at(55, 'done');
      leave(page);
      if (!locks) nothing('as it leaves');
      if (order === 'away' || locks) {
        held.go();
        // (What was answered before the run was heard of may be drawn until it is, and nothing from then on.)
        if (locks) {
          for (let round = 0; round < 400 && !page.controller.state.locked; round += 1) await turnOver();
          // (A page that has nothing to take off, for the first spot was refused and no number said why, does not ask.)
          assert.equal(page.controller.state.locked, !(what === 'the first spot' && refusal?.code === 'LAB_BUSY'), `${name}: locked`);
          for (const box of Object.keys(OLD)) since[box] = page[box].length;
        }
        await page.settled();
        nothing('while it is away');
        // (That it failed is not said of it either, until it is back.)
        assert.doesNotMatch(page.line(), /실패/, name);
      }
      // The first look at the solve once it is back is kept: until it is answered nothing is known.
      const look = svc.hold(statusRead);
      const looks = svc.sent('/api/lab/solve', 'GET').length;
      const flopThere = page.controller.state.spot?.spec.street === 'flop';
      comeBack(page);
      if (order === 'back' && !locks) held.go();
      for (let round = 0; round < 60; round += 1) await turnOver();
      nothing('back, before it was asked about');
      const asked = svc.sent('/api/lab/solve', 'GET').length > looks;
      look.go();
      await page.settled();
      const { solve, spot } = page.controller.state;
      // (That it failed is the one thing an earlier answer says for good.)
      if (solve && solve.state !== 'failed' && flopThere) assert.equal(asked, true, `${name}: asked about at once`);
      const flop = spot?.spec.street === 'flop';
      if (flop && solve?.state === 'done') assert.match(page.line(), /반복 55 · 균형까지 팟의 0\.55%/, name);
      if (solve) assert.ok(['done', 'running', 'starting', 'failed'].includes(solve.state), `${name}: ${solve.state}`);
      if (svc.failed && solve) assert.equal(page.line(), '풀이가 실패했습니다.', name);
      // Why a change was refused is not said any more, only that it was, with the way to ask again. (A lock takes both.)
      const why = refusal && (refusal.reason || refusal.code === 'LAB_RANGE_EMPTY');
      if (why) assert.deepEqual([page.status(), page.$('lab-retry-change').hidden], locks ? ['', true] : [labError('FLOP_LATE'), false], name);
      // (A measurement run takes a spot that has no solve off the page, as it does a turn's.)
      if (what !== 'the first spot') assert.equal(spot === null, locks && solve === null, name);
      if (flop) assert.match(page.estimate(), /6\.5GB/, `${name}: and what it takes`);
      // As long as the solve is there and has not failed, it is asked about.
      assert.equal(page.live().length, flop && solve && solve.state !== 'failed' ? 1 : 0, `${name}: the next look`);
      page.doc.defaultView.fire('pagehide', { persisted: false });
      count += 1;
    }
  });
  assert.equal(count, 11 * 7 * 2 + 7 * 2 * Object.values(requests).reduce((sum, { refusals }) => sum + refusals.length, 0) - 2 * (1 + requests['the first spot'].refusals.length));
});

test('why a flop was refused goes with the flop, however it leaves the screen, and does not come back with it; a notice that can be tried again stays', async (t) => {
  const ways = [['tab-mine', 'tab-spot'], ['tab-trainer', 'tab-spot'], ['tab-icm', 'tab-spot'], ['tab-pushfold', 'tab-spot']].map(([away, back]) => [away, (page) => page.$(away).click(), (page) => page.$(back).click()]);
  ways.push(['out of view', (page) => page.hide(), (page) => page.back()], ['the minute', (page) => page.endMinute(), (page) => page.checkGate()]);
  ways.push(['a measurement run', (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); return page.settled(); }, (page) => { page.svc.locked = null; page.checkGate(); }]);
  const NUMBERS = /\d(\.\d)?GB|\d,\d{3}|한도/;
  // (`first`: nothing was on the page before; `river`: another street's spot and its solve were.)
  for (const [way, leave, comeBack] of ways) for (const what of ['memory', 'shape', 'shape, first', 'shape, river', 'busy']) await t.test(`${way}, ${what}`, async (tt) => {
    const page = await open(tt);
    if (what === 'shape, river') await riverThenFlopForm(page); else if (what === 'shape, first') flopForm(page); else await flopSpot(page);
    if (what.startsWith('shape')) {
      page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: 4_000_000, maxActions: 3_583_512, depth: 100 };
      page.$('spot-form').dispatch('submit');
    } else {
      page.svc.refusals['/api/lab/solve'] = what === 'memory' ? { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 20 * GIB, limit: 16 * GIB } : { ok: false, code: 'LAB_BUSY' };
      page.$('flop-solve').click();
    }
    await page.settled();
    const busy = labError('LAB_BUSY');
    if (what === 'busy') assert.deepEqual([page.status(), page.$('lab-retry-change').hidden], [busy, false]); else assert.match(page.status(), NUMBERS);
    const [from, view] = [page.statuses.length, page.views.length];
    await leave(page);
    assert.doesNotMatch(page.status(), NUMBERS, 'at once');
    await page.settled();
    comeBack(page);
    await page.settled();
    assert.deepEqual(page.statuses.slice(from).filter((text) => NUMBERS.test(text)), []);
    assert.deepEqual(page.views.slice(view).filter((text) => /4,000,000/.test(text)), []);
    const locked = way === 'a measurement run';
    assert.deepEqual([page.status(), page.$('lab-retry-change').hidden], what === 'busy' && !locked ? [busy, false] : ['', true]);
  });
});

test('a flop solve that failed while the page was locked: said once the page knows that the run is over, and then it can be solved again', async (t) => {
  for (const [what, hear] of [['the next look at it', (page) => page.poll()], ['a stop, refused because it failed', async (page) => { page.$('solve-stop').click(); await page.settled(); assert.equal(page.line(), LAB_FLOP_LOCKED_KO); page.checkGate(); await page.settled(); }]]) {
    await t.test(what, async (tt) => {
      const page = await open(tt);
      await runningFlop(page);
      page.svc.locked = 'GRID_LOCKED';
      await page.poll();
      page.svc.failed = true;
      page.svc.locked = null;
      const since = sinceNow(page);
      await hear(page);
      since.nothing(what);
      assert.equal(page.line(), '풀이가 실패했습니다.');
      assert.equal(page.status(), '');
      assert.match(page.estimate(), /5\.3GB/);
      assert.deepEqual([page.$('flop-solve').hidden, page.$('flop-solve').textContent, page.$('flop-solve').disabled], [false, '풀기', false]);
      assert.equal(page.live().length, 0);
    });
  }
});

test('a flop solve that was told to go on and could not is asked about at once, and nothing of it is drawn until then', async (t) => {
  for (const [code, extra, after] of [['LAB_FAILED', {}, 'failed'], ['LAB_OCCUPIED', { solve: { solveId: 'other', spotId: 'spot-9', street: 'flop' } }, null], ['LAB_BUSY', {}, 'done'], ['CONNECTION', {}, 'done']]) {
    await t.test(code, async (tt) => {
      const page = await open(tt);
      await stoppedFlop(page);
      const { svc } = page;
      svc.refusals['/api/lab/solve'] = { ok: false, code, ...extra };
      if (after === 'failed') svc.failed = true;
      const started = svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
      page.$('solve-more').click();
      await started.reached;
      await turnOver();
      const since = sinceNow(page);
      if (after === null) svc.solve = null;
      const look = svc.hold(statusRead);
      started.go();
      await look.reached;
      await turnOver();
      since.nothing('refused');
      look.go();
      await page.settled();
      assert.equal(page.controller.state.solve?.state ?? null, after);
      if (after === 'done') { assert.match(page.line(), /반복 40/); assert.match(page.view(), /팟 40002BB/); }
      // One that stands is still asked about: it may fail, or be replaced.
      assert.equal(page.live().length, after === 'done' ? 1 : 0);
      if (after === 'done') { svc.failed = true; await page.poll(); assert.equal(page.line(), '풀이가 실패했습니다.'); assert.doesNotMatch(page.view(), NODE); }
    });
  }
});

test('a flop is asked about only while it is on the screen, a run that locks it included: not under a cover, nor from another tab', async (t) => {
  // (Each look takes the drill lock, which a measurement run writes its answers under.)
  const leave = { 'out of view': [(page) => page.hide(), (page) => page.back()], 'the minute': [(page) => page.endMinute(), (page) => page.checkGate()], 'my hands': [(page) => page.$('tab-mine').click(), (page) => page.$('tab-spot').click()],
    'the calculator': [(page) => page.$('tab-icm').click(), (page) => page.$('tab-spot').click()] };
  for (const [way, [away, back]] of Object.entries(leave)) for (const locked of [false, true]) await t.test(`${way}${locked ? ', locked' : ''}`, async (tt) => {
    const page = await open(tt);
    await runningFlop(page);
    if (locked) {
      page.svc.locked = 'GRID_LOCKED';
      await page.poll();
      assert.deepEqual([page.line(), page.live().length], [LAB_FLOP_LOCKED_KO, 1], 'on the screen it is asked about: that is how the end of the run is heard of');
      // (The minute goes on under the lock.)
    }
    const looks = () => page.svc.sent('/api/lab/solve', 'GET').length;
    away(page);
    await page.settled();
    const before = looks();
    assert.equal(page.live().length, 0, 'no look is due');
    // Other work of the page while it is away sets none going either.
    page.controller.repaint();
    await page.settled();
    assert.deepEqual([page.live().length, looks()], [0, before]);
    assert.equal(page.$('solve-stop').hidden, false, 'it can be stopped');
    page.svc.locked = null;
    page.svc.at(70, 'running');
    back(page);
    await page.settled();
    if (locked) { page.checkGate(); await page.settled(); }
    assert.ok(looks() > before, 'it is asked about as it comes back');
    assert.match(page.line(), /반복 70\/300/);
    assert.equal(page.live().length, 1);
  });
});

test('a flop spot the service does not know any more: its solve is gone too, whichever request hears of it, and nothing of it is drawn from then on', async (t) => {
  const gone = { ok: false, code: 'LAB_NOT_FOUND' };
  const asks = {
    'what it takes': { route: '/api/lab/estimate', ask: (page) => page.pick('flop-threads', '2') },
    // (Asked for once more before the first answer is there: that one says it all the same.)
    'what it takes, asked twice': { route: '/api/lab/estimate', ask: (page) => page.pick('flop-threads', '2'), then: (page) => page.pick('flop-threads', '3') },
    'its ranges': { route: '/api/lab/spot-ranges', ask: (page) => page.controller.openEditor() },
    'an edit of them': { route: '/api/lab/spot-edit', from: async (page) => { page.controller.openEditor(); await page.settled(); page.controller.resetAll(); }, ask: (page) => page.controller.submitEdit() },
  };
  for (const [what, { route, from = null, ask, then = null }] of Object.entries(asks)) for (const state of ['done', 'running']) await t.test(`${what}, ${state}`, async (tt) => {
    const page = await open(tt);
    if (state === 'done') await stoppedFlop(page); else await runningFlop(page);
    if (from) await from(page);
    const { svc } = page;
    // Another window made spots until this one was let go of, and took the place of its solve.
    svc.solve = null;
    const answered = svc.hold(route);
    svc.refusals[route] = gone;
    void ask(page);
    await answered.reached;
    if (then) { then(page); svc.refusals[route] = gone; }
    await turnOver();
    const since = sinceNow(page);
    const estimates = svc.sent('/api/lab/estimate').length;
    answered.go();
    await page.settled();
    since.nothing('it is heard');
    assert.equal(page.controller.state.solve, null);
    assert.equal(page.live().length, 0, 'nothing is left to ask about');
    assert.ok(svc.sent('/api/lab/estimate').length <= estimates + 1, 'what it takes is not asked for again and again');
    await lostFlop(page, what);
  });
});

/** That the flop's place is back where a spot is made (`notice`: with the notice that says why): nothing of the spot that was there
 * is kept, looked at, offered or asked for, whatever is pressed; the form holds what it held, and makes a spot of it again. (`pushFold`:
 * a push/fold solve of this page took the solve's place, and is looked at itself.) */
// (What it says, word for word: why it may have gone, failure included, and how a spot is made again.)
const FLOP_LOST_KO = '이 플랍 풀이나 스팟을 더 쓸 수 없습니다(풀이가 실패했거나, 15분 동안 보지 않아 내려갔거나, 다른 창에서 다른 풀이를 시작했거나, 스팟을 많이 만들었거나, 연구실이 닫혔을 수 있습니다). 폼에 남은 입력으로 스팟을 다시 만들어 주세요(무작위 보드면 새 보드가 나오고, 고친 레인지는 다시 고쳐야 합니다).';
async function lostFlop(page, what, { notice = true, pushFold = false } = {}) {
  const { svc, controller } = page;
  const { state } = controller;
  assert.deepEqual([state.spot, state.solve, state.retry, state.occupied, state.editor, state.flop.estimate, state.flop.error, state.starting],
    [null, null, null, null, null, null, null, false], `${what}: nothing of it is kept, and nothing is being started`);
  if (notice) assert.equal(page.status(), FLOP_LOST_KO, `${what}: why`);
  else assert.deepEqual([state.error, page.status() === labError('FLOP_LOST')], [null, false], `${what}: nothing to say of it`);
  assert.doesNotMatch(page.status(), /스팟은 그대로/, what);
  assert.deepEqual([page.$('flop-panel').hidden, page.$('solve-panel').hidden, page.$('occupied').hidden, page.$('lab-retry').hidden, page.$('lab-retry-change').hidden, page.live().length],
    [true, true, true, true, true, pushFold ? 1 : 0], `${what}: nothing of it on screen or looked at`);
  assert.deepEqual([page.$('f-street').value, page.$('f-tree').value, page.$('f-depth').value], ['flop', 'light', '100'], `${what}: the form as it was`);
  assert.doesNotMatch(page.view(), NODE, what);
  const asked = svc.requests.length;
  for (const id of ['flop-solve', 'occupied-replace', 'solve-more', 'flop-estimate-again', 'lab-retry-change']) page.$(id).click();
  await controller.solve();
  await controller.solve({ replace: `flop-${'1'.repeat(24)}` });
  await controller.retryChange();
  await controller.more();
  await controller.estimateAgain();
  controller.openEditor();
  await page.settled();
  assert.deepEqual(svc.requests.slice(asked).map(({ route }) => route).filter((route) => route !== '/api/lab/gate'), [], `${what}: nothing of it is asked for`);
  // A spot is made again from what the form holds, with one press (nothing is refused from here on).
  svc.refusals = {};
  const spots = svc.sent('/api/lab/spot').length;
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.equal(svc.sent('/api/lab/spot').length, spots + 1, `${what}: made again`);
  assert.deepEqual([svc.sent('/api/lab/spot').at(-1).body.street, svc.sent('/api/lab/spot').at(-1).body.tree, svc.sent('/api/lab/spot').at(-1).body.depth], ['flop', 'light', 100], what);
  assert.equal(page.$('flop-solve').disabled, false, `${what}: and it can be solved`);
  assert.notEqual(page.status(), labError('FLOP_LOST'), what);
}

test('a flop solve or its spot heard to be gone takes the flop\'s place back to where a spot is made, one way, whichever request heard it', async (t) => {
  const gone = { ok: false, code: 'LAB_NOT_FOUND' };
  const OTHER = { solveId: `flop-${'1'.repeat(24)}`, spotId: 'spot-other', street: 'flop' };
  const PF = { id: `pf-${'2'.repeat(24)}`, state: 'running', seats: 2 };
  const ways = {
    'a look at the solve that stands': [stoppedFlop, async (page) => { page.svc.solve = null; await page.poll(); }],
    'a look at the solve that runs': [runningFlop, async (page) => { page.svc.solve = null; await page.poll(); }],
    // (Another window put another solve of the spot in its place: the look names this one, and is not told of the other.)
    'a look, another solve in its place': [stoppedFlop, async (page) => {
      page.svc.solve = { ...page.svc.solve, solveId: 'solve-other', revision: 99 };
      const looks = page.svc.sent('/api/lab/solve', 'GET').length;
      await page.poll();
      assert.deepEqual(page.svc.sent('/api/lab/solve', 'GET').slice(looks).map(({ search }) => search), ['id=solve-1'], 'one look, by its own id');
    }],
    'a read of a node': [stoppedFlop, async (page) => { page.svc.refusals['/api/lab/node'] = gone; page.after('체크'); await page.settled(); }],
    'going on with it': [stoppedFlop, async (page) => { page.svc.refusals['/api/lab/solve'] = gone; page.$('solve-more').click(); await page.settled(); }],
    // (Another window put another solve of the spot in its place: told to go on by its id, the service starts nothing.)
    'going on with it, another solve in its place': [stoppedFlop, async (page) => {
      const { svc } = page;
      svc.solve = { ...svc.solve, solveId: 'solve-other' };
      const solves = svc.sent('/api/lab/solve', 'POST').length;
      page.$('solve-more').click();
      await page.settled();
      assert.deepEqual(svc.sent('/api/lab/solve', 'POST').slice(solves).map(({ body }) => body), [{ spotId: 'spot-1', solveId: 'solve-1', iterations: 400 }]);
      assert.equal(svc.solve.solveId, 'solve-other', 'nothing was started');
    }],
    'a stop': [runningFlop, async (page) => { page.svc.refusals['/api/lab/stop'] = gone; page.$('solve-stop').click(); await page.settled(); }],
    // (Heard on another tab: the flop it names is lost all the same.)
    'a stop, heard on another tab': [runningFlop, async (page) => {
      const before = page.withdrawals.length;
      const stops = page.svc.sent('/api/lab/stop').length;
      const held = page.svc.hold('/api/lab/stop', { answered: false });
      page.$('solve-stop').click();
      await held.reached;
      const away = page.controller.setMode('trainer');
      assert.equal(page.controller.state.mode, 'trainer');
      page.svc.refusals['/api/lab/stop'] = gone;
      held.go();
      await page.settled();
      await away;
      assert.deepEqual(page.svc.sent('/api/lab/stop').slice(stops).map(({ body }) => body), [{ solveId: 'solve-1' }], 'one stop, of this solve');
      assert.equal(Object.hasOwn(page.svc.refusals, '/api/lab/stop'), false, 'heard LAB_NOT_FOUND');
      // (Lost there and then, on the other tab.)
      assert.equal(page.controller.state.mode, 'trainer');
      assert.deepEqual([page.withdrawals.slice(before).filter((kind) => kind === 'lost'), page.controller.state.spot, page.controller.state.solve], [['lost'], null, null], 'lost on the other tab');
      await page.controller.setMode('spot');
      await page.settled();
    }],
    // (Another window made spots until this one was let go of.)
    'a start': [flopSpot, async (page) => { page.svc.refusals['/api/lab/solve'] = gone; page.$('flop-solve').click(); await page.settled(); }],
    'taking another solve\'s place': [flopSpot, async (page) => {
      page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: OTHER };
      page.$('flop-solve').click();
      await page.settled();
      page.svc.refusals['/api/lab/solve'] = gone;
      page.$('occupied-replace').click();
      await page.settled();
    }],
    // (Heard under a cover: the flop is not on screen, and is lost all the same.)
    'a start, heard under a cover': [flopSpot, async (page) => {
      const held = page.svc.hold('/api/lab/solve');
      page.svc.refusals['/api/lab/solve'] = gone;
      page.$('flop-solve').click();
      await held.reached;
      page.controller.hide();
      held.go();
      await page.settled();
      page.controller.resume();
      await page.settled();
    }],
    'what it takes': [flopSpot, async (page) => { page.svc.refusals['/api/lab/estimate'] = gone; page.pick('flop-threads', '2'); await page.settled(); page.pick('flop-threads', ''); }],
    'its ranges': [stoppedFlop, async (page) => { page.svc.refusals['/api/lab/spot-ranges'] = gone; page.controller.openEditor(); await page.settled(); }],
    'a measurement run that comes and goes': [stoppedFlop, async (page) => {
      page.svc.locked = 'GRID_LOCKED';
      page.checkGate();
      await page.settled();
      page.svc.solve = null;
      page.svc.locked = null;
      await page.poll();
      page.checkGate();
      await page.settled();
    }],
    'a cover and back': [stoppedFlop, async (page) => { page.controller.hide(); await page.settled(); page.svc.solve = null; page.controller.resume(); await page.settled(); }],
    'a cover and back, while it runs': [runningFlop, async (page) => { page.controller.hide(); await page.settled(); page.svc.solve = null; page.controller.resume(); await page.settled(); }],
    'another tab and back': [stoppedFlop, async (page) => { await page.controller.setMode('trainer'); page.svc.solve = null; await page.controller.setMode('spot'); await page.settled(); }],
    // (One the page put in its place itself: nothing to say of that.)
    'a push/fold solve of this page in its place': [stoppedFlop, async (page) => {
      page.svc.refusals['/api/lab/pushfold-solve'] = { ok: true, pushfold: PF };
      await page.controller.setMode('pushfold');
      await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
      await page.settled();
      await page.controller.setMode('spot');
      await page.settled();
    }, { notice: false, pushFold: true }],
    // (#498: a preflop solve takes the place as a push/fold one does.)
    'a preflop solve of this page in its place': [stoppedFlop, async (page) => {
      page.svc.refusals['/api/lab/preflop-solve'] = { ok: true, preflop: PRE_META };
      await page.controller.setMode('preflop');
      await page.controller.preStart(PRE_INPUT);
      await page.settled();
      await page.controller.setMode('spot');
      await page.settled();
    }, { notice: false, pushFold: true }],
    // (#498: one the service started that is over before its answer came took the place all the same — it has a deadline; a hit,
    // which has none, takes nothing: the next test.)
    ...Object.fromEntries(['done', 'failed', 'stopped'].map((over) => [`a preflop solve of this page in its place, ${over} before its answer came`, [stoppedFlop, async (page) => {
      page.svc.refusals['/api/lab/preflop-solve'] = { ok: true, preflop: { ...PRE_META, state: over, iteration: 150, code: over === 'done' ? null : over === 'failed' ? 'LAB_FAILED' : 'LAB_STOPPED' } };
      await page.controller.setMode('preflop');
      await page.controller.preStart(PRE_INPUT);
      await page.settled();
      await page.controller.setMode('spot');
      await page.settled();
    }, { notice: false }]])),
  };
  for (const [what, [from, heard, options = {}]] of Object.entries(ways)) await t.test(what, async (tt) => {
    const page = await open(tt);
    await from(page);
    const withdrawn = page.withdrawals.length;
    await heard(page);
    assert.deepEqual(page.withdrawals.slice(withdrawn).filter((kind) => kind === 'lost'), ['lost'], `${what}: put back by the one function, once`);
    await lostFlop(page, what, options);
  });
});

test('#498: a preflop start that was over before its answer came took the flop solve\'s place: the spot tab is reset, and the next start names the preflop solve', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.svc.refusals['/api/lab/preflop-solve'] = { ok: true, preflop: { ...PRE_META, state: 'done', iteration: 150 } };
  await page.controller.setMode('preflop');
  await page.controller.preStart(PRE_INPUT);
  await page.settled();
  assert.deepEqual([page.controller.state.spot, page.controller.state.solve], [null, null], 'the flop solve went from the page');
  page.svc.refusals['/api/lab/preflop-solve'] = { ok: false, code: 'LAB_BUSY' };
  await page.controller.preStart({ ...PRE_INPUT, stacksBb: [16, 16] });
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/preflop-solve').at(-1).body.replace, PRE_META.solveId);
});

test('#498: a preflop start answered with a hit (no deadline: nothing was started) takes nothing: the flop solve stays the page\'s, and the next start names it', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.svc.refusals['/api/lab/preflop-solve'] = { ok: true, preflop: { ...PRE_META, state: 'done', iteration: 150, elapsedMs: null, limitMs: null } };
  await page.controller.setMode('preflop');
  await page.controller.preStart(PRE_INPUT);
  await page.settled();
  await page.controller.setMode('spot');
  await page.settled();
  assert.equal(page.controller.state.solve?.solveId, 'solve-1', 'the flop solve stays');
  page.svc.refusals['/api/lab/preflop-solve'] = { ok: false, code: 'LAB_BUSY' };
  await page.controller.setMode('preflop');
  await page.controller.preStart({ ...PRE_INPUT, stacksBb: [16, 16] });
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/preflop-solve').at(-1).body.replace, 'solve-1');
});

test('#498: the preflop tab\'s offer to replace the page\'s flop solve goes once that solve is lost, as the push/fold tab\'s does', async (t) => {
  const page = await open(t);
  await flopSpot(page);
  const held = page.svc.hold('/api/lab/solve');
  page.$('flop-solve').click();
  await held.reached;
  // a preflop start from the form while the flop start's answer is on its way: it names nothing, and the service refuses it
  page.svc.refusals['/api/lab/preflop-solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'solve-1' } };
  void page.controller.setMode('preflop');
  void page.controller.preStart(PRE_INPUT);
  held.go();
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/preflop-solve').at(-1).body.replace, undefined);
  assert.equal(page.controller.state.pre.occupied?.id, 'solve-1');
  // another page puts its solve in that one's place: coming back to the spot tab hears it is gone
  page.svc.solve = null;
  await page.controller.setMode('spot');
  await page.settled();
  assert.equal(page.controller.state.solve, null, 'the flop solve was lost');
  assert.equal(page.controller.state.pre.occupied, null, 'nor is it offered to be replaced from the preflop tab');
});

// What a request about the whole lab (the gate, the calculator, making a spot, the trainer record) or about something else (a
// played hand) does when it hears LAB_NOT_FOUND is what it does on main, a flop on screen or not: the flop stays on screen until a
// request about it hears LAB_NOT_FOUND (as a turn or a river does). Nothing is computed meanwhile: told to go on with a solve that
// is not live, the service starts nothing. (`failure` is main's, byte for byte.) Here the next request about the flop hears
// LAB_NOT_FOUND. A lab that is closing may answer it otherwise: busy, and the screen locks as it always does (the next test), or
// not at all.
test('a start that found the solve before it still going down: the spot goes with that solve, and what the page says is what to do about it (#601)', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.pick('flop-threads', '2');
  await page.settled();
  const held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  page.$('flop-solve').click();
  await held.reached;
  // (The answer is made; the service has nothing in the place any more: tools/lab-service.js vacate.)
  page.svc.solve = null;
  held.go();
  await page.settled();
  assert.deepEqual([page.controller.state.spot, page.controller.state.error, page.$('flop-panel').hidden], [null, 'LAB_STUCK', true]);
  assert.equal(page.status(), labError('LAB_STUCK'));
  // Said of that start alone: the next flop that is gone is said to be gone.
  page.svc.nodes = 0;
  await stoppedFlop(page);
  assert.equal(page.controller.state.error, null);
  page.svc.solve = null;
  await page.controller.recheck();
  await page.settled();
  assert.deepEqual([page.controller.state.spot, page.controller.state.error], [null, 'FLOP_LOST']);
});

test('a flop that is gone after its first start found another solve still going down: that it is gone is what the page says (#601)', async (t) => {
  const page = await open(t);
  await flopSpot(page);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  page.$('flop-solve').click();
  await page.settled();
  assert.deepEqual([page.controller.state.spot === null, page.controller.state.solve, page.status()], [false, null, labError('LAB_STUCK')]);
  page.svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LAB_NOT_FOUND' };
  page.pick('flop-threads', '2');
  await page.settled();
  assert.deepEqual([page.controller.state.spot, page.controller.state.error], [null, 'FLOP_LOST']);
  assert.equal(page.status(), labError('FLOP_LOST'));
});

test('a class of a flop node closed while something else has its turn: closed as it is pressed, and not open again in another view (#619)', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  await page.controller.select('AA');
  await page.settled();
  assert.equal(page.controller.state.detail, 'AA');
  assert.match(page.view(), /AA 콤보별 전략과 값/);
  const held = page.svc.hold('/api/lab/estimate');
  page.pick('flop-threads', '2');
  await held.reached;
  void page.controller.select('AA');
  assert.equal(page.controller.state.detail, null);
  assert.doesNotMatch(page.view(), /AA 콤보별 전략과 값/, 'on the page too, while its read waits');
  const before = page.svc.sent('/api/lab/node').length;
  void page.controller.setView('ev');
  held.go();
  await page.settled();
  assert.deepEqual([page.controller.state.detail, page.svc.sent('/api/lab/node').slice(before).map(({ body }) => body.detail)], [null, [undefined]]);
});

test('a request about the whole lab or about something else that hears LAB_NOT_FOUND is heard as on main: the flop on screen goes when the next request about it hears so', async (t) => {
  const gone = { ok: false, code: 'LAB_NOT_FOUND' };
  // (What main's `failure` leaves of the spot on screen when the solve is said to be gone.)
  const MAIN_GONE = { spot: 'spot-1', solve: null, error: 'LAB_NOT_FOUND', status: '풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.', panel: false, solvePanel: true, lost: false };
  const KEPT = { spot: 'spot-1', solve: 'solve-1', error: null, status: '', panel: false, solvePanel: false, lost: false };
  // (What is left of it, as a press of "풀기" starts it.)
  const STARTING = { ...MAIN_GONE, error: null, status: '풀이를 시작합니다.' };
  // The routes of a request that names the flop on screen (its spot or its solve).
  const ABOUT_FLOP = ['/api/lab/solve', '/api/lab/estimate', '/api/lab/node', '/api/lab/stop', '/api/lab/spot-ranges', '/api/lab/spot-edit'];
  const LOOK = { method: 'GET', route: '/api/lab/solve', search: 'id=solve-1', body: undefined };
  // (A start takes the place of the page's own solve, which the page still holds: NOTES, round 11.)
  const START = { method: 'POST', route: '/api/lab/solve', search: '', body: { spotId: 'spot-1', replace: 'solve-1' } };
  const ESTIMATE = { method: 'POST', route: '/api/lab/estimate', search: '', body: { spotId: 'spot-1' } };
  // Each way: the route of the request about something else and how it is asked (`ask`), what is done while its answer waits
  // (`meanwhile`) and once it was heard (`then`), how the next request about the flop is made (`trigger`: by itself as the tab
  // comes back, a look at the solve on screen, a press of "풀기", or the spot tab again), what is on screen once it was heard
  // (`leaves`) and as the request about the flop is sent (`seen`, when another than that), and that request.
  const ways = {
    'the gate': { route: '/api/lab/gate', leaves: KEPT, first: LOOK, trigger: 'look', ask: (page) => { page.checkGate(); } },
    'the calculator, heard back on the spot tab': { route: '/api/lab/icm', leaves: KEPT, first: LOOK, trigger: 'itself',
      ask: async (page) => { await page.controller.setMode('icm'); await page.settled(); void page.controller.pfIcm({ stacks: [10, 10], payouts: [100, 0] }); },
      // (Back on the spot tab as it is answered: the change of tab waits behind it, and then looks at the flop.)
      meanwhile: (page) => { const back = page.controller.setMode('spot'); assert.equal(page.controller.state.mode, 'spot'); return back; } },
    'a river spot asked for': { route: '/api/lab/spot', leaves: MAIN_GONE, seen: STARTING, first: START, trigger: 'start', ask: (page) => { page.pick('f-street', 'river'); page.$('spot-form').dispatch('submit'); },
      then: (page) => flopForm(page) },
    // (Making a spot names none, a flop's or not.)
    'a flop spot asked for': { route: '/api/lab/spot', leaves: MAIN_GONE, seen: STARTING, first: START, trigger: 'start', ask: (page) => { page.$('spot-form').dispatch('submit'); } },
    // (On another tab, the spot tab's panels are not shown.)
    'the trainer record': { route: '/api/lab/trainer-history', leaves: { ...MAIN_GONE, panel: true }, seen: MAIN_GONE, first: ESTIMATE, trigger: 'tab',
      ask: async (page) => { await page.controller.setMode('trainer'); void page.controller.loadHistory(); } },
    'a played hand': { route: '/api/lab/hand', leaves: { ...MAIN_GONE, panel: true }, seen: MAIN_GONE, first: ESTIMATE, trigger: 'tab', ask: (page) => { void page.controller.openHand(GAME, 3); } },
  };
  const whole = ({ method, route: at, search, body }) => ({ method, route: at, search, body });
  const triggers = {
    look: (page) => page.poll(),
    start: (page) => { assert.equal(page.$('flop-solve').disabled, false, 'what is left of it is solved by a start'); page.$('flop-solve').click(); },
    tab: (page) => page.controller.setMode('spot'),
  };
  for (const [what, { route, leaves, seen: asSent = leaves, first, trigger, ask, meanwhile = null, then = null }] of Object.entries(ways)) await t.test(what, async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc, controller } = page;
    const { state } = controller;
    const withdrawn = page.withdrawals.length;
    const shot = () => ({ spot: state.spot?.spotId ?? null, solve: state.solve?.solveId ?? null, error: state.error, status: page.status(), panel: page.$('flop-panel').hidden,
      solvePanel: page.$('solve-panel').hidden, lost: page.withdrawals.slice(withdrawn).includes('lost') });
    const asked = svc.sent(route).length;
    svc.refusals[route] = gone;
    const unrelated = svc.hold(route);
    const asking = ask(page);
    await until(() => svc.sent(route).length === asked + 1, `${what}: it is asked`);
    await unrelated.reached;
    const sentAt = svc.requests.findLastIndex((request) => request.route === route);
    assert.equal(Object.hasOwn(svc.refusals, route), false, `${what}: its answer is LAB_NOT_FOUND`);
    const back = meanwhile ? meanwhile(page) : null;
    // The lab closes as that is answered: from here every request about the flop hears that its solve and its spot are gone, and
    // what is on screen as the first of them is sent is kept.
    svc.solve = null;
    const from = svc.requests.length;
    for (const at of ABOUT_FLOP) svc.refusals[at] = gone;
    let seen = null;
    svc.hold((at) => { if (!ABOUT_FLOP.includes(at)) return false; seen = shot(); return true; }).go();
    assert.deepEqual(svc.requests.slice(sentAt + 1, from).map(whole), [], `${what}: nothing else is asked while it is`);
    unrelated.go();
    await asking;
    await page.settled();
    if (back) await back;
    if (then) { then(page); await page.settled(); }
    if (trigger !== 'itself') {
      // Nothing is asked by itself once it was heard: the request about the flop is the one the trigger makes.
      assert.deepEqual(svc.requests.slice(from).map(whole), [], `${what}: nothing asked by itself`);
      assert.deepEqual(shot(), leaves, `${what}: as on main`);
      await triggers[trigger](page);
      await page.settled();
    }
    // From the answer on, one request in all: the flop's own, and as on main until it was sent.
    assert.deepEqual(svc.requests.slice(from).map(whole), [first], `${what}: the one request, about the flop`);
    assert.deepEqual(seen, asSent, `${what}: as on main as it is asked`);
    assert.deepEqual(page.withdrawals.slice(withdrawn).filter((kind) => kind === 'lost'), ['lost'], `${what}: then lost, once`);
    await lostFlop(page, what);
  });
});

// A closing lab may answer the next request about the flop as busy: that is a lock, as it always is. A flop solve the page still
// holds keeps which it is and whether it runs (so that it can still be stopped); what was known of it (its measurements, what it
// takes, its node) comes off. A spot whose solve `failure` let go of comes off. The flop is not lost by it.
test('after a request about the whole lab heard LAB_NOT_FOUND, a request about the flop that hears STUDY_BUSY locks the screen as always', async (t) => {
  const gone = { ok: false, code: 'LAB_NOT_FOUND' };
  const busy = { ok: false, code: 'STUDY_BUSY' };
  const viaGate = async (page) => { page.svc.refusals['/api/lab/gate'] = gone; page.checkGate(); await page.settled(); };
  const lookBusy = async (page) => { page.svc.refusals['/api/lab/solve'] = busy; await page.poll(); };
  const ways = {
    // (The solve is still held: a look at it is what hears it.)
    'with its solve held, stopped': { from: stoppedFlop, heard: viaGate, next: lookBusy, route: '/api/lab/solve',
      kept: { spot: 'spot-1', solve: { solveId: 'solve-1', spotId: 'spot-1', state: 'unseen', runs: false } }, stop: false },
    'with its solve held, running': { from: runningFlop, heard: viaGate, next: lookBusy, route: '/api/lab/solve',
      kept: { spot: 'spot-1', solve: { solveId: 'solve-1', spotId: 'spot-1', state: 'unseen', runs: true } }, stop: true },
    // (main's `failure` let go of it: what it takes is what hears it.)
    'with its solve let go of': { from: stoppedFlop,
      heard: async (page) => { page.svc.refusals['/api/lab/trainer-history'] = gone; await page.controller.setMode('trainer'); await page.controller.loadHistory(); await page.settled(); },
      next: async (page) => { page.svc.refusals['/api/lab/estimate'] = busy; await page.controller.setMode('spot'); await page.settled(); }, route: '/api/lab/estimate',
      kept: { spot: null, solve: null }, stop: false },
  };
  for (const [what, { from, heard, next, kept, route, stop }] of Object.entries(ways)) await t.test(what, async (tt) => {
    const page = await open(tt);
    await from(page);
    assert.match(page.line(), MEASURED, `${what}: measured on screen before`);
    const withdrawn = page.withdrawals.length;
    await heard(page);
    const asked = page.svc.sent(route).length;
    const since = sinceNow(page);
    await next(page);
    assert.equal(page.svc.sent(route).length, asked + 1, `${what}: asked once`);
    assert.equal(Object.hasOwn(page.svc.refusals, route), false, `${what}: and heard busy`);
    const { state } = page.controller;
    assert.deepEqual({ locked: state.locked, error: state.error, spot: state.spot?.spotId ?? null, solve: state.solve, estimate: state.flop.estimate },
      { locked: true, error: 'STUDY_BUSY', ...kept, estimate: null }, what);
    assert.equal(page.withdrawals.slice(withdrawn).includes('lost'), false, `${what}: not lost by it`);
    // (No node and no measurement painted since it was heard, nor on screen now: the solve's line and note included.)
    since.nothing(what);
    assert.equal(!page.$('solve-stop').hidden && !page.$('solve-stop').disabled, stop, `${what}: ${stop ? 'it can still be stopped' : 'nothing to stop'}`);
  });
});

test('once the flop\'s place is back where a spot is made, nothing that happens to the page brings back the spot that was there', async (t) => {
  const steps = {
    'a setting': (page) => page.pick('flop-memory', '0.5'),
    'another tab and back': async (page) => { await page.controller.setMode('trainer'); await page.controller.setMode('spot'); },
    'a cover and back': async (page) => { page.controller.hide(); await page.settled(); page.controller.resume(); },
    'a measurement run that comes and goes': async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); page.svc.locked = null; page.checkGate(); },
  };
  for (const [what, step] of Object.entries(steps)) await t.test(what, async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    page.svc.solve = null;
    await page.poll();
    const asked = page.svc.requests.length;
    await step(page);
    await page.settled();
    assert.deepEqual(page.svc.requests.slice(asked).map(({ route }) => route).filter((route) => route !== '/api/lab/gate'), [], `${what}: nothing is asked of it`);
    assert.deepEqual([page.controller.state.spot, page.controller.state.flop.estimate, page.$('flop-panel').hidden], [null, null, true], what);
  });
});

test('a request to go on with a flop solve that waits to be retried goes with that solve, and is not made while where the solve stands is not known', async (t) => {
  const PF = { id: `pf-${'2'.repeat(24)}`, state: 'running', seats: 2 };
  const thens = {
    'it is gone': async (page) => { page.svc.solve = null; await page.poll(); },
    'a push/fold solve of this page takes its place': async (page) => {
      page.svc.refusals['/api/lab/pushfold-solve'] = { ok: true, pushfold: PF };
      await page.controller.setMode('pushfold');
      await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
      await page.settled();
      await page.controller.setMode('spot');
      await page.settled();
    },
    // Pressed while the page is covered, and again right as it comes back: where the solve stands is asked first.
    'a cover, and it is gone': async (page) => {
      page.controller.hide();
      await page.settled();
      page.svc.solve = null;
      assert.equal(page.$('lab-retry-change').hidden, true, 'not offered while where it stands is not known');
      await page.controller.retryChange();
      const asked = page.svc.requests.length;
      page.controller.resume();
      void page.controller.retryChange();
      void page.controller.more();
      void page.controller.solve();
      await page.settled();
      // (What the page asked as it came back: the gate, and where the solve stands, before anything else.)
      const first = page.svc.requests.slice(asked).find(({ route }) => route !== '/api/lab/gate');
      assert.ok(first && statusRead(first.route, first.body), 'where it stands is asked first');
    },
  };
  // Retried while it may be: the same request, by the solve's id and its new target alone.
  for (const code of ['LAB_BUSY', 'LOCKED']) await t.test(`${code}, retried`, async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc } = page;
    svc.refusals['/api/lab/solve'] = { ok: false, code };
    page.$('solve-more').click();
    await page.settled();
    page.pick('flop-threads', '2');
    await page.settled();
    page.$('lab-retry-change').click();
    await page.settled();
    assert.deepEqual(svc.sent('/api/lab/solve', 'POST').slice(-2).map(({ body }) => body), [{ spotId: 'spot-1', solveId: 'solve-1', iterations: 400 }, { spotId: 'spot-1', solveId: 'solve-1', iterations: 400 }]);
    assert.equal(page.controller.state.solve.solveId, 'solve-1', 'that solve goes on');
  });
  for (const code of ['LAB_BUSY', 'LOCKED']) for (const [then, step] of Object.entries(thens)) await t.test(`${code}, ${then}`, async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc } = page;
    svc.refusals['/api/lab/solve'] = { ok: false, code };
    page.$('solve-more').click();
    await page.settled();
    assert.equal(page.$('lab-retry-change').hidden, false, 'it waits to be retried');
    const solves = svc.sent('/api/lab/solve', 'POST').length;
    await step(page);
    assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves, 'it is not made');
    await lostFlop(page, then, then.includes('push/fold') ? { notice: false, pushFold: true } : {});
  });
  // Pressed while it may be, and covered before its turn comes: in its turn where the solve stands is not known, and it is not made.
  await t.test('pressed, and covered before its turn', async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc } = page;
    svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
    page.$('solve-more').click();
    await page.settled();
    const solves = svc.sent('/api/lab/solve', 'POST').length;
    const ahead = svc.hold('/api/lab/gate', { answered: false });
    page.checkGate();
    await ahead.reached;
    page.$('lab-retry-change').click();
    page.controller.hide();
    ahead.go();
    await page.settled();
    assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves, 'not made while where it stands is not known');
  });
  await t.test('a cover, and it is there', async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc } = page;
    svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
    page.$('solve-more').click();
    await page.settled();
    const solves = svc.sent('/api/lab/solve', 'POST').length;
    page.controller.hide();
    await page.settled();
    assert.equal(page.$('lab-retry-change').hidden, true, 'not offered while where it stands is not known');
    page.controller.resume();
    await page.settled();
    // Once where it stands is known it is offered again, and made.
    assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves);
    assert.equal(page.$('lab-retry-change').hidden, false);
    page.$('lab-retry-change').click();
    await page.settled();
    assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves + 1);
    assert.equal(page.controller.state.solve.solveId, 'solve-1', 'that solve, going on');
  });
});

test('a flop solve that failed while a request to go on with it waited to be retried is not asked to go on, however that is pressed', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  const { svc, controller } = page;
  svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
  page.$('solve-more').click();
  await page.settled();
  assert.equal(page.$('lab-retry-change').hidden, false, 'it waits to be retried');
  svc.failed = true;
  await page.poll();
  assert.equal(controller.state.solve.state, 'failed');
  assert.equal(page.$('lab-retry-change').hidden, true, 'it is not offered any more');
  const solves = svc.sent('/api/lab/solve', 'POST').length;
  page.$('lab-retry-change').click();
  await controller.retryChange();
  await controller.more();
  await page.settled();
  assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves, 'nothing is asked of it');
});

test('a flop solve is started only as what it takes with the settings as they are says, and the start is never one to go on', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  const { svc, controller } = page;
  // What it takes with other settings is not known yet: nothing is started, nor made ready to be (nothing is under way).
  const ahead = svc.hold('/api/lab/estimate', { answered: false });
  page.pick('flop-threads', '2');
  await ahead.reached;
  const solves = svc.sent('/api/lab/solve', 'POST').length;
  void controller.solve();
  assert.equal(controller.state.busy, false, 'nothing is under way');
  ahead.go();
  await page.settled();
  assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves, 'nothing was asked for');
  // Known to fit: a start with the settings as they are, in the place of the page's own solve.
  await controller.solve();
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-1', threads: 2, replace: 'solve-1' });
  assert.equal(controller.state.solve.solveId, 'solve-2', 'another solve');
});

test('a flop solve or spot that is lost takes with it what the page held of that solve, and nothing else', async (t) => {
  const gone = { ok: false, code: 'LAB_NOT_FOUND' };
  // The page's river solve stands; a flop spot is made, and is lost before it was solved.
  await t.test('a river solve of the page\'s is still its own', async (tt) => {
    const page = await open(tt);
    await riverThenFlopForm(page);
    const { svc } = page;
    page.$('spot-form').dispatch('submit');
    await page.settled();
    svc.refusals['/api/lab/estimate'] = gone;
    page.pick('flop-threads', '2');
    await page.settled();
    assert.equal(page.status(), labError('FLOP_LOST'));
    page.pick('f-street', 'river');
    page.$('spot-form').dispatch('submit');
    await page.settled();
    assert.deepEqual(svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-3', replace: 'solve-1' }, 'its own solve is the one whose place it takes');
  });
  await t.test('the flop solve that is lost is not named again', async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc } = page;
    svc.solve = null;
    await page.poll();
    svc.refusals = {};
    page.$('spot-form').dispatch('submit');
    await page.settled();
    page.$('flop-solve').click();
    await page.settled();
    assert.deepEqual(svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-2' });
  });
  // A push/fold start was told that the flop solve was in the way: once that one is lost, that is not said or offered any more.
  for (const [what, named, stays] of [['that solve', 'solve-1', false], ['another', `flop-${'3'.repeat(24)}`, true]]) await t.test(`a push/fold notice that names ${what}`, async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc, controller } = page;
    svc.refusals['/api/lab/pushfold-solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: named, spotId: 'spot-1', street: 'flop' } };
    await controller.setMode('pushfold');
    await controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
    await page.settled();
    assert.deepEqual([controller.state.pf.occupied?.id, controller.state.pf.error], [named, 'LAB_OCCUPIED']);
    await controller.setMode('spot');
    await page.settled();
    svc.solve = null;
    await page.poll();
    assert.equal(page.status(), labError('FLOP_LOST'));
    await controller.setMode('pushfold');
    await page.settled();
    assert.equal(controller.state.pf.occupied?.id ?? null, stays ? named : null, what);
    assert.equal([...page.$('lab-view').querySelectorAll('button')].some((node) => node.textContent === '그 풀이를 닫고 풀기'), stays, what);
  });
});

test('what of a flop solve is lost is taken off the screen at once, whatever the paint after it does', async (t) => {
  const OTHER = { solveId: `flop-${'1'.repeat(24)}`, spotId: 'spot-other', street: 'flop' };
  // Each control on screen as it is lost: a request to retry, the notice of another solve, a read to retry.
  const shown = {
    'a request to retry': [async (page) => { page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' }; page.$('solve-more').click(); await page.settled(); }, ['solve-panel', 'lab-retry-change']],
    'the notice of another solve': [async (page) => { page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: OTHER }; page.$('solve-more').click(); await page.settled(); },
      ['solve-panel', 'occupied']],
    'a read to retry': [async (page) => { page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' }; page.after('체크'); await page.settled(); }, ['solve-panel', 'lab-retry']],
  };
  for (const [what, [show, visible]] of Object.entries(shown)) await t.test(what, async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    await show(page);
    assert.deepEqual(visible.map((id) => page.$(id).hidden), visible.map(() => false), `${what}: on screen`);
    // (No paint gets as far as any of them: the first of them is where it fails.)
    const boxes = ['solve-panel', 'occupied', 'lab-retry', 'lab-retry-change'].map((id) => page.$(id));
    const mend = page.breakPaint('lab-retry');
    page.svc.solve = null;
    await page.poll();
    assert.deepEqual(boxes.map((box) => box.hidden), [true, true, true, true], what);
    mend();
    await page.settled();
    await lostFlop(page, `${what}, after a paint that failed`);
  });
});

// A turn's or river's solve is not a flop's: what it asks and what it does with a solve heard to be gone are as they always were.
const RIVER_HEARD = {
  'a look while it runs': async (page) => { page.$('solve-more').click(); await page.settled(); page.svc.solve = null; await page.poll(); },
  'a read of a node': async (page) => { page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_NOT_FOUND' }; page.after('체크'); await page.settled(); },
  'going on with it': async (page) => { page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_NOT_FOUND' }; page.$('solve-more').click(); await page.settled(); },
  'a river spot asked for': async (page) => { page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_NOT_FOUND' }; page.$('spot-form').dispatch('submit'); await page.settled(); },
  'a stop while it runs': async (page) => {
    page.$('solve-more').click();
    await page.settled();
    const stops = page.svc.sent('/api/lab/stop').length;
    const { solveId } = page.svc.solve;
    page.svc.refusals['/api/lab/stop'] = { ok: false, code: 'LAB_NOT_FOUND' };
    page.$('solve-stop').click();
    await page.settled();
    assert.deepEqual(page.svc.sent('/api/lab/stop').slice(stops).map(({ body }) => body), [{ solveId }], 'one stop, of this solve');
    assert.equal(Object.hasOwn(page.svc.refusals, '/api/lab/stop'), false, 'heard LAB_NOT_FOUND');
  },
  // (What waits to be retried keeps its notice: that the solve is gone is said in another slot.)
  'going on, refused, then a read hears it gone': async (page) => {
    page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
    page.$('solve-more').click();
    await page.settled();
    page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_NOT_FOUND' };
    page.after('체크');
    await page.settled();
  },
};
async function riverStands(page) {
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
}
const riverShot = (page) => {
  const { state } = page.controller;
  return { spot: state.spot?.spotId ?? null, solve: state.solve, error: state.error, readError: state.readError, progressError: state.progressError, retry: state.retry === null ? null : state.retry.valid(),
    stalled: state.stalled, starting: state.starting, status: page.status(), line: page.line(), panel: page.$('solve-panel').hidden, more: page.$('solve-more').hidden, live: page.live().length };
};
test('a river solve heard to be gone is what it always was', async (t) => {
  const shots = {};
  for (const [what, heard] of Object.entries(RIVER_HEARD)) await t.test(what, async (tt) => {
    const page = await open(tt);
    await riverStands(page);
    await heard(page);
    shots[what] = riverShot(page);
  });
  assert.deepEqual(shots, RIVER_GONE);
});
test('a river solve is asked for, told to go on and retried with what it always was', async (t) => {
  const page = await open(t);
  await riverStands(page);
  const { svc, controller } = page;
  svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
  page.$('solve-more').click();
  await page.settled();
  await controller.retryChange();
  await page.settled();
  svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
  page.$('spot-form').dispatch('submit');
  await page.settled();
  await controller.retryChange();
  await page.settled();
  svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'solve-other', spotId: 'spot-9', street: 'river' } };
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.$('occupied-replace').click();
  await page.settled();
  // (As they are written, their fields in that order.)
  assert.deepEqual(svc.sent('/api/lab/solve', 'POST').map(({ body }) => JSON.stringify(body)), RIVER_ASKED.map((body) => JSON.stringify(body)));
});
// (What main's page did, scenario by scenario: the same scenarios against its lab.js gave these, NOTES §17.)
const RIVER_GONE = {
  'a look while it runs': { spot: 'spot-1', solve: null, error: 'LAB_NOT_FOUND', readError: null, progressError: null, retry: null, stalled: false, starting: false, status: '풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.', line: '', panel: true, more: true, live: 0 },
  'a read of a node': { spot: 'spot-1', solve: null, error: 'LAB_NOT_FOUND', readError: null, progressError: null, retry: null, stalled: false, starting: false, status: '풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.', line: '', panel: true, more: true, live: 0 },
  'going on with it': { spot: 'spot-1', solve: null, error: 'LAB_NOT_FOUND', readError: null, progressError: null, retry: null, stalled: false, starting: false, status: '풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.', line: '', panel: true, more: true, live: 0 },
  'a river spot asked for': { spot: 'spot-1', solve: null, error: 'LAB_NOT_FOUND', readError: null, progressError: null, retry: null, stalled: false, starting: false, status: '풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.', line: '', panel: true, more: true, live: 0 },
  'a stop while it runs': { spot: 'spot-1', solve: null, error: 'LAB_NOT_FOUND', readError: null, progressError: null, retry: null, stalled: false, starting: false, status: '풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.', line: '', panel: true, more: true, live: 0 },
  'going on, refused, then a read hears it gone': { spot: 'spot-1', solve: null, error: 'LAB_BUSY', readError: 'LAB_NOT_FOUND', progressError: null, retry: true, stalled: false, starting: false, status: '요청이 밀려 있습니다. 잠시 뒤 다시 시도해 주세요. 풀이가 만료되었습니다. 스팟을 다시 만들어 주세요.', line: '', panel: true, more: true, live: 0 },
};
const RIVER_ASKED = [
  { spotId: 'spot-1' },
  { spotId: 'spot-1', iterations: 400, replace: 'solve-1' },
  { spotId: 'spot-1', iterations: 400, replace: 'solve-1' },
  { spotId: 'spot-2', replace: 'solve-1' },
  { spotId: 'spot-2', replace: 'solve-1' },
  { spotId: 'spot-3', replace: 'solve-2' },
  { spotId: 'spot-3', replace: 'solve-other' },
];

test('a flop solve let go of while a measurement run had the page locked: as the run is over, the flop\'s place is back where a spot is made', async (t) => {
  const cases = ['done', 'running', 'done, a request to go on that waited to be retried'];
  for (const state of cases) await t.test(state, async (tt) => {
    const page = await open(tt);
    if (state.startsWith('done')) await stoppedFlop(page); else await runningFlop(page);
    const { svc } = page;
    if (state !== 'done' && state !== 'running') {
      svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
      page.$('solve-more').click();
      await page.settled();
      assert.ok(page.controller.state.retry, 'a request to go on waits to be retried');
    }
    svc.locked = 'GRID_LOCKED';
    page.checkGate();
    await page.settled();
    assert.deepEqual([page.controller.state.locked, page.controller.state.retry], [true, null]);
    // The run stayed open for a quarter of an hour, and is over: the look at the solve is answered before the gate is asked.
    svc.solve = null;
    svc.locked = null;
    const estimates = svc.sent('/api/lab/estimate').length;
    await page.poll();
    // Until the page is unlocked it says only that the solve went, and that the spot is to be made again.
    assert.equal(page.controller.state.locked, true);
    assert.equal(page.view(), `${labError('FLOP_LOST')}지금 다시 확인`);
    page.checkGate();
    await page.settled();
    assert.equal(page.controller.state.locked, false);
    assert.equal(svc.sent('/api/lab/estimate').length, estimates, 'nothing is asked of it');
    await lostFlop(page, state);
  });
});

/** That a flop spot on screen cannot be solved: no way to start it is offered or does anything, and nothing says otherwise. */
async function notSolvable(page, what) {
  const { svc } = page;
  assert.equal(page.$('flop-solve').disabled, true, `${what}: "풀기" is off`);
  assert.equal(page.$('occupied-replace').disabled || page.$('occupied').hidden, true, `${what}: so is taking another's place`);
  assert.equal(page.$('lab-retry-change').hidden, true, `${what}: no start waits to be retried`);
  assert.equal(page.view().includes(LAB_FLOP_UNSOLVED_KO), false, `${what}: no word of solving it`);
  const solves = svc.sent('/api/lab/solve', 'POST').length;
  page.$('flop-solve').click();
  page.$('occupied-replace').click();
  await page.controller.solve();
  await page.controller.retryChange();
  await page.settled();
  assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves, `${what}: no solve is asked for`);
}

test('a flop spot is solved only once what solving it takes with the settings as they are is known to fit; a refusal of that says why, with a way to ask again', async (t) => {
  const page = await open(t);
  const { svc } = page;
  await flopSpot(page);
  svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LOCKED' };
  page.pick('flop-threads', '2');
  await page.settled();
  assert.equal(page.controller.state.flop.estimate, null);
  await notSolvable(page, 'not knowing what it takes');
  assert.ok(page.estimate().includes(labError('LOCKED')), 'why it is not known');
  assert.match(page.estimate(), /"다시 계산"/);
  const again = page.$('flop-estimate-again');
  assert.ok(again, 'a button to ask again');
  assert.deepEqual([again.hidden, again.disabled], [false, false]);
  const estimates = svc.sent('/api/lab/estimate').length;
  again.click();
  await page.settled();
  assert.equal(svc.sent('/api/lab/estimate').length, estimates + 1);
  assert.deepEqual([page.$('flop-solve').disabled, again.hidden], [false, true]);
  const solves = svc.sent('/api/lab/solve', 'POST').length;
  page.$('flop-solve').click();
  await page.settled();
  assert.equal(svc.sent('/api/lab/solve', 'POST').length, solves + 1);
  // Settings that do not fit.
  const other = await open(t);
  await flopSpot(other);
  other.svc.estimate = { ...ESTIMATE, fits: false };
  other.pick('flop-memory', '0.4');
  await other.settled();
  assert.ok(other.controller.state.flop.estimate);
  await notSolvable(other, 'not fitting');
});

test('every way to start a flop solve asks the same: the button that takes another solve\'s place, and a start that waits to be retried', async (t) => {
  const OTHER = { solveId: `flop-${'1'.repeat(24)}`, spotId: 'spot-other', street: 'flop' };
  await t.test('taking another solve\'s place', async (tt) => {
    const page = await open(tt);
    await flopSpot(page);
    const { svc } = page;
    svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: OTHER };
    page.$('flop-solve').click();
    await page.settled();
    assert.deepEqual([page.$('occupied').hidden, page.$('occupied-replace').disabled], [false, false], 'it fits');
    // Settings that do not fit.
    svc.estimate = { ...ESTIMATE, fits: false };
    page.pick('flop-memory', '0.4');
    await page.settled();
    await notSolvable(page, 'settings that do not fit');
    assert.equal(page.$('occupied').hidden, false);
  });
  await t.test('a start that waits to be retried', async (tt) => {
    const page = await open(tt);
    await flopSpot(page);
    const { svc } = page;
    svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
    page.$('flop-solve').click();
    await page.settled();
    assert.equal(page.$('lab-retry-change').hidden, false);
    // With settings that do not fit it is not retried, and with those that do it is again.
    svc.estimate = { ...ESTIMATE, fits: false };
    page.pick('flop-memory', '0.4');
    await page.settled();
    assert.deepEqual([page.$('lab-retry-change').hidden, Boolean(page.controller.state.retry), page.$('flop-solve').disabled], [true, true, true], 'it waits, and is not offered');
    svc.estimate = ESTIMATE;
    page.pick('flop-memory', '');
    await page.settled();
    assert.equal(page.$('lab-retry-change').hidden, false);
    // Its editor hears that the spot is gone: the start that waited goes with it.
    svc.refusals['/api/lab/spot-ranges'] = { ok: false, code: 'LAB_NOT_FOUND' };
    page.controller.openEditor();
    await page.settled();
    await lostFlop(page, 'a spot that is gone');
  });
});

test('a look at a flop solve that is due waits for its turn: nothing that ends before it puts it off', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.svc.failed = true;
  const estimate = page.svc.hold('/api/lab/estimate');
  page.pick('flop-threads', '2');
  await estimate.reached;
  await page.poll({ wait: false });
  estimate.go();
  await page.settled();
  assert.equal(page.line(), '풀이가 실패했습니다.');
  assert.doesNotMatch(page.view(), NODE);
});

test('a flop solve told to go on just as a measurement run opens can be stopped: whether it runs is not known', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  assert.equal(page.$('solve-stop').hidden, true);
  // It goes on, and that is not said.
  const held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
  page.$('solve-more').click();
  await held.reached;
  page.svc.locked = 'GRID_LOCKED';
  page.svc.answerWith = { ok: false, code: 'GRID_LOCKED' };
  held.go();
  await page.settled();
  for (let k = 0; k < 2; k += 1) {
    assert.deepEqual([page.line(), page.$('solve-stop').hidden, page.$('solve-stop').disabled], [LAB_FLOP_LOCKED_KO, false, false]);
    await page.poll();
  }
  page.$('solve-stop').click();
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/stop').length, 1);
  // Once the run is over it says how it stands, and that is what counts.
  page.svc.locked = null;
  page.checkGate();
  await page.settled();
  assert.equal(page.$('solve-stop').hidden, page.svc.solve.state !== 'running');
});

test('a flop solve found at another iteration: the node that was read before is off the screen before the new one is asked for', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.svc.at(80, 'done');
  const held = page.svc.hold('/api/lab/node');
  await page.poll({ wait: false });
  await held.reached;
  await turnOver();
  assert.doesNotMatch(page.view(), NODE);
  assert.match(page.line(), /반복 80/);
  held.go();
  await page.settled();
  assert.match(page.view(), /팟 80002BB/);
});

test('a flop solve that was stopped is shown as the answer says it stands, before anything else is asked', async (t) => {
  const page = await open(t);
  await runningFlop(page);
  const { svc } = page;
  // It went on to the end of the iteration it was in, and was measured there.
  svc.at(41, 'running');
  const node = svc.hold('/api/lab/node');
  const looks = svc.sent('/api/lab/solve', 'GET').length;
  const held = svc.hold('/api/lab/stop');
  page.$('solve-stop').click();
  await held.reached;
  await turnOver();
  assert.match(page.line(), /멈추는 중/);
  const since = sinceNow(page);
  held.go();
  // (Said before the node is waited for: a page that waits for its next look would keep this test waiting with it.)
  for (let k = 0; k < 5; k += 1) await turnOver();
  assert.match(page.line(), /중지함 · 반복 41 · 균형까지 팟의 0\.41%/);
  assert.equal(svc.sent('/api/lab/solve', 'GET').length, looks);
  assert.deepEqual(since.line().filter((text) => /반복 40/.test(text)), []);
  await node.reached;
  node.go();
  await page.settled();
  assert.match(page.view(), /팟 41001BB/);
  assert.equal(page.live().length, 1);
});

test('a node of a flop solve refused because the solve moved on: what is known of the solve goes with it, whoever asked for the node', async (t) => {
  for (const code of ['LAB_STALE', 'LAB_NOT_READY']) for (const superseded of [true, false]) await t.test(`${code}, ${superseded ? 'another node was picked since' : 'the node wanted'}`, async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const { svc } = page;
    const held = svc.hold('/api/lab/node', { answered: false });
    page.after('체크');
    await held.reached;
    await turnOver();
    // Another window went on with it.
    if (code === 'LAB_STALE') svc.at(80, 'done'); else { svc.at(60, 'running'); svc.refusals['/api/lab/node'] = { ok: false, code }; }
    if (superseded) page.controller.go([], []);
    const since = sinceNow(page);
    const look = svc.hold(statusRead);
    held.go();
    await look.reached;
    await turnOver();
    since.nothing('refused');
    look.go();
    await page.settled();
    assert.match(page.line(), code === 'LAB_STALE' ? /반복 80 · 균형까지 팟의 0\.80%/ : /푸는 중 · 반복 60/);
    if (code === 'LAB_STALE') assert.match(page.view(), /팟 80\d{3}BB/);
    assert.equal(page.live().length, 1);
  });
});

test('a flop solve that stands at the same iteration for another reason: that is said, and its node stays', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.svc.at(40, 'done', { stopped: 'deadline', target: 140 });
  await page.poll();
  assert.match(page.line(), /시간 한도 · 반복 40/);
  assert.match(page.view(), /팟 40001BB/);
  assert.equal(page.svc.nodes, 1);
});

test('a stopped flop solve that failed since: nothing of it is drawn again, whichever way its node comes back', async (t) => {
  for (const [what, leave, comeBack] of [
    ['the other view', (page) => page.press('상대 레인지'), null],
    ['out of view and back', (page) => page.hide(), (page) => page.back()],
    ['covered and lifted', (page) => page.endMinute(), (page) => page.checkGate()],
    ['another tab and back', (page) => page.$('tab-mine').click(), (page) => page.$('tab-spot').click()],
    ['the trainer and back', (page) => page.$('tab-trainer').click(), (page) => page.$('tab-spot').click()],
    ['the push/fold tab and back', (page) => page.$('tab-pushfold').click(), (page) => page.$('tab-spot').click()],
  ]) {
    await t.test(what, async (tt) => {
      const page = await open(tt);
      await stoppedFlop(page);
      const at = page.views.length;
      page.svc.failed = true;
      leave(page);
      const drawn = () => page.views.slice(at).filter((text) => NODE.test(text));
      assert.deepEqual(drawn(), [], 'at once');
      await page.settled();
      if (comeBack) { comeBack(page); assert.deepEqual(drawn(), [], 'as it comes back'); await page.settled(); }
      assert.deepEqual(drawn(), []);
      assert.doesNotMatch(page.view(), NODE);
      assert.equal(page.line(), '풀이가 실패했습니다.');
      assert.equal(page.$('solve-note').textContent, '');
      assert.equal(page.live().length, 0, 'it is not asked about any more');
      // It may be solved again.
      assert.deepEqual([page.$('flop-solve').hidden, page.$('flop-solve').textContent, page.$('flop-solve').disabled], [false, '풀기', false]);
    });
  }
  await t.test('left alone: the next look at it finds out', async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const painted = page.views.length;
    await page.poll();
    assert.equal(page.views.length, painted, 'a look that brings nothing new does not draw the page again');
    page.svc.failed = true;
    await page.poll();
    assert.doesNotMatch(page.view(), NODE);
    assert.equal(page.line(), '풀이가 실패했습니다.');
  });
});

test('a paint that fails leaves nothing of a flop on the screen, whatever the page went on to; the next one that does not shows how it stands', async (t) => {
  const river = (page) => { page.pick('f-street', 'river'); page.$('spot-form').dispatch('submit'); };
  const steps = {
    'a river spot takes its place': [stoppedFlop, river, /중지함|풀이 중|푸는 중|준비/],
    'a river spot takes its place, and the page is covered': [stoppedFlop, async (page) => { river(page); await page.settled(); page.endMinute(); }, null],
    'the solve failed': [stoppedFlop, (page) => { page.svc.failed = true; return page.poll(); }, /풀이가 실패했습니다/],
    'the solve is gone': [stoppedFlop, (page) => { page.svc.solve = null; return page.poll(); }, null],
    'the solve moved on': [stoppedFlop, (page) => { page.svc.at(80, 'done'); page.after('체크'); }, /반복 80/],
    'another view': [stoppedFlop, (page) => { page.controller.setView('opponent'); }, /반복 40/],
    'another flop spot': [stoppedFlop, (page) => page.$('spot-form').dispatch('submit'), null],
    'other settings': [flopSpot, (page) => page.pick('flop-threads', '2'), null],
  };
  for (const [what, [from, step, line]] of Object.entries(steps)) await t.test(what, async (tt) => {
    const page = await open(tt);
    await from(page);
    const mend = page.breakPaint();
    await step(page);
    await page.settled();
    assert.doesNotMatch(page.view(), NODE);
    assert.doesNotMatch(`${page.line()}${page.$('solve-note').textContent}`, MEASURED);
    assert.equal(page.estimate(), '');
    mend();
    await page.settled();
    if (line) assert.match(page.line(), line);
  });
});

test('a paint that failed is made good by the next look at the solve, though that brings nothing new', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  const mend = page.breakPaint();
  page.controller.repaint();
  assert.doesNotMatch(`${page.view()}${page.line()}`, NODE);
  mend({ paint: false });
  assert.doesNotMatch(page.line(), MEASURED);
  await page.poll();
  assert.match(page.line(), /중지함 · 반복 40/);
  assert.match(page.view(), NODE);
  // (And the look after that one, which finds it as it is drawn, draws nothing.)
  const painted = page.views.length;
  await page.poll();
  assert.equal(page.views.length, painted);
});

test('a flop solve the page gave up asking about: what was known of it goes, and nothing but the way to look again is left', async (t) => {
  const refused = async (page, times) => { for (let k = 0; k < times; k += 1) { page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'CONNECTION' }; await page.poll(); } };
  const nothing = (page, what) => {
    assert.doesNotMatch(page.view(), NODE, what);
    assert.doesNotMatch(`${page.line()}${page.$('solve-note').textContent}`, MEASURED, what);
    assert.equal(page.estimate(), '', what);
    assert.deepEqual([page.controller.state.node, page.controller.state.flop.estimate, page.$('solve-recheck').hidden, page.live().length], [null, null, false, 0], what);
    assert.match(page.view(), /진행 상태 다시 보기/, what);
  };
  const ways = {
    'one that stands': [stoppedFlop, (page) => refused(page, 5), '연결'],
    'one that runs': [runningFlop, (page) => refused(page, 5), '연결'],
    // (Its node is said to be of an earlier iteration time after time.)
    'one that is always further than its node': [stoppedFlop, async (page) => { page.svc.refusals = new Proxy({ '/api/lab/node': { ok: false, code: 'LAB_STALE' } }, { deleteProperty: () => true }); page.after('체크'); await page.settled(); }, null],
  };
  for (const [what, [from, giveUp, notice]] of Object.entries(ways)) for (const then of ['it is there', 'another took its place']) await t.test(`${what}, ${then}`, async (tt) => {
    const page = await open(tt);
    await from(page);
    await giveUp(page);
    assert.equal(page.controller.state.stalled, true);
    nothing(page, 'given up');
    if (notice) assert.match(page.status(), new RegExp(notice), 'why is said');
    if (then === 'another took its place') page.svc.solve = null; // (what the service says of the one the page asks about)
    // The minute is renewed by every check of the gate: that shows nothing of it again, and asks nothing.
    const asked = page.svc.requests.length;
    for (let k = 0; k < 3; k += 1) { page.checkGate(); await page.settled(); page.controller.repaint(); nothing(page, `check ${k + 1}`); }
    assert.deepEqual(page.svc.requests.slice(asked).map(({ route }) => route).filter((route) => route !== '/api/lab/gate'), []);
    page.svc.refusals = {};
    page.$('solve-recheck').click();
    await page.settled();
    assert.equal(page.$('solve-recheck').hidden, true);
    if (then === 'it is there') { assert.match(page.line(), /반복 40/); if (from === stoppedFlop) assert.match(page.view(), NODE); assert.equal(page.live().length, 1); } else { assert.doesNotMatch(page.view(), NODE); assert.deepEqual([page.controller.state.spot, page.controller.state.solve, page.controller.state.error], [null, null, 'FLOP_LOST']); }
  });
});

test('another view and back while the other one is still on its way: that answer is not drawn, and the view is read again', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  const other = page.svc.hold('/api/lab/node');
  page.controller.setView('opponent');
  await other.reached;
  await turnOver();
  assert.equal(page.controller.state.node, null);
  const at = page.views.length;
  page.controller.setView('strategy');
  other.go();
  await page.settled();
  assert.deepEqual(page.views.slice(at).filter((text) => /팟 40002BB/.test(text)), []);
  assert.match(page.view(), /팟 40003BB/);
});

test('a node of a flop solve still on its way when its place on screen is left, and comes back, is not drawn; one that says the solve failed takes everything off', async (t) => {
  const crossings = [
    ['another view and back', [(page) => { page.controller.setView('opponent'); }, (page) => { page.controller.setView('strategy'); }]],
    ['another tab and back', [(page) => page.$('tab-mine').click(), (page) => page.$('tab-spot').click()]],
    ['out of view and back', [(page) => page.hide(), (page) => page.back()]],
    ['the push/fold tab and back', [(page) => page.$('tab-pushfold').click(), (page) => page.$('tab-spot').click()]],
    ['covered, and the gate says open', [(page) => page.endMinute(), (page) => page.checkGate()]],
  ];
  for (const [what, moves] of crossings) {
    for (const failure of ['before the answer', 'after the answer', 'never']) {
      await t.test(`${what}, failed ${failure}`, async (tt) => {
        const page = await open(tt);
        await stoppedFlop(page);
        const held = page.svc.hold('/api/lab/node', { answered: failure !== 'before the answer' });
        page.after('체크');
        await held.reached;
        await turnOver();
        const at = page.views.length;
        if (failure !== 'never') page.svc.failed = true;
        for (const move of moves) move(page);
        // (Its pot would say 40002: the second node asked for.)
        const drawn = () => page.views.slice(at).filter((text) => (failure === 'never' ? /팟 4000[12]BB/ : NODE).test(text));
        assert.deepEqual(drawn(), []);
        held.go();
        await page.settled();
        assert.deepEqual(drawn(), []);
        if (failure === 'never') {
          assert.match(page.view(), /팟 40003BB/);
          assert.deepEqual(page.svc.sent('/api/lab/node').at(-1).body.path, [0], 'the node wanted last is the one that comes back');
        } else {
          assert.doesNotMatch(page.view(), NODE);
          assert.equal(page.line(), '풀이가 실패했습니다.');
        }
      });
    }
  }
  await t.test('an answer nobody waits for any more says the solve failed: the node that is there, of either view, goes', async (tt) => {
    const page = await open(tt);
    await stoppedFlop(page);
    const held = page.svc.hold('/api/lab/node', { answered: false });
    page.after('체크');
    await held.reached;
    // Superseded: another node was asked for since. The first answer is about the solve all the same.
    page.controller.go([], []);
    page.svc.failed = true;
    const asked = page.svc.sent('/api/lab/node').length;
    held.go();
    await page.settled();
    assert.equal(page.line(), '풀이가 실패했습니다.');
    assert.doesNotMatch(page.view(), NODE);
    assert.equal(page.controller.state.node, null);
    assert.equal(page.svc.sent('/api/lab/node').length, asked, 'and nothing more is asked of it');
  });
});

test('a flop solve another tab went on with, and that ended, between two looks: the old node is not drawn again', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.after('체크');
  await page.settled();
  assert.match(page.view(), /팟 40002BB/);
  page.svc.at(80, 'done');
  const at = page.views.length;
  await page.poll();
  assert.deepEqual(page.views.slice(at).filter((text) => /팟 4000/.test(text)), []);
  assert.match(page.view(), /팟 80003BB/);
  assert.deepEqual([page.svc.sent('/api/lab/node').at(-1).body.path, page.svc.sent('/api/lab/node').at(-1).body.revision], [[0], 80]);
  // Going on again, somewhere else: its node goes while it runs.
  page.svc.at(90, 'running');
  await page.poll();
  assert.doesNotMatch(page.view(), /BB 차례/);
  assert.equal(page.live()[0].ms, 1000);
});

test('the other view of a flop node, and the combos of a class, are read as they are asked for', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  page.controller.select('AA');
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/node').at(-1).body.detail, 'AA');
  const at = page.views.length;
  page.press('상대 레인지');
  assert.deepEqual(page.views.slice(at).filter((text) => NODE.test(text)), [], 'the strategy that was there is off at once');
  await page.settled();
  assert.deepEqual([page.svc.sent('/api/lab/node').length, page.svc.sent('/api/lab/node').at(-1).body.detail], [3, undefined]);
  assert.match(page.view(), /그 패가 상대 레인지에서 차지하는 비율/);
});

test('the flop belongs to the spot tab: the trainer asks nothing of it, and a played hand is not solved with its trees', async (t) => {
  const page = await open(t, { search: `?game=${GAME}&hand=3` });
  await page.settled();
  const trees = () => page.svc.sent('/api/lab/hand-spot').map((request) => request.body.tree);
  const pick = async () => { page.$('hand-panel').querySelectorAll('button')[0].click(); await page.settled(); };
  await pick();
  page.pick('f-street', 'flop');
  page.pick('f-tree', 'minimal');
  await pick();
  page.pick('f-tree', 'custom');
  await pick();
  page.pick('f-tree', 'big');
  await pick();
  assert.deepEqual(trees(), ['light', 'standard', 'standard', 'big']);

  page.$('tab-trainer').click();
  await page.settled();
  assert.deepEqual([page.$('f-street-note').hidden, page.$('f-street-note').textContent, page.$('spot-submit').disabled], [false, LAB_FLOP_STREET_NOTE_KO, true]);
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/spot').length, 0);
  page.pick('f-street', 'river');
  assert.deepEqual([page.$('f-street-note').hidden, page.$('spot-submit').disabled], [true, false]);

  page.$('tab-spot').click();
  await stoppedFlop(page);
  page.$('tab-trainer').click();
  await page.settled();
  assert.ok(page.view().includes(LAB_FLOP_NO_TRAINER_KO));
  assert.deepEqual([page.$('flop-panel').hidden, page.$('solve-more').hidden], [true, true]);
  assert.equal(page.svc.sent('/api/lab/deal').length, 0);
  assert.equal(page.svc.nodes, 1, 'nothing is read for a tab that does not show it');
});

test('the large-field tab shows nothing of a flop solve and asks nothing of it; back on the spot tab it is asked about again', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  const asked = page.svc.requests.length;
  await page.controller.setMode('fieldIcm');
  await page.settled();
  assert.deepEqual([page.$('solve-panel').hidden, page.$('flop-panel').hidden], [true, true], 'nothing of it on the large-field tab');
  assert.doesNotMatch(page.view(), NODE);
  assert.deepEqual(page.svc.requests.slice(asked).map(({ route }) => route).filter((route) => route !== '/api/lab/gate'), [], 'nothing asked of it');
  page.$('tab-spot').click();
  await page.settled();
  assert.ok(page.svc.requests.slice(asked).some(({ route, body }) => statusRead(route, body)), 'asked about again on its own tab');
  assert.match(page.line(), /중지함 · 반복 40/);
  assert.equal(page.$('solve-panel').hidden, false);
});

test('#498 the preflop tab shows nothing of a flop solve and asks nothing of it', async (t) => {
  const page = await open(t);
  await stoppedFlop(page);
  const asked = page.svc.requests.length;
  await page.controller.setMode('preflop');
  await page.settled();
  assert.deepEqual([page.$('solve-panel').hidden, page.$('flop-panel').hidden], [true, true], 'nothing of it on the preflop tab');
  assert.doesNotMatch(page.view(), NODE);
  assert.deepEqual(page.svc.requests.slice(asked).map(({ route }) => route).filter((route) => route !== '/api/lab/gate'), [], 'nothing asked of it');
});

test('a service of before the flop: no flop is offered, and its spots are made and solved as they were', async (t) => {
  const page = await open(t, { svc: service({ presets: OLD_PRESETS }) });
  assert.deepEqual([...page.$('f-street').children].map((node) => node.value), ['turn', 'river']);
  assert.deepEqual([...page.$('f-tree').children].map((node) => node.value), ['light', 'standard', 'big']);
  assert.deepEqual([page.$('f-depth-field').hidden, page.$('f-custom').hidden, page.$('flop-panel').hidden], [true, true, true]);
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/spot').at(-1).body, { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', tree: 'light' });
  assert.deepEqual(page.svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: 'spot-1' });
  // A service that names the flop among its streets and says nothing more of it does not solve it either.
  const half = await open(t, { svc: service({ presets: { ...OLD_PRESETS, streets: ['flop', 'turn', 'river'] } }) });
  assert.deepEqual([...half.$('f-street').children].map((node) => node.value), ['turn', 'river']);
});

test('how long the page waits for an answer: what the service itself waits and ten seconds, and its queue where one is asked to start, or a flop solve anything (#600)', async () => {
  const waits = async (presets, street) => {
    const svc = service({ presets });
    const seen = [];
    const controller = createLabController({ setTimer: () => null, clearTimer() {}, setDeadline: () => null, clearDeadline() {},
      api: async (path, options = {}) => {
        const route = path.split('?')[0];
        if (route.startsWith('/api/lab/')) seen.push([`${options.method ?? 'GET'} ${route.slice('/api/lab/'.length)}`, options.waitMs]);
        return (await svc.fetcher(path, { method: options.method ?? 'GET', ...(options.body ? { body: JSON.stringify(options.body) } : {}) })).json();
      } });
    await controller.start();
    await controller.build({ street, tree: 'light', ...(street === 'flop' ? { depth: 100 } : {}) });
    if (street === 'flop') await controller.solve();
    svc.at(40, 'running');
    await controller.recheck();
    await controller.stop();
    await controller.recheck();
    controller.dispose();
    return Object.fromEntries(seen);
  };
  assert.deepEqual(await waits(PRESETS, 'flop'), { 'GET presets': undefined, 'POST spot': undefined, 'POST solve': 2 * REPLY_MS + 10_000, 'GET solve': undefined, 'POST stop': 2 * REPLY_MS + 10_000, 'POST node': 2 * REPLY_MS + 10_000 });
  assert.deepEqual(await waits(PRESETS, 'river'), { 'GET presets': undefined, 'POST spot': undefined, 'POST solve': REPLY_MS + 40_000, 'GET solve': undefined, 'POST stop': undefined, 'POST node': undefined });
  // (A service that does not say how long its queue may be: as long as its solver may take.)
  const { queueMs: _queueMs, ...limits } = PRESETS.limits;
  const told = await waits({ ...PRESETS, limits }, 'flop');
  assert.deepEqual([told['POST solve'], told['POST stop'], told['POST node']], [REPLY_MS + 10_000, REPLY_MS + 10_000, REPLY_MS + 10_000]);
  assert.deepEqual(await waits(OLD_PRESETS, 'river'), { 'GET presets': undefined, 'POST spot': undefined, 'POST solve': undefined, 'GET solve': undefined, 'POST stop': undefined, 'POST node': undefined });
});

test('the words of a flop solve', () => {
  assert.deepEqual([bytesLabel(5.01 * GIB), limitLabel(5.09 * GIB), bytesLabel(300 * 1024 ** 2 + 1), limitLabel(300 * 1024 ** 2 + 1), bytesLabel(null)], ['5.1GB', '5.0GB', '301MB', '300MB', '—']);
  assert.deepEqual([durationLabel(420), durationLabel(9_960), durationLabel(59_000), durationLabel(60_000), durationLabel(125_000), durationLabel(undefined)], ['0.4초', '10.0초', '59초', '1분', '2분 5초', '—']);
  assert.deepEqual([parseSizes('33, 75'), parseSizes(' 62.5% '), parseSizes(''), parseSizes('33,,75'), parseSizes('-5'), parseSizes('abc')], [[0.33, 0.75], [0.625], [], null, null, null]);
  // A turn's or a river's reads as it did.
  const turn = { state: 'running', iteration: 40, target: 200, running: true, exploitabilityShare: 0.01, elapsedMs: 5000 };
  assert.equal(solveLine(turn), '푸는 중 · 반복 40/200 · 균형까지 팟의 1.00%');
  // A flop's says what the service gives as its limit.
  const late = { ...turn, limitMs: 1_800_000 };
  assert.equal(solveLine(late), '푸는 중 · 반복 40/200 · 균형까지 팟의 1.00% · 5.0초/30분 · 길어야 20초 남음');
  assert.equal(solveLine({ ...late, iteration: 0, exploitabilityShare: null }), '푸는 중 · 반복 0/200 · 측정 전 · 5.0초/30분');
  assert.match(solveLine({ ...late, target: 1_000_000, elapsedMs: 1_790_000 }), /길어야 10초 남음$/);
  assert.match(solveLine({ ...late, elapsedMs: 1_860_000 }), /1\.00% · 31분$/);
  // (At its limit to the millisecond it is not over it yet.)
  assert.match(solveLine({ ...late, elapsedMs: 1_800_000 }), /30분\/30분 · 길어야 /);
  assert.deepEqual([bytesLabel(GIB), limitLabel(GIB), bytesLabel(GIB - 1)], ['1.0GB', '1.0GB', '1024MB']);
  assert.notEqual(labError('FLOP_LATE'), labError('NO_SUCH_CODE'));
  // A refusal's reason is read from the refusal the notice is about, and only from it.
  const shape = { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: null, maxActions: 3_583_512, depth: 100 };
  assert.match(labError('LAB_TOO_LARGE', shape), /셀 수 없을 만큼 많은 행동, 상한 3,583,512개/);
  assert.equal(labError('LAB_BUSY', shape), labError('LAB_BUSY'));
  assert.equal(labError('LAB_TOO_LARGE', { code: 'LAB_TOO_LARGE' }), labError('LAB_TOO_LARGE'));
  for (const reason of ['flop-option', 'flop-trainer', 'flop-hand']) assert.notEqual(labError('LAB_SPEC_INVALID', { code: 'LAB_SPEC_INVALID', reason }), labError('LAB_SPEC_INVALID'));
  assert.match(spotLines({ street: 'flop', pot: 5.5, stack: 97.5, tree: treePreset('light') }, { origin: 'preset', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: 'light', depth: 100 }).join('\n'), /시작 스택 100BB\n/);
});

// ---------------------------------------------------------------- what a mutation run found unwatched
test('a page that has shown no flop says nothing of one, and a turn or river spot without a solve is not told how a flop is solved', async (t) => {
  const page = await open(t);
  assert.equal(page.controller.saysFlop(), false, 'a page just opened');
  page.pick('f-street', 'river');
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_BUSY' };
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual([page.controller.state.solve, page.controller.state.starting, page.controller.saysFlop()], [null, false, false]);
  assert.equal(page.view().includes(LAB_FLOP_UNSOLVED_KO), false);
});

test('what a flop spot takes: a refused estimate says why, a new spot with settings of its own is asked about anew, and nothing is asked off its tab', async (t) => {
  const page = await open(t);
  await flopSpot(page);
  page.svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 20 * GIB, limit: 16 * GIB };
  page.pick('flop-threads', '2');
  await page.settled();
  assert.match(page.estimate(), /메모리 20\.0GB가 필요한데 한도는 16\.0GB입니다/);
  assert.equal(page.controller.state.flop.estimating, false);
  page.svc.estimate = { ...ESTIMATE, bytes: 3 * GIB, threads: 2 };
  page.pick('flop-threads', '3');
  await page.settled();
  assert.match(page.estimate(), /필요한 메모리 3\.0GB/);
  // Another spot, with the settings the user gave: what this one takes is not what the last one did.
  page.svc.estimate = { ...ESTIMATE, bytes: 7 * GIB, threads: 3 };
  const asked = page.svc.sent('/api/lab/estimate').length;
  await flopSpot(page);
  assert.deepEqual(page.svc.sent('/api/lab/estimate').slice(asked).map((request) => request.body), [{ spotId: 'spot-2', threads: 3 }]);
  assert.match(page.estimate(), /필요한 메모리 7\.0GB/);
  // On another tab nothing is asked for it; back on its own, it is.
  page.$('tab-mine').click();
  await page.settled();
  const before = page.svc.sent('/api/lab/estimate').length;
  await page.controller.setFlop('threads', 1);
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/estimate').length, before, 'not off its tab');
  page.$('tab-spot').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/estimate').slice(before).map((request) => request.body), [{ spotId: 'spot-2', threads: 1 }]);
});

test('a stop of a flop solve that the service answers with its failure, or with no such solve, says so', async (t) => {
  for (const [code, failed] of [['LAB_FAILED', true], ['LAB_NOT_FOUND', false]]) {
    const page = await open(t);
    await runningFlop(page);
    page.svc.refusals['/api/lab/stop'] = { ok: false, code };
    page.$('solve-stop').click();
    await page.settled();
    assert.equal(page.controller.state.solve?.state === 'failed', failed, code);
    assert.equal(page.controller.state.stopping, null, code);
    // (A flop solve that is gone takes the flop's place back to where a spot is made.)
    if (!failed) assert.deepEqual([page.controller.state.spot, page.controller.state.solve, page.controller.state.error], [null, null, 'FLOP_LOST'], code);
  }
});

test('the flop leaves the screen: why it was refused goes with it, and one that failed off its screen is not said to run', async (t) => {
  const page = await open(t);
  await flopSpot(page);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 20 * GIB, limit: 16 * GIB, threads: 1 };
  page.$('flop-solve').click();
  await page.settled();
  assert.equal(page.controller.state.refused?.needed, 20 * GIB);
  page.$('tab-mine').click();
  await page.settled();
  assert.equal(page.controller.state.refused, null);

  const off = await open(t);
  await runningFlop(off);
  off.$('tab-trainer').click();
  await off.settled();
  assert.equal(off.controller.state.solve.runs, true, 'it was running as it left');
  off.svc.failed = true;
  await off.controller.stop();
  await off.settled();
  assert.equal(off.controller.state.solve.runs, false);
  assert.equal(off.$('solve-stop').hidden, true);
});

test('a refused authorization takes what a flop spot takes off the page too', async (t) => {
  const page = await open(t);
  await flopSpot(page);
  assert.notEqual(page.controller.state.flop.estimate, null);
  page.svc.refusals['/api/lab/gate'] = { ok: false, code: 'UNAUTHORIZED' };
  page.checkGate();
  await page.settled();
  assert.equal(page.controller.authLost(), true);
  assert.deepEqual([page.controller.state.flop.estimate, page.controller.state.flop.estimating, page.controller.state.refused], [null, false, null]);
});

test('what the flop form and panel draw: the starting values of sizes given by hand, the board to draw, the settings, and when a solve can be asked for', async (t) => {
  const page = await open(t);
  page.pick('f-street', 'flop');
  page.pick('f-tree', 'custom');
  assert.deepEqual([[...page.$('f-raises').children].slice(0, 2).map((node) => node.textContent), page.$('f-raises').value, page.$('f-bet').value, page.$('f-raise').value],
    [['없음', '1회'], '1', '50', '60']);
  assert.equal(page.$('f-board').disabled, true, 'a board is drawn at random');
  page.$('f-random').checked = false;
  page.$('f-random').dispatch('change');
  assert.equal(page.$('f-board').disabled, false, 'one is given');
  page.$('f-random').checked = true;
  page.$('f-random').dispatch('change');
  page.pick('f-tree', 'light');

  const svc = page.svc;
  svc.estimate = { ...ESTIMATE, fits: false, threads: 1 };
  await flopSpot(page);
  // The line that says it does not fit is the warning; the others are not (the time's note a caption).
  assert.deepEqual([...page.$('flop-estimate').children].map((node) => node.className), [null, null, 'ui-banner ui-banner--warn', 'ui-caption'].map((cls) => cls ?? ''));
  svc.estimate = ESTIMATE;
  await page.controller.setFlop('threads', 2);
  await page.controller.setFlop('memoryShare', 0.5);
  await page.settled();
  assert.deepEqual([page.$('flop-threads').value, page.$('flop-memory').value], ['2', '0.5']);
  // While a change is on its way nothing else is asked for from the panel.
  const held = svc.hold('/api/lab/solve');
  page.$('flop-solve').click();
  await held.reached;
  await turnOver();
  assert.deepEqual([page.$('flop-threads').disabled, page.$('flop-memory').disabled, page.$('flop-solve').disabled], [true, true, true]);
  held.go();
  await page.settled();
});

test('the editor of a flop spot makes a spot of the ranges, and the trainer tab of a flop keeps its record card and nothing more', async (t) => {
  const page = await open(t);
  await flopSpot(page);
  page.controller.openEditor();
  await page.settled();
  const submit = () => page.doc.body.querySelectorAll('button[data-lab-edit="submit"]')[0]?.textContent;
  assert.equal(submit(), '고친 레인지로 스팟 만들기');
  assert.match(page.$('range-editor').textContent, /고친 레인지로 스팟을 만들면/);
  page.controller.paintClass('72o');
  const held = page.svc.hold('/api/lab/spot-edit');
  const submitting = page.controller.submitEdit();
  await held.reached;
  await turnOver();
  assert.equal(submit(), '고친 레인지로 스팟을 만들고 있습니다');
  held.go();
  await submitting;
  await page.settled();
  page.$('tab-trainer').click();
  await page.settled();
  const cards = page.$('lab-view').querySelectorAll('.lab-history');
  assert.equal(cards.length, 1, 'the trainer record card');
  assert.ok(page.view().includes(LAB_FLOP_NO_TRAINER_KO));
  assert.equal(page.svc.sent('/api/lab/deal').length, 0);
  const river = await open(t);
  river.pick('f-street', 'river');
  river.$('spot-form').dispatch('submit');
  await river.settled();
  river.controller.openEditor();
  await river.settled();
  const riverSubmit = () => river.doc.body.querySelectorAll('button[data-lab-edit="submit"]')[0]?.textContent;
  assert.equal(riverSubmit(), '고친 레인지로 풀기');
  assert.doesNotMatch(river.$('range-editor').textContent, /고친 레인지로 스팟을 만들면/);
  // And while its edit is on its way: that it is made ready to be solved.
  river.controller.paintClass('72o');
  const riverHeld = river.svc.hold('/api/lab/spot-edit');
  const riverSubmitting = river.controller.submitEdit();
  await riverHeld.reached;
  await turnOver();
  assert.equal(riverSubmit(), '고친 레인지로 풀 준비를 하고 있습니다');
  assert.doesNotMatch(river.$('range-editor').textContent, /고친 레인지로 스팟을 만들면/);
  riverHeld.go();
  await riverSubmitting;
  await river.settled();
});

test('a paint that fails as the first flop is drawn takes off what it drew, and the panel of a flop with it', async (t) => {
  const page = await open(t);
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const mend = page.breakPaint();
  await flopSpot(page);
  assert.deepEqual([page.view(), page.$('flop-panel').hidden], ['', true]);
  mend();
  await page.settled();
  assert.equal(page.$('flop-panel').hidden, false);
  const again = page.breakPaint();
  await page.controller.setFlop('threads', 2);
  await page.settled();
  assert.deepEqual([page.view(), page.estimate(), page.$('flop-panel').hidden], ['', '', true]);
  again();
});

test('a push/fold solve waits for an answer as long as a solve that takes its turn in the queue', async () => {
  const svc = service();
  const seen = [];
  const controller = createLabController({ setTimer: () => null, clearTimer() {}, setDeadline: () => null, clearDeadline() {},
    api: async (path, options = {}) => {
      seen.push([`${options.method ?? 'GET'} ${path.split('?')[0]}`, options.waitMs]);
      return (await svc.fetcher(path, { method: options.method ?? 'GET', ...(options.body ? { body: JSON.stringify(options.body) } : {}) })).json();
    } });
  await controller.start();
  controller.setMode('pushfold');
  await controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  controller.dispose();
  assert.deepEqual(seen.filter(([route]) => route === 'POST /api/lab/pushfold-solve'), [['POST /api/lab/pushfold-solve', REPLY_MS + 40_000]]);
});
