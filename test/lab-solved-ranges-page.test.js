// The lab page's spots with the ranges of a finished preflop solve (#498 PR-C3, DESIGN §14.4; S7, S9, S10): the real page on a small DOM against a
// scripted service whose answers have the shapes of tools/lab-service.js (test/lab-solved-ranges.test.js checks those on the service itself). What
// is checked: what is asked and when, the link from a decision whose game has no solve to that solve and back, that nothing of the chart is said of
// a spot that is not the chart's, and what becomes of an answer that comes after its view was left.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { GAME, PRESETS, buildPage, open, service } from './helpers/lab-page-harness.mjs';
import { LAB_CHIP_EV_KO, LAB_HONESTY_KO, LAB_MINE_CHIP_ONLY_KO, LAB_SOLVED_HONESTY_KO, LAB_WINDOW_ONLY_KO, abstractionLine, rangeSourceTexts, reasonText } from '../server/drill-public/lab-format.js';
import { HAND_CLASSES } from '../shared/poker-eval.js';
import { threewayPresetOptions } from '../training/solver/threeway-presets.js';
import { THREEWAY_TAKES } from '../training/solver/threeway-limits.js';

const ID = `preflop-${'a'.repeat(24)}`;
const CAPABLE = { ...PRESETS, labViews: 1, solvedRanges: 1, preflop: { seats: { min: 2, max: 9 }, stacksBb: { min: 15, max: 100 }, ante: { min: 10, max: 100 }, deadlines: { headsUp: 60_000, more: 480_000, graceMs: 60_000 }, eqr: ['v1', 'v2'] } };
const BODY = { seats: 2, stacksBb: [40, 38.5], anteBbPercent: 100, payouts: null, eqr: 'v2' };
const LABELS = ['tree-v2', 'eqr-v2-calibrated', 'no-equilibrium-guarantee'];
const RANGES = { source: 'preflop-solver', method: 'coach', specHash: 'f'.repeat(64), seats: 2, stacksBb: [40, 38.5], anteBbPercent: 100, history: '0r300 1c', eqr: { id: 'v2', status: 'calibrated' }, abstraction: LABELS, projection: ['open-size'], depthBb: 38.5, heroOutside: false,
  played: { blind: 100, stacks: [{ position: 'SB', chips: 4000, solved: 40 }, { position: 'BB', chips: 3850, solved: 38.5 }], raises: [{ name: 'open-size', chips: 340, solved: 3 }], pot: { chips: 780, solved: 7 }, behind: { chips: 3410, solved: 34.5 } } };
const classes = Object.fromEntries(HAND_CLASSES.map((cls) => [cls, { mass: 0.5, strategy: [0.2, 0.3, 0.5], value: 0.1 }]));
// (what the lab's views read besides a node, as test/lab-views-page.test.js scripts it)
const EXTRA = { classes: [{ cls: 'AA', value: 1.5 }], categories: { made: [{ id: 'overpair', combos: 6, share: 1, classes: ['AA'] }], draws: [{ id: 'gutshot', combos: 2, share: 0.25, classes: ['AA'] }] },
  detail: [{ value: 1.5, made: 'overpair', draws: [] }] };
const GRADE = (action) => ({ action, comparable: true, reason: null, outside: false, best: 2, bestAction: 1, alternatives: 2, gap: 0, gapShare: 0, band: 'same', frequency: 0.5,
  node: { kind: 'decision', street: 'turn', player: 0, pot: 5.7, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c', '7h'], reached: true, lineShare: 1, actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 2.75, supported: true }],
    overall: [0.5, 0.5], classes: [], opponent: [], hand: { cards: ['As', 'Ad'], reached: true, reach: 1, freq: [0.25, 0.75], ev: [1, 2] } } });
const flopEnd = { seats: 2, pot: 5.7, behind: 36.9 };
const summaryOf = (extra = {}) => ({ specHash: 'f'.repeat(64), seats: 3, stacksBb: [40, 40, 40], anteBbPercent: 100, iterations: 150, converged: true, stopReason: 'converged', gainTarget: 0.009, gains: [0.004, 0.003, 0.002], exploitability: null, ev: [0.1, 0, -0.1],
  claim: true, abstraction: LABELS, positions: ['BTN', 'SB', 'BB'], root: 0, utility: { kind: 'chip' }, ...extra });

/** The scripted service of this change. `pre`: { solve (the preflop solve's state), summary, unsolved (whether a decision's game has no solve) }. */
function solvedService({ presets = CAPABLE, answers = {} } = {}) {
  const pre = { state: 'done', summary: summaryOf(), unsolved: true, decisions: ['flop', 'turn'], starts: 0, table: undefined };
  const meta = () => ({ solveId: pre.id ?? ID, specHash: 'f'.repeat(64), state: pre.state, phase: null, iteration: 150, maxIterations: null, elapsedMs: 10, limitMs: 60_000, code: null });
  const svc = service({ presets, answers: {
    '/api/lab/hand': (_body, query, _svc, base) => {
      const row = (street, eligible, reason) => ({ decisionId: `d-${street}`, street, action: 'check', amount: 0, eligible, reason });
      if (query.get('ranges') === 'preflop') return { ok: true, gameId: GAME, handNo: 7, bigBlind: 100, tournament: true, decisions: pre.table ? [] : pre.decisions.map((street) => row(street, true, null)), ...(pre.table ? { table: pre.table } : {}) };
      if (query.get('street') === 'flop') return { ok: true, gameId: GAME, handNo: 7, bigBlind: 100, tournament: true, decisions: [row('flop', false, 'no-preflop-range')] };
      void base;
      return { ok: true, bigBlind: 100, decisions: [row('turn', false, 'no-preflop-range')] };
    },
    '/api/lab/hand-spot': (body) => {
      if (svc.locked) return { ok: false, code: svc.locked };
      if (pre.unsolved) return { ok: true, eligible: false, reason: 'preflop-unsolved', preflop: { ...BODY, eqr: body.eqr ?? 'v1' } };
      svc.spot = { spotId: `solved-${body.decisionId}`, street: body.street ?? 'turn' };
      svc.streets[svc.spot.spotId] = svc.spot.street;
      const flop = body.street === 'flop';
      return { ok: true, eligible: true, spotId: svc.spot.spotId, spec: { street: svc.spot.street, board: ['Ks', '9d', '4c', '7h'].slice(0, flop ? 3 : 4), pot: 7.8, stack: 34.1, tree: {} },
        context: { origin: 'replay', gameId: GAME, handNo: 7, decisionId: body.decisionId, seated: 2, potType: 'srp', positions: ['BB', 'SB'], tree: 'light', ranges: flop ? { ...RANGES, method: undefined } : RANGES },
        hero: { side: 1, hand: ['As', 'Kd'], line: [], chosen: { kind: 'check' }, path: [], action: 0 }, ...(flop ? { estimate: svc.estimate } : {}) };
    },
    '/api/lab/spot': (body, query, _svc, base) => {
      if (body.preflop === undefined) return base(body, query);
      if (svc.locked) return { ok: false, code: svc.locked };
      const made = base({ ...body, tree: body.tree }, query);
      const { method: _m, played: _p, depthBb: _d, heroOutside: _h, ...ranges } = RANGES;
      return { ...made, context: { origin: 'solved', seated: 3, potType: 'srp', positions: ['BB', 'BTN'], aggressor: 1, lines: body.street === 'flop' ? [] : [{ street: 'flop', line: body.flopLine, bet: null }], tree: body.tree, depth: 40,
        ranges: { ...ranges, ...(body.street === 'flop' ? {} : { method: 'coach' }), seats: 3, stacksBb: [40, 40, 40], history: body.preflop.history, projection: [], abstraction: [...LABELS, 'three-seat-flop-pair-equity', 'no-equilibrium-guarantee'] } } };
    },
    '/api/lab/preflop-solve': (body) => {
      if (body !== undefined) { pre.starts += 1; if (pre.occupied && body.replace !== pre.occupied) return { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: pre.occupied, spotId: 's' } }; pre.id = `preflop-${String(pre.starts).padStart(24, '0')}`; return { ok: true, preflop: { ...meta(), state: 'starting' } }; }
      if (svc.locked && pre.state === 'done') return { ok: false, code: svc.locked };
      return { ok: true, preflop: meta(), ...(pre.state === 'done' ? { summary: pre.summary } : {}) };
    },
    '/api/lab/preflop-node': (body) => ({ ok: true, node: { index: 0, seat: 2, position: 'BB', history: '0r210 1f', actions: [{ code: 'f', label: '폴드', child: null }, { code: 'c', label: '콜', child: null }, { code: 'a', label: '올인', child: 4 }].map((action) => ({ ...action, ...(body.ends ? { end: action.code === 'c' ? (pre.end ?? flopEnd) : null } : {}) })), classes } }),
    '/api/lab/deal': () => ({ ok: true, solve: svc.solve, question: { side: 0, hand: ['As', 'Ad'], path: [], history: [], node: { kind: 'decision', street: 'turn', player: 0, pot: 5.7, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c', '7h'], actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 2.75 }] } } }),
    '/api/lab/grade': (body) => ({ ok: true, solve: svc.solve, grade: GRADE(body.action) }),
    '/api/lab/node': (body, query, _svc, base) => { const said = base(body, query); const { detail: _rows, ...extra } = EXTRA; return said.ok ? { ...said, ...(body.extra ? { extra } : {}), ...(body.equity ? { equity: { classes: [{ cls: 'AA', value: 0.8 }], hand: 0.75 } } : {}) } : said; },
    ...answers } });
  return { svc, pre };
}
const solvedBox = (page) => page.$('solved-hand-panel');
const buttonIn = (box, label) => [...box.querySelectorAll('button')].find((b) => b.textContent.startsWith(label));
const pressIn = (box, label) => { const b = buttonIn(box, label); assert.ok(b, `no "${label}" in "${box.textContent}"`); assert.equal(b.disabled, false, label); b.click(); };
const HAND = `?game=${GAME}&hand=7`;
/** The turn or river solve on screen is over, and what the page then reads has come. */
async function solves(page) { page.svc.at(40, 'done'); await page.poll(); }
async function preflopTab(page) { page.$('tab-preflop').click(); await page.settled(); page.$('pre-form').dispatch('submit'); await page.settled(); await page.poll(); }

// ---------------------------------------------------------------- who is asked
test('S9: nothing new is asked of a service that does not say it has it, nor by a page of other files: the presets as they were, no list, no ends', async (t) => {
  const { solvedRanges: _none, ...older } = CAPABLE;
  const { svc, pre } = solvedService({ presets: older });
  const page = await open(t, { svc, search: HAND });
  assert.equal(svc.sent('/api/lab/presets')[0].search, 'solvedRanges=1', 'the page asks whether it has it');
  assert.equal(svc.sent('/api/lab/hand').some(({ search }) => search.includes('ranges')), false);
  assert.equal(solvedBox(page).hidden, true);
  await preflopTab(page);
  assert.ok(svc.sent('/api/lab/preflop-node').every(({ body }) => !Object.hasOwn(body, 'ends')));
  assert.match(page.view(), /여기서 끝/);
  assert.doesNotMatch(page.view(), /플랍부터 풀기/);
  void pre;
  // an older lab.html has no place for it, and an older lab-format.js no words (what it would say of such a spot is what it says of the chart's):
  // files put back one after the other
  const root = new URL('../', import.meta.url);
  const copy = createOwnedTempDir('lab-solved-mixed');
  fs.writeFileSync(path.join(copy, 'package.json'), '{ "type": "module" }');
  for (const folder of ['server', 'shared']) fs.cpSync(new URL(folder, root), path.join(copy, folder), { recursive: true });
  const words = path.join(copy, 'server', 'drill-public', 'lab-format.js');
  const text = fs.readFileSync(words, 'utf8');
  assert.match(text, /^export function rangeSourceTexts\(/m);
  fs.writeFileSync(words, text.replace(/^export function rangeSourceTexts\(/m, 'function rangeSourceTexts('));
  const mixed = await import(pathToFileURL(path.join(copy, 'server', 'drill-public', 'lab.js')).href);
  const own = await import('../server/drill-public/lab.js');
  for (const id of ['solved-hand-panel', 'f-source', null]) {
    const { svc: other } = solvedService();
    const doc = buildPage();
    if (id !== null) doc.getElementById(id).remove();
    const { mountLab } = id === null ? mixed : own;
    const controller = mountLab({ doc, location: { href: `http://127.0.0.1:1/lab.html${HAND}#token=x`, reload() {} }, history: { replaceState() {} }, fetcher: other.fetcher, controllerOptions: { setTimer: () => 0, clearTimer() {}, setDeadline: () => 0, clearDeadline() {} }, every: () => 0, stopEvery() {}, heartbeat: () => () => {} });
    for (let k = 0; k < 50; k += 1) await new Promise((resolve) => { setImmediate(resolve); });
    await controller.settled();
    assert.equal(other.sent('/api/lab/presets')[0].search, '', id);
    assert.equal(other.sent('/api/lab/hand').some(({ search }) => search.includes('ranges')), false, id);
    controller.dispose();
  }
});

// ---------------------------------------------------------------- a decision of a two-seat hand
test('S7: a decision whose game has no solve: said so in its row, its game solved first with the body as it was given, and asked for again once, when the user goes back', async (t) => {
  const { svc, pre } = solvedService();
  const page = await open(t, { svc, search: HAND });
  assert.equal(solvedBox(page).hidden, false);
  assert.match(page.$('hand-panel').textContent, /이거나 2인 테이블입니다\. 아래 목록에서는 프리플랍 풀이의 레인지로 풀 수 있습니다\./);
  assert.match(page.$('flop-hand-panel').textContent, /아래 목록에서는 프리플랍 풀이의 레인지로/);
  pressIn(solvedBox(page), '턴');
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/hand-spot').map(({ body }) => body), [{ gameId: GAME, handNo: 7, decisionId: 'd-turn', tree: 'light', ranges: 'preflop', eqr: 'v2' }]);
  assert.ok(solvedBox(page).textContent.includes(reasonText('preflop-unsolved')));
  assert.equal(svc.sent('/api/lab/preflop-solve').length, 0, 'the page starts nothing on its own');
  // the form says something else: it is not what is sent
  page.$('pre-seats').value = '9';
  pressIn(solvedBox(page), '이 판부터 풀기');
  await page.settled();
  assert.equal(page.controller.state.mode, 'preflop');
  assert.deepEqual(svc.sent('/api/lab/preflop-solve', 'POST').map(({ body }) => body), [BODY]);
  assert.match(page.view(), /핸드 7의 내 턴 결정을 풀 판입니다: 2인 · 스택 SB 40 · BB 38\.5BB · BB 앤티 100% · 칩 EV/);
  assert.doesNotMatch(page.view(), /돌아가기/);
  pre.summary = summaryOf({ seats: 2, stacksBb: [40, 38.5], positions: ['SB', 'BB'], gains: [0.004, 0.003], ev: [0.1, -0.1] });
  await page.poll();
  pre.unsolved = false;
  assert.equal(svc.sent('/api/lab/hand-spot').length, 1, 'not asked again on its own');
  page.press('내 핸드로 돌아가기');
  await page.settled();
  assert.equal(page.controller.state.mode, 'mine');
  assert.deepEqual(svc.sent('/api/lab/hand-spot').map(({ body }) => body)[1], svc.sent('/api/lab/hand-spot')[0].body);
  assert.equal(svc.sent('/api/lab/hand-spot').length, 2);
  assert.equal(page.controller.state.link, null);
  await solves(page);
  assert.match(page.view(), /내 패/);
  page.$('tab-preflop').click();
  await page.settled();
  assert.doesNotMatch(page.view(), /풀 판입니다/, 'the link is over');
  // a decision with a solve is a spot at once
  const again = solvedService();
  again.pre.unsolved = false;
  const other = await open(t, { svc: again.svc, search: HAND });
  pressIn(solvedBox(other), '플랍');
  await other.settled();
  assert.deepEqual(again.svc.sent('/api/lab/hand-spot')[0].body, { gameId: GAME, handNo: 7, decisionId: 'd-flop', tree: 'light', street: 'flop', ranges: 'preflop', eqr: 'v2' });
  assert.equal(again.svc.sent('/api/lab/solve', 'POST').length, 0, 'a flop shows first what it takes');
  assert.match(other.estimate(), /메모리/);
});

test('S7: the place is another solve\'s, and the form has changed since: the start that takes it differs from the first by `replace` alone; a solve started from the form ends the link; one that did not converge leads nowhere', async (t) => {
  const { svc, pre } = solvedService();
  const page = await open(t, { svc, search: HAND });
  pre.occupied = 'c'.repeat(24);
  pressIn(solvedBox(page), '턴');
  await page.settled();
  pressIn(solvedBox(page), '이 판부터 풀기');
  await page.settled();
  page.$('pre-ante').checked = true;
  page.$('pre-ante-pct').value = '50';
  page.pick('pre-seats', '4');
  page.press('그 풀이를 닫고 풀기');
  await page.settled();
  const [first, second] = svc.sent('/api/lab/preflop-solve', 'POST').map(({ body }) => body);
  assert.deepEqual([first, second], [BODY, { ...BODY, replace: pre.occupied }]);
  pre.summary = summaryOf({ seats: 2, stacksBb: [40, 38.5], positions: ['SB', 'BB'], converged: false, claim: false, gains: [0.02, 0.003], ev: [0.1, -0.1] });
  await page.poll();
  assert.match(page.view(), /목표 이득에 닿지 못한 채 끝나/);
  assert.equal([...page.$('lab-view').querySelectorAll('button')].some((b) => /돌아가기/.test(b.textContent)), false);
  pre.occupied = null;
  page.$('pre-form').dispatch('submit');
  await page.settled();
  const third = svc.sent('/api/lab/preflop-solve', 'POST').at(-1).body;
  assert.equal(third.seats, 4, 'the form\'s own');
  assert.equal(page.controller.state.link, null);
  assert.doesNotMatch(page.view(), /풀 판입니다/);
});

test('S7: the link goes with another hand and with a refused authorization, and is not painted under a cover or a lock', async (t) => {
  const linked = async () => {
    const { svc, pre } = solvedService();
    const page = await open(t, { svc, search: HAND });
    pressIn(solvedBox(page), '턴');
    await page.settled();
    pressIn(solvedBox(page), '이 판부터 풀기');
    await page.settled();
    assert.match(page.view(), /풀 판입니다/);
    return { svc, pre, page };
  };
  const one = await linked();
  one.page.hide();
  assert.doesNotMatch(one.page.view(), /풀 판입니다|38\.5/);
  one.page.back();
  await one.page.settled();
  assert.match(one.page.view(), /풀 판입니다/);
  void one.page.controller.openHand(GAME, 8);
  await one.page.settled();
  assert.equal(one.page.controller.state.link, null);
  const two = await linked();
  two.svc.locked = 'GRID_LOCKED';
  two.page.checkGate();
  await two.page.settled();
  assert.doesNotMatch(two.page.view(), /풀 판입니다|38\.5/);
  const three = await linked();
  three.svc.refusals['/api/lab/gate'] = { ok: false, code: 'UNAUTHORIZED' };
  three.page.checkGate();
  await three.page.settled();
  assert.equal(three.page.controller.state.link, null);
  assert.doesNotMatch(three.page.view(), /풀 판입니다|38\.5/);
});

test('a hand of a larger table has no such list on the page, and its rows say what they always said', async (t) => {
  const { svc, pre } = solvedService();
  pre.table = 'more';
  const page = await open(t, { svc, search: HAND });
  assert.equal(solvedBox(page).hidden, true);
  assert.equal(solvedBox(page).textContent, '');
  assert.doesNotMatch(page.$('hand-panel').textContent, /아래 목록/);
});

// ---------------------------------------------------------------- late answers, the lock and the cover
test('S10: an answer that comes after its view was left makes no spot and starts no solve, a late refusal is nowhere; a late GRID_LOCKED locks the page; one still waiting for its turn is not sent', async (t) => {
  const leave = { 'another tab': (page) => page.$('tab-spot').click(), 'a cover': (page) => page.hide(), 'another hand': (page) => void page.controller.openHand(GAME, 8) };
  for (const [how, go] of Object.entries(leave)) for (const [what, answer] of Object.entries({ 'a spot': null, 'a refusal': { ok: false, code: 'LAB_RANGE_EMPTY' }, 'no solve': { ok: true, eligible: false, reason: 'preflop-unsolved', preflop: BODY } })) {
    const { svc, pre } = solvedService();
    pre.unsolved = false;
    const page = await open(t, { svc, search: HAND });
    if (answer) svc.refusals['/api/lab/hand-spot'] = answer;
    const held = svc.hold('/api/lab/hand-spot');
    pressIn(solvedBox(page), '턴');
    await held.reached;
    go(page);
    held.go();
    await page.settled();
    const { state } = page.controller;
    assert.deepEqual([state.spot, state.solve, state.error, state.refused, state.retry], [null, null, null, null, null], `${how}, ${what}`);
    assert.equal(svc.sent('/api/lab/solve').length, 0, `${how}, ${what}`);
    if (state.solvedHand) assert.equal(state.solvedHand.refused, null, `${how}, ${what}`);
  }
  // a preset spot of a turn, the same
  const { svc } = solvedService();
  const page = await open(t, { svc });
  await preflopTab(page);
  page.press('이 레인지로 플랍부터 풀기');
  await page.settled();
  const held = svc.hold('/api/lab/spot');
  page.$('spot-form').dispatch('submit');
  await held.reached;
  page.$('tab-trainer').click();
  held.go();
  await page.settled();
  assert.deepEqual([page.controller.state.spot, svc.sent('/api/lab/solve').length, page.controller.state.busy], [null, 0, false]);
  // still in the queue when the view is left: not sent
  const read = svc.hold('/api/lab/preflop-solve');
  page.$('tab-preflop').click();
  await read.reached;
  page.$('tab-spot').click();
  page.$('spot-form').dispatch('submit');
  page.$('tab-trainer').click();
  const before = svc.sent('/api/lab/spot').length;
  read.go();
  await page.settled();
  assert.equal(svc.sent('/api/lab/spot').length, before);
});

test('S9: where a service solves tournament hands for their prizes, one with a solve\'s ranges is still asked for, and said to be, in chips', async (t) => {
  const { svc, pre } = solvedService({ answers: { '/api/health': () => ({ ok: true, capabilities: { labHandPrizes: 1 } }) } });
  pre.unsolved = false;
  const page = await open(t, { svc, search: HAND });
  assert.equal(page.controller.state.handPrizes, true);
  assert.ok(solvedBox(page).textContent.includes(LAB_CHIP_EV_KO));
  pressIn(solvedBox(page), '턴');
  await page.settled();
  await solves(page);
  assert.deepEqual(Object.keys(svc.sent('/api/lab/hand-spot')[0].body).sort(), ['decisionId', 'eqr', 'gameId', 'handNo', 'ranges', 'tree']);
  assert.ok(page.view().includes(LAB_MINE_CHIP_ONLY_KO), page.view().slice(0, 600));
  assert.match(page.$('help-post-mine').textContent, /토너먼트 핸드도 칩 EV로 풉니다/);
  assert.doesNotMatch(page.$('help-post-mine').textContent, /그 게임의 상금으로 풉니다/);
});

test('S10: a lock that is heard of late is about the page: a spot, a played decision or an edit whose view was left still locks it', async (t) => {
  const toForm = async (page) => { await preflopTab(page); page.press('이 레인지로 플랍부터 풀기'); await page.settled(); page.pick('f-street', 'turn'); };
  const cases = {
    'a spot': { search: '', route: '/api/lab/spot', from: toForm, ask: (page) => page.$('spot-form').dispatch('submit') },
    'a played decision': { search: HAND, route: '/api/lab/hand-spot', from: async () => {}, ask: (page) => pressIn(solvedBox(page), '턴') },
    'an edit': { search: '', route: '/api/lab/spot-edit', from: async (page) => { await toForm(page); page.$('spot-form').dispatch('submit'); await page.settled(); await solves(page); page.controller.openEditor(); await page.settled(); page.controller.resetAll(); }, ask: (page) => void page.controller.submitEdit() },
  };
  for (const [what, { search, route, from, ask }] of Object.entries(cases)) {
    const { svc } = solvedService();
    const page = await open(t, { svc, ...(search ? { search } : {}) });
    await from(page);
    svc.refusals[route] = { ok: false, code: 'GRID_LOCKED' };
    const held = svc.hold(route);
    ask(page);
    await held.reached;
    const { mode } = page.controller.state;
    page.$('tab-trainer').click();
    assert.notEqual(page.controller.state.mode, mode, what);
    assert.equal(page.controller.state.locked, false, what);
    // (nothing else that is asked meanwhile says so)
    held.go();
    await page.settled();
    assert.equal(page.controller.state.locked, true, what);
  }
});

test('S10: what a preflop solve is refused for leaves the screen with the rest of what the gate let through; another source chosen meanwhile, and the spot is not the form\'s', async (t) => {
  const refusals = [[{ ok: false, code: 'LAB_SPEC_INVALID', reason: 'preflop-line' }, '림프 팟은 먼저 벳하는 쪽을 정할 근거가 없어'], [{ ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' }, '프리플랍 풀이의 결과가 더 없습니다']];
  const leaves = { 'a cover': (page) => page.hide(), 'a lock': async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); }, 'another tab': (page) => page.$('tab-trainer').click() };
  for (const [answer, text] of refusals) for (const [how, leave] of Object.entries(leaves)) {
    const { svc } = solvedService();
    const page = await open(t, { svc });
    await preflopTab(page);
    page.press('이 레인지로 플랍부터 풀기');
    await page.settled();
    svc.refusals['/api/lab/spot'] = answer;
    page.pick('f-street', 'turn');
    page.$('spot-form').dispatch('submit');
    await page.settled();
    assert.ok(page.status().includes(text), `${how}: ${page.status()}`);
    await leave(page);
    assert.ok(!page.status().includes(text), `${how}: ${page.status()}`);
    assert.equal(page.controller.state.refused, null, how);
  }
  // back to the chart while the spot is being made: it is not put on screen, nor solved
  const { svc } = solvedService();
  const page = await open(t, { svc });
  await preflopTab(page);
  page.press('이 레인지로 플랍부터 풀기');
  await page.settled();
  page.pick('f-street', 'turn');
  const held = svc.hold('/api/lab/spot');
  page.$('spot-form').dispatch('submit');
  await held.reached;
  page.$('f-source-clear').click();
  held.go();
  await page.settled();
  assert.deepEqual([page.controller.state.spot, svc.sent('/api/lab/solve').length, page.controller.state.busy], [null, 0, false]);
  // and what a source was refused for goes with the source
  await preflopTab(page);
  page.press('이 레인지로 플랍부터 풀기');
  await page.settled();
  svc.refusals['/api/lab/spot'] = refusals[0][0];
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.ok(page.status().includes(refusals[0][1]));
  page.$('f-source-clear').click();
  assert.equal(page.status(), '');
});

test('S10: an edit of a spot of a preflop solve is asked for in its view: once that is left, what comes of it is not used; one that is seen is solved', async (t) => {
  for (const [how, leave] of Object.entries({ 'another tab': (page) => page.$('tab-trainer').click(), 'a cover': (page) => page.hide(), 'the chart again': (page) => page.$('f-source-clear').click(), 'it stays': null })) {
    const { svc } = solvedService();
    const page = await open(t, { svc });
    await preflopTab(page);
    page.press('이 레인지로 플랍부터 풀기');
    await page.settled();
    page.pick('f-street', 'turn');
    page.$('spot-form').dispatch('submit');
    await page.settled();
    await solves(page);
    const { spotId } = page.controller.state.spot;
    page.controller.openEditor();
    await page.settled();
    page.controller.resetAll();
    const before = svc.sent('/api/lab/solve').length;
    const held = svc.hold('/api/lab/spot-edit');
    void page.controller.submitEdit();
    await held.reached;
    leave?.(page);
    held.go();
    await page.settled();
    const { state } = page.controller;
    // (the scripted service says every edited spot is a flop's: it is put on screen, and solved when told)
    assert.deepEqual([state.spot.spotId === spotId, svc.sent('/api/lab/solve').length - before, state.busy], [leave !== null, 0, false], how);
  }
});

test('S10: a solve started for a hand waits its turn: once the page is locked, or its link is gone, it is not sent', async (t) => {
  for (const [how, meanwhile] of Object.entries({ 'a lock': null, 'another hand': (page) => void page.controller.openHand(GAME, 8), 'nothing': null })) {
    const { svc } = solvedService();
    const page = await open(t, { svc, search: HAND });
    pressIn(solvedBox(page), '턴');
    await page.settled();
    // (what the gate answers is settled as it is asked, and held)
    if (how === 'a lock') svc.locked = 'GRID_LOCKED';
    const gate = svc.hold('/api/lab/gate');
    page.checkGate();
    await gate.reached;
    pressIn(solvedBox(page), '이 판부터 풀기');
    meanwhile?.(page);
    gate.go();
    await page.settled();
    assert.equal(svc.sent('/api/lab/preflop-solve', 'POST').length, how === 'nothing' ? 1 : 0, how);
    assert.equal(page.controller.state.pre.starting, false, how);
  }
});

test('S10: a start for a hand that is not sent after all leaves the solve that was on the tab, with its stop', async (t) => {
  for (const left of [true, false]) {
    const { svc, pre } = solvedService();
    const page = await open(t, { svc, search: HAND });
    pre.state = 'running';
    page.$('tab-preflop').click();
    await page.settled();
    page.$('pre-form').dispatch('submit');
    await page.settled();
    const { solveId } = page.controller.state.pre.solve;
    assert.equal(page.$('pre-stop').hidden, false);
    page.$('tab-mine').click();
    await page.settled();
    pressIn(solvedBox(page), '턴');
    await page.settled();
    const gate = svc.hold('/api/lab/gate');
    page.checkGate();
    await gate.reached;
    pressIn(solvedBox(page), '이 판부터 풀기');
    if (left) page.$('tab-trainer').click();
    gate.go();
    await page.settled();
    page.$('tab-preflop').click();
    await page.settled();
    assert.equal(svc.sent('/api/lab/preflop-solve', 'POST').length, left ? 1 : 2, `left: ${left}`);
    assert.deepEqual([page.controller.state.pre.solve?.solveId === solveId, page.$('pre-stop').hidden], [left, false], `left: ${left}`);
  }
});

test('S10: the place is found taken after the hand was left: its start is not offered again on the preflop tab', async (t) => {
  for (const left of [true, false]) {
    const { svc, pre } = solvedService();
    const page = await open(t, { svc, search: HAND });
    pressIn(solvedBox(page), '턴');
    await page.settled();
    pre.occupied = 'c'.repeat(24);
    const held = svc.hold((route, body) => route === '/api/lab/preflop-solve' && body !== undefined);
    pressIn(solvedBox(page), '이 판부터 풀기');
    await held.reached;
    if (left) void page.controller.openHand(GAME, 8);
    held.go();
    await page.settled();
    page.$('tab-preflop').click();
    await page.settled();
    assert.equal([...page.$('lab-view').querySelectorAll('button')].some((b) => b.textContent === '그 풀이를 닫고 풀기') || page.view().includes('그 풀이를 닫고 풀기'), !left, `left: ${left}`);
  }
});

test('S10: the offer to start a hand\'s solve in the place of another goes with the hand', async (t) => {
  for (const left of [true, false]) {
    const { svc, pre } = solvedService();
    const page = await open(t, { svc, search: HAND });
    pressIn(solvedBox(page), '턴');
    await page.settled();
    pre.occupied = 'c'.repeat(24);
    pressIn(solvedBox(page), '이 판부터 풀기');
    await page.settled();
    assert.ok(page.view().includes('그 풀이를 닫고 풀기'), 'the place is another solve\'s: offered');
    if (left) await page.controller.openHand(GAME, 8);
    page.$('tab-mine').click();
    page.$('tab-preflop').click();
    await page.settled();
    assert.equal(page.view().includes('그 풀이를 닫고 풀기'), !left, `left: ${left}`);
  }
});

test('S10: the offer goes with the link it was made for: another decision of the hand linked since, its start never sent, does not keep it', async (t) => {
  const { svc, pre } = solvedService();
  const page = await open(t, { svc, search: HAND });
  pressIn(solvedBox(page), '턴');
  await page.settled();
  pre.occupied = 'c'.repeat(24);
  pressIn(solvedBox(page), '이 판부터 풀기');
  await page.settled();
  assert.ok(page.view().includes('그 풀이를 닫고 풀기'));
  page.$('tab-mine').click();
  await page.settled();
  pressIn(solvedBox(page), '플랍');
  await page.settled();
  // (the second start waits for its turn behind the gate's answer, and the tab is left before it comes)
  const gate = svc.hold('/api/lab/gate');
  page.checkGate();
  await gate.reached;
  pressIn(solvedBox(page), '이 판부터 풀기');
  page.$('tab-mine').click();
  gate.go();
  await page.settled();
  assert.equal(svc.sent('/api/lab/preflop-solve', 'POST').length, 1, 'the second start was not sent');
  await page.controller.openHand(GAME, 8);
  page.$('tab-preflop').click();
  await page.settled();
  assert.equal(page.view().includes('그 풀이를 닫고 풀기'), false);
});

test('S10: what a preflop solve let through is content by itself: a form\'s source, a hand\'s list and a link each leave with the gate and with the minute, nothing else on the page', async (t) => {
  const alone = {
    // (picked on the preflop tab, whose own content went as the tab was left)
    'a source': async (svc) => { const page = await open(t, { svc }); await preflopTab(page); page.press('이 레인지로 플랍부터 풀기'); await page.settled(); return [page, () => page.$('f-source-text').textContent, /BTN 레이즈 2\.1BB/, 'source']; },
    'a list': async (svc) => { const page = await open(t, { svc, search: HAND }); return [page, () => solvedBox(page).textContent, /턴/, 'solvedHand']; },
    'a link': async (svc, pre) => { const page = await open(t, { svc, search: HAND }); pressIn(solvedBox(page), '턴'); await page.settled(); pre.state = 'running'; pressIn(solvedBox(page), '이 판부터 풀기'); await page.settled(); return [page, () => page.view(), /핸드 7의 내 턴 결정을 풀 판입니다/, 'link']; },
  };
  const ends = { 'the gate': async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); }, 'the minute': async (page) => { page.endMinute(); } };
  for (const [what, make] of Object.entries(alone)) for (const [how, end] of Object.entries(ends)) {
    const { svc, pre } = solvedService();
    const [page, told, said, key] = await make(svc, pre);
    // (the flop's list of the hand is content too: what is looked at here is left alone)
    const others = page.controller.state;
    if (key === 'solvedHand') others.flopHand = null;
    assert.deepEqual([others.spot, others.refused, others.history, others.icm, others.flopHand, others.pre.summary, ...['source', 'solvedHand', 'link'].filter((one) => one !== key).map((one) => others[one])], Array(8).fill(null), what);
    assert.match(told(), said, what);
    await end(page);
    assert.doesNotMatch(told(), said, `${what}, ${how}`);
  }
});

test('S10: an offer made for the form\'s start is not one for a hand linked since', async (t) => {
  const { svc, pre } = solvedService();
  const page = await open(t, { svc, search: HAND });
  page.$('tab-preflop').click();
  await page.settled();
  pre.occupied = 'c'.repeat(24);
  page.$('pre-form').dispatch('submit');
  await page.settled();
  assert.ok(page.view().includes('그 풀이를 닫고 풀기'), 'the form\'s own');
  page.$('tab-mine').click();
  await page.settled();
  pressIn(solvedBox(page), '턴');
  await page.settled();
  const gate = svc.hold('/api/lab/gate');
  page.checkGate();
  await gate.reached;
  pressIn(solvedBox(page), '이 판부터 풀기');
  page.$('tab-mine').click();
  gate.go();
  await page.settled();
  page.$('tab-preflop').click();
  await page.settled();
  assert.equal(svc.sent('/api/lab/preflop-solve', 'POST').length, 1, 'the hand\'s start was not sent');
  assert.equal(page.view().includes('그 풀이를 닫고 풀기'), false);
});

test('S10: a lock and a cover take the list off with what its rows say; it is read again after', async (t) => {
  const { svc } = solvedService();
  const page = await open(t, { svc, search: HAND });
  pressIn(solvedBox(page), '턴');
  await page.settled();
  assert.match(solvedBox(page).textContent, /이 판부터 풀기/);
  page.hide();
  assert.deepEqual([solvedBox(page).hidden, solvedBox(page).textContent, page.controller.state.solvedHand], [true, '', null]);
  page.back();
  await page.settled();
  assert.equal(solvedBox(page).hidden, false);
  assert.doesNotMatch(solvedBox(page).textContent, /이 판부터 풀기/);
  svc.locked = 'GRID_LOCKED';
  page.checkGate();
  await page.settled();
  assert.deepEqual([solvedBox(page).hidden, solvedBox(page).textContent, page.controller.state.solvedHand], [true, '', null]);
  svc.locked = null;
  page.checkGate();
  await page.settled();
  assert.equal(solvedBox(page).hidden, false);
  // a list that could not be read says so, with a way to read it again
  svc.refusals['/api/lab/hand'] = { ok: false, code: 'REPLAY_BUSY' };
  page.$('tab-spot').click();
  await page.settled();
  page.$('tab-mine').click();
  await page.settled();
  for (const box of [page.$('flop-hand-panel'), solvedBox(page)]) if (buttonIn(box, '다시 읽기')) pressIn(box, '다시 읽기');
  await page.settled();
  assert.match(solvedBox(page).textContent, /턴 · 체크/);
});

// ---------------------------------------------------------------- a preset spot from an end of the solve
test('S9: from a flop end on the preflop tab to a spot: the form asks for the board, the line and the sizes alone; back to the chart it is what it was', async (t) => {
  const { svc } = solvedService();
  const page = await open(t, { svc });
  const HIDDEN = ['f-seated-field', 'f-pot-field', 'f-pair-field', 'f-bot-field', 'f-utility-field', 'f-depth-field', 'f-icm'];
  const shown = () => HIDDEN.filter((id) => !page.$(id).hidden);
  const usual = shown();
  assert.deepEqual([page.$('f-source').hidden, usual.includes('f-seated-field')], [true, true]);
  await preflopTab(page);
  assert.ok(svc.sent('/api/lab/preflop-node').every(({ body }) => body.ends === true));
  assert.match(page.view(), /플랍으로 · 팟 5\.7BB · 남은 스택 36\.9BB/);
  page.press('이 레인지로 플랍부터 풀기');
  await page.settled();
  assert.equal(page.controller.state.mode, 'spot');
  assert.deepEqual([page.$('f-source').hidden, shown()], [false, []]);
  assert.match(page.$('f-source-text').textContent, /3인 · 스택 40BB\(모든 좌석 같음\) · BB 앤티 100% · 칩 EV.*BTN 레이즈 2\.1BB → SB 폴드 → BB 콜 · 팟 5\.7BB/);
  page.pick('f-street', 'turn');
  page.pick('f-flop', 'xx');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual(svc.sent('/api/lab/spot')[0].body, { preflop: { id: svc.sent('/api/lab/preflop-node')[0].body.id, history: '0r210 1f 2c' }, street: 'turn', flopLine: 'xx', tree: 'light' });
  page.pick('f-street', 'flop');
  assert.equal(page.$('f-depth-field').hidden, true, 'the depth is the solve\'s');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual(Object.keys(svc.sent('/api/lab/spot')[1].body), ['preflop', 'street', 'tree']);
  // the solve is gone: said so, and the form is the chart's again
  svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' };
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.match(page.status(), /프리플랍 풀이의 결과가 더 없습니다/);
  assert.deepEqual([page.controller.state.source, page.$('f-source').hidden], [null, true]);
  page.pick('f-street', 'turn');
  assert.deepEqual(shown(), usual);
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.ok(Object.hasOwn(svc.sent('/api/lab/spot').at(-1).body, 'seated'));
});

test('S10: an end no spot is made from says why and has no button: three seats, a result in prize money, one that stopped at its limit', async (t) => {
  for (const [change, why] of [[(pre) => { pre.end = { seats: 3, pot: 8, behind: 36 }; }, /세 좌석이 가는 플랍은 풀지 않습니다/], [(pre) => { pre.summary = summaryOf({ converged: false, claim: false }); }, /목표 이득에 닿지 못한 결과에서는/],
    [(pre) => { pre.summary = summaryOf({ utility: { kind: 'icm', prizes: [5000, 3000, 2000], outcome: 'icm-outcome-v1' } }); }, /상금 구조로 푼 결과에서는/]]) {
    const { svc, pre } = solvedService();
    change(pre);
    const page = await open(t, { svc });
    await preflopTab(page);
    assert.match(page.view(), why);
    assert.equal([...page.$('lab-view').querySelectorAll('button')].some((b) => /플랍부터 풀기/.test(b.textContent)), false);
    void page.controller.takeSource(1);
    assert.equal(page.controller.state.source, null);
  }
  // refusals of the service reach the screen in their own words
  const { svc } = solvedService();
  const page = await open(t, { svc });
  await preflopTab(page);
  page.press('이 레인지로 플랍부터 풀기');
  await page.settled();
  for (const [reason, words] of Object.entries({ 'preflop-line': /체크-체크만/, 'preflop-unconverged': /목표 이득에 닿지 못했습니다/, 'preflop-end': /두 좌석이 플랍에 가는 자리가 아닙니다/, 'preflop-icm': /상금 구조\(ICM\)로 푼/ })) for (const street of ['turn', 'flop']) {
    page.pick('f-street', street);
    svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_SPEC_INVALID', reason };
    page.$('spot-form').dispatch('submit');
    await page.settled();
    assert.match(page.status(), words, `${reason} ${street}`);
  }
});

// ---------------------------------------------------------------- what the page says
const CHARTY = /기준표 v3|기준표에서|기준표와|기준표 내용|100BB 현금|100BB 기준표|열람으로 기록|기록됩니다|기록에도 남습니다|확인하지 못했습니다/;
const everything = (page) => [page.view(), page.status(), page.$('lab-honesty').textContent, ...['help-post-solve', 'help-post-edit', 'help-post-mine', 'help-record', 'range-editor', 'f-source', 'solved-hand-panel'].map((id) => (page.$(id).hidden ? '' : page.$(id).textContent))].join('\n');
test('S9: while a spot of a preflop solve is on screen nothing says it is the chart\'s, every simplification of the solve has its sentence, and an answer is said to be kept nowhere; a spot of the chart after it is worded as ever', async (t) => {
  const { svc } = solvedService();
  const page = await open(t, { svc });
  const helpBefore = ['help-post-solve', 'help-post-edit', 'help-post-mine', 'help-record'].map((id) => page.$(id).textContent);
  await preflopTab(page);
  page.press('이 레인지로 플랍부터 풀기');
  await page.settled();
  page.pick('f-street', 'turn');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  await solves(page);
  assert.doesNotMatch(everything(page), CHARTY);
  assert.equal(page.$('lab-honesty').textContent, LAB_SOLVED_HONESTY_KO);
  assert.match(page.view(), /레인지: 프리플랍 풀이의 결과/);
  assert.match(page.view(), /푼 플랍 전략이 아닙니다/);
  assert.match(page.view(), /접은 좌석의 카드 제거를 반영하지 않습니다/);
  for (const label of [...LABELS, 'three-seat-flop-pair-equity', 'no-equilibrium-guarantee']) assert.ok(page.view().includes(abstractionLine(label)), label);
  assert.match(page.$('help-record').textContent, /트레이너의 답도 남기지 않습니다/);
  // the editor opens on it, and an edit of one side says so of that side
  assert.ok([...page.$('lab-view').querySelectorAll('button')].some((b) => b.textContent === '레인지 편집'));
  // a question: graded, and said to be counted in this window alone
  page.$('tab-trainer').click();
  await page.settled();
  assert.match(page.view(), /내 자리/);
  page.press('체크');
  await page.settled();
  assert.ok(svc.sent('/api/lab/grade').length === 1 && svc.sent('/api/lab/answer').length === 0);
  assert.ok(page.view().includes(LAB_WINDOW_ONLY_KO));
  assert.doesNotMatch(page.view().replace(/저장된 트레이너 기록[\s\S]*/, ''), CHARTY);
  // the chart's again
  page.$('tab-spot').click();
  await page.settled();
  page.$('f-source-clear').click();
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.equal(page.$('lab-honesty').textContent, LAB_HONESTY_KO);
  assert.match(page.view(), /기준표 v3 \+ 공개 행동 휴리스틱/);
  assert.deepEqual(['help-post-solve', 'help-post-edit', 'help-post-mine', 'help-record'].map((id) => page.$(id).textContent), helpBefore);
});

test('S9: a played hand says both the sizes it had and those that were solved, of the flop it came to and not of this street; the chart\'s sentences are as they were', async () => {
  const context = { origin: 'replay', seated: 2, potType: 'srp', positions: ['BB', 'SB'], tree: 'light', ranges: RANGES };
  const spec = { street: 'river', pot: 30, stack: 20, tree: {} };
  const { lines, simplified, caveat, kept, solved } = rangeSourceTexts(context, spec);
  assert.deepEqual([solved, caveat, kept], [true, null, LAB_WINDOW_ONLY_KO]);
  const said = lines.join('\n');
  assert.match(said, /프리플랍 크기: 오픈 실제 3\.4BB, 푼 판 3BB/);
  assert.match(said, /플랍에 들어갈 때의 팟·남은 스택이 푼 판\(팟 7BB·남은 스택 34\.5BB\)과 다릅니다\. 팟과 스택은 실제 값으로 풀고 레인지만/);
  assert.match(said, /시작 팟 30BB · 남은 스택 20BB/);
  assert.match(said, /SB 레이즈 3BB → BB 콜/);
  assert.doesNotMatch(said, /시작 스택: SB/, 'what is the same is not said to differ');
  assert.doesNotMatch(said, /카드 제거/, 'nobody folded');
  assert.deepEqual(simplified, LABELS.map((label) => abstractionLine(label)));
  // the last pot the same with another opening size: the sizes are said all the same; stacks that were cut too
  const same = rangeSourceTexts({ ...context, ranges: { ...RANGES, played: { ...RANGES.played, stacks: [{ position: 'SB', chips: 10200, solved: 100 }, { position: 'BB', chips: 10000, solved: 100 }], pot: { chips: 700, solved: 7 }, behind: { chips: 3400, solved: 34 } } } }, spec).lines.join('\n');
  assert.match(same, /오픈 실제 3\.4BB/);
  assert.match(same, /시작 스택: SB 실제 102BB, 푼 판 100BB/);
  assert.doesNotMatch(same, /플랍에 들어갈 때/);
  // an edit of one side, and of both
  const edits = [[true, false], [false, true], [true, true]].map((edited) => { const texts = rangeSourceTexts({ ...context, edited, lines: [] }, spec); return `${texts.lines.find((line) => line.startsWith('레인지:'))} / ${texts.editedNote}`; });
  assert.deepEqual(edits.map((one) => [/BB 직접 고침/.test(one), /SB 직접 고침/.test(one), /두 쪽 모두 직접 고침/.test(one)]), [[true, false, false], [false, true, false], [false, false, true]]);
  assert.match(edits[0], /BB의 레인지는 직접 고친 값이고, SB의 레인지는 프리플랍 풀이의 결과입니다/);
  assert.doesNotMatch(edits.join('\n'), /기준표/);
  // what is said of the weights is said of the range that came from the solve alone
  const weights = (street, method, edited) => rangeSourceTexts({ ...context, seated: 3, ranges: { ...RANGES, method, played: undefined, seats: 3, stacksBb: [40, 40, 40], history: '0r210 1f 2c' }, edited, lines: [] }, { ...spec, street }).lines.filter((line) => /무게|카드 제거/.test(line));
  assert.deepEqual([[false, false], [true, false], [false, true], [true, true]].map((edited) => weights('flop', undefined, edited).map((line) => line.split(/ 무게는| 포스트플랍/)[0])),
    [['레인지의', '옮긴 두 레인지와'], ['SB의 레인지의', '옮긴 레인지와'], ['BB의 레인지의', '옮긴 레인지와'], ['포스트플랍 풀이에는 접은 좌석의 카드 제거를 반영하지 않습니다(두 레인지 사이의 카드는 셉니다)']]);
  assert.deepEqual([[false, false], [true, false], [false, true], [true, true]].map((edited) => weights('turn', 'coach', edited).filter((line) => line.includes('다시 어림한')).map((line) => line.split(' 플랍')[0])), [['두 레인지는'], ['SB의 레인지는'], ['BB의 레인지는'], []]);
  // nor does the help say of an edited spot that its ranges are the solve's
  const { help } = rangeSourceTexts({ ...context, edited: [true, true], lines: [] }, spec);
  assert.match(help['help-record'][1], /기준표의 레인지를 쓰지 않으므로/);
  assert.doesNotMatch(help['help-record'][1], /레인지는 프리플랍 풀이의 결과/);
  // two sizes that differ by less than is told are told to as many places as tell them apart (a stack is rarely a round number of blinds)
  const fine = rangeSourceTexts({ ...context, ranges: { ...RANGES, played: { blind: 30000, stacks: [{ position: 'SB', chips: 1200147, solved: 40 }, { position: 'BB', chips: 469000, solved: 15.63 }], raises: [{ name: 'open-size', chips: 90003, solved: 3 }], pot: { chips: 210006, solved: 7 }, behind: { chips: 1035000, solved: 34.5 } } } }, spec).lines.join('\n');
  assert.match(fine, /SB 실제 40\.0049BB, 푼 판 40BB · BB 실제 15\.6333BB, 푼 판 15\.63BB$/m);
  assert.match(fine, /오픈 실제 3\.0001BB, 푼 판 3BB/);
  assert.match(fine, /푼 판\(팟 7BB·남은 스택 34\.5BB\)과 다릅니다/);
  // either of the two as the flop came is enough
  for (const [pot, behind, said] of [[701, 3400, true], [700, 3401, true], [700, 3400, false]]) {
    const told = rangeSourceTexts({ ...context, ranges: { ...RANGES, played: { ...RANGES.played, pot: { chips: pot, solved: 7 }, behind: { chips: behind, solved: 34 } } } }, spec).lines.join('\n');
    assert.equal(/플랍에 들어갈 때의 팟·남은 스택이 푼 판\(팟 7BB·남은 스택 34BB\)과 다릅니다/.test(told), said, `${pot} ${behind}`);
  }
  // a flop has the solve's own weights; a table of more seats says whose cards are not counted
  const flop = rangeSourceTexts({ ...context, seated: 6, ranges: { ...RANGES, method: undefined, played: undefined, seats: 6, stacksBb: Array(6).fill(100), history: '0f 1f 2f 3r230 4f 5c' } }, { ...spec, street: 'flop' }).lines.join('\n');
  assert.match(flop, /플랍까지 온 비율 그대로/);
  assert.match(flop, /접은 좌석의 카드 제거/);
  assert.match(flop, /BTN 레이즈 2\.3BB → SB 폴드 → BB 콜/);
  const chart = rangeSourceTexts({ origin: 'preset', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: 'light' }, spec);
  assert.deepEqual([chart.solved, chart.honesty, chart.help, chart.kept, chart.simplified], [false, LAB_HONESTY_KO, null, null, []]);
});

test('S9, #521: the ranges of a solve are of two players: a form that was at three asks for the solve\'s spot, and is at three again once the chart is back, with what may be picked of the street as it is by then', async (t) => {
  const { svc } = solvedService({ presets: { ...CAPABLE, threeway: { ...threewayPresetOptions(), takes: THREEWAY_TAKES } } });
  const page = await open(t, { svc });
  const THREE = ['f-three', 'f-three-flop-field'];
  const seen = (ids) => ids.map((id) => !page.$(id).hidden);
  page.pick('f-street', 'river');
  page.pick('f-players', '3');
  assert.deepEqual([seen(THREE), seen(['f-players-field', 'f-pot-field', 'f-pair-field', 'f-tree-field'])], [[true, true], [true, false, false, false]]);
  const offered = () => [...page.$('f-three-tree').children].map(({ value, disabled }) => `${value}${disabled ? ' (not taken)' : ''}`).concat([...page.$('f-three-depth').children].map(({ value, disabled }) => `${value}${disabled ? ' (not taken)' : ''}`));
  const river = offered();
  await preflopTab(page);
  page.press('이 레인지로 플랍부터 풀기');
  await page.settled();
  // of two players, whatever was picked: its own fields but for the ones the solve says, and none of the three's
  assert.deepEqual([seen(['f-three']), seen(['f-players-field', 'f-pot-field', 'f-pair-field', 'f-seated-field', 'f-depth-field', 'f-utility-field'])], [[false], [false, false, false, false, false, false]]);
  assert.deepEqual([seen(['f-tree-field', 'f-source']), page.$('f-tree').disabled, page.$('f-three-tree').disabled], [[true, true], false, true]);
  page.pick('f-street', 'flop');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const [asked] = svc.sent('/api/lab/spot');
  assert.deepEqual(Object.keys(asked.body), ['preflop', 'street', 'tree']);
  // on the trainer's tab too it is a form of two
  page.controller.setMode('trainer');
  await page.settled();
  assert.equal(page.$('spot-submit').disabled, false);
  page.controller.setMode('spot');
  await page.settled();
  assert.equal(page.$('lab-honesty').textContent, LAB_SOLVED_HONESTY_KO);
  page.$('f-source-clear').dispatch('click');
  await page.settled();
  assert.deepEqual([seen(THREE), seen(['f-players-field', 'f-pot-field', 'f-pair-field', 'f-seated-field', 'f-tree-field'])], [[true, false], [true, false, false, true, false]], 'at three again, on the flop');
  assert.notDeepEqual(offered(), river, 'what is taken on the flop is not what is on the river');
  const fresh = offered();
  page.pick('f-street', 'turn');
  page.pick('f-street', 'flop');
  assert.deepEqual(offered(), fresh);
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const last = svc.sent('/api/lab/spot').at(-1).body;
  assert.deepEqual([last.players, last.street, Object.hasOwn(last, 'preflop')], [3, 'flop', false]);
});
