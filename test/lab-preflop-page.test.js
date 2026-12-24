// #498 PR-B1: the lab page's preflop tab as the user sees it. The page is mounted on a small DOM built from the elements lab.html
// gives an id, against a scripted fetch (the routes the service gives the page). What is checked: the tab is offered only by a
// service that says so; the help and the honesty line are the tab's own; the real form sends what it says, the refusals of what is
// not taken yet are said in their own words; the summary, its claim and its simplifications; the grid, a picked class and the way
// down; the progress and the stop through a lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mountLab } from '../server/drill-public/lab.js';
import { LAB_HONESTY_KO, PREFLOP_HONESTY_KO, abstractionLine } from '../server/drill-public/lab-format.js';
import { startReplayHeartbeat } from '../server/drill-public/replay-library-state.js';
import { createMiniDocument } from './helpers/mini-dom.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { createLabService } from '../tools/lab-service.js';

const TOKEN = 'pre-page-token';
const HTML = fs.readFileSync(new URL('../server/drill-public/lab.html', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(predicate, what, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) assert.fail(`never: ${what}`); await sleep(2); }
}
const PRESETS = { ok: true, seated: [6], potTypes: ['srp'], streets: ['river'], lines: ['xx'], trees: { light: {} }, pairs: { 6: [] }, boardCards: { flop: 3, turn: 4, river: 5 },
  limits: { maxIterations: 1000 }, pushFold: { tables: { pair: 'present', triple: 'missing', tripleFile: 'allin3-v1.bin', build: ['node tools/build-allin-tables.js --table 3 --part 1/8'] } },
  preflop: { seats: { min: 2, max: 9 }, stacksBb: { min: 15, max: 100 }, ante: { min: 10, max: 100 }, deadlines: { headsUp: 60_000, more: 480_000, graceMs: 60_000 } } };
const ID = `preflop-${'a'.repeat(24)}`;
const META = (state, extra = {}) => ({ solveId: ID, specHash: 'f'.repeat(64), state, phase: state === 'running' ? 'iterating' : null, iteration: state === 'done' ? 150 : 7,
  maxIterations: state === 'running' ? 3000 : null, elapsedMs: 1200, limitMs: 60_000, code: null, ...extra });
const SUMMARY = (extra = {}) => ({ specHash: 'f'.repeat(64), seats: 2, stacksBb: [100, 100], anteBbPercent: 0, iterations: 150, converged: true, stopReason: 'converged', gainTarget: 0.009,
  gains: [0.004, 0.0031], exploitability: 0.00355, ev: [-0.125, 0.125], claim: true, abstraction: ['tree-v1', 'eqr-v1-uncalibrated'], positions: ['SB', 'BB'], root: 0, ...extra });
const RANKS = 'AKQJT98765432';
const NAMES = RANKS.split('').flatMap((a, r) => RANKS.split('').map((b, c) => (r === c ? `${a}${a}` : `${RANKS[Math.min(r, c)]}${RANKS[Math.max(r, c)]}${r < c ? 's' : 'o'}`)));
const node = (index, position, history, actions, strategyOf) => ({ index, seat: position === 'SB' ? 0 : 1, position, history, actions,
  classes: Object.fromEntries(NAMES.map((cls) => [cls, cls === '72o' ? { mass: 0, strategy: actions.map(() => 0), value: null } : { mass: cls === 'AA' ? 1 : 0.5, strategy: strategyOf(cls), value: cls === 'AA' ? 3.25 : 0.1 }])) });
const NODES = {
  0: node(0, 'SB', '', [{ code: 'f', label: '폴드', child: null }, { code: 'l', label: '림프', child: 1 }, { code: 'r250', label: '레이즈 2.5BB', child: 2 }], (cls) => (cls === 'AA' ? [0, 0, 1] : [0.2, 0.3, 0.5])),
  2: node(2, 'BB', '0r250', [{ code: 'f', label: '폴드', child: null }, { code: 'c', label: '콜', child: null }, { code: 'a', label: '올인', child: 7 }], () => [0.1, 0.6, 0.3]),
};
const nodeAnswer = (path, init) => { const { node: index } = JSON.parse(init.body); return NODES[index] ? { ok: true, node: NODES[index] } : { ok: false, code: 'LAB_SPEC_INVALID' }; };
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
    target.addEventListener = (type, handler, options) => { if (!handlers.has(type)) handlers.set(type, []); handlers.get(type).push({ handler, once: options?.once === true }); };
    target.fire = (type, event = {}) => { for (const entry of [...(handlers.get(type) ?? [])]) { if (entry.once) handlers.set(type, handlers.get(type).filter((o) => o !== entry)); entry.handler({ type, ...event }); } };
    return target;
  };
  events(doc);
  doc.visibilityState = 'visible';
  doc.defaultView = events({});
  return doc;
}

async function open(t, { script = {}, presets = PRESETS } = {}) {
  const doc = buildPage();
  const sent = [];
  const deadlines = [];
  const fetcher = async (pathname, init) => {
    sent.push({ path: pathname, method: init.method, body: init.body ? JSON.parse(init.body) : undefined });
    const route = pathname.split('?')[0];
    let body;
    if (route === '/api/lab/presets') body = presets;
    else if (route === '/api/lab/gate') body = typeof script.gate === 'function' ? await script.gate() : script.gate ?? { ok: true, locked: false };
    else if (route === '/api/health' || route === '/api/replay-heartbeat') body = { ok: true };
    else { const reply = script[route]; body = typeof reply === 'function' ? await reply(pathname, init) : reply ?? { ok: false, code: 'NOT_FOUND' }; }
    return { ok: body.ok === true, status: body.ok === true ? 200 : 400, json: async () => body };
  };
  const location = { href: `http://127.0.0.1:1/lab.html#token=${TOKEN}`, reload() {} };
  const repeats = [];
  const paintErrors = [];
  const controller = mountLab({ doc, location, history: { replaceState() {} }, fetcher,
    controllerOptions: { setTimer: (fn) => setTimeout(fn, 2), clearTimer: (id) => clearTimeout(id), setDeadline: (fn) => { const e = { fn, live: true }; deadlines.push(e); return e; }, clearDeadline: (e) => { e.live = false; },
      onPaintError: (error) => paintErrors.push(error), random: () => 0 },
    every: (fn) => { repeats.push(fn); return repeats.length; }, stopEvery() {},
    heartbeat: (options) => startReplayHeartbeat({ ...options, setInterval: () => 'beat', clearInterval() {} }) });
  t.after(() => doc.defaultView.fire('pagehide', { persisted: false }));
  t.after(() => assert.deepEqual(paintErrors.map((e) => e.stack), [], 'no paint threw'));
  const $ = (id) => doc.getElementById(id);
  await until(() => $('f-seated').children.length > 0, 'the presets arrived');
  return {
    doc, $, controller, sent, repeats, paintErrors,
    view: () => $('lab-view').textContent,
    cells: () => $('lab-view').querySelectorAll('.lab-cell'),
    buttons: () => [...$('lab-view').querySelectorAll('button')].map((b) => b.textContent),
    press: (label) => { const b = [...$('lab-view').querySelectorAll('button')].find((n) => n.textContent === label); assert.ok(b, `no "${label}" button`); b.click(); },
    endMinute: () => { for (const e of deadlines.filter((d) => d.live)) { e.live = false; e.fn(); } },
    posts: (route) => sent.filter((r) => r.path === route && r.method === 'POST'),
  };
}


const POSTFLOP_HELP = ['help-post-solve', 'help-post-edit', 'help-post-flop', 'help-post-distance', 'help-post-value', 'help-post-gap', 'help-post-novalue', 'help-post-mine'];

test('the tab is there only when the service offers it; its honesty line and help are its own, and the postflop help is not on it', async (t) => {
  const old = await open(t, { presets: { ...PRESETS, preflop: undefined } });
  assert.equal(old.$('tab-preflop').hidden, true, 'a service of before the tab: hidden');
  const page = await open(t);
  assert.equal(page.$('tab-preflop').hidden, false);
  assert.equal(page.$('pre-form').hidden, true);
  for (const id of POSTFLOP_HELP) assert.equal(page.$(id).hidden, false, id);
  assert.equal(page.$('help-pre').hidden, true);
  page.$('tab-preflop').click();
  assert.equal(page.$('pre-form').hidden, false);
  assert.equal(page.$('spot-form').hidden, true);
  assert.equal(page.$('solve-panel').hidden, true);
  assert.equal(page.$('lab-honesty').textContent, PREFLOP_HONESTY_KO);
  assert.equal(page.$('help-pre').hidden, false);
  for (const id of POSTFLOP_HELP) assert.equal(page.$(id).hidden, true, id);
  assert.equal(page.$('help-pf').hidden, true);
  assert.equal(page.$('pre-stacks').querySelectorAll('input').length, 2);
  assert.match(page.view(), /"풀기"를 누르세요/);
  page.$('tab-spot').click();
  assert.equal(page.$('lab-honesty').textContent, LAB_HONESTY_KO);
  for (const id of POSTFLOP_HELP) assert.equal(page.$(id).hidden, false, id);
});

test('the service of this change offers the tab; the same presets without it (a service of before) leave it hidden', async (t) => {
  const service = createLabService({ storeDir: createOwnedTempDir('lab-preflop-page') });
  t.after(() => service.dispose());
  const presets = { ok: true, ...service.presets() };
  assert.deepEqual(Object.keys(presets.preflop).sort(), ['ante', 'deadlines', 'seats', 'stacksBb']);
  const page = await open(t, { presets });
  assert.equal(page.$('tab-preflop').hidden, false);
  const { preflop, ...before } = presets;
  assert.ok(preflop);
  const old = await open(t, { presets: before });
  assert.equal(old.$('tab-preflop').hidden, true);
  assert.equal(old.$('tab-pushfold').hidden, false, 'the other tabs are the service\'s as before');
});

test('the form sends what it says; stacks that differ and prizes come back in the tab\'s own words; what it can see is wrong is not sent', async (t) => {
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => {
    const body = JSON.parse(init.body);
    if (new Set(body.stacksBb).size > 1) return { ok: false, code: 'PREFLOP_UNSUPPORTED', reason: 'stacks' };
    return body.payouts !== null ? { ok: false, code: 'PREFLOP_UNSUPPORTED', reason: 'payouts' } : { ok: false, code: 'LAB_BUSY' };
  } } });
  page.$('tab-preflop').click();
  const inputs = () => [...page.$('pre-stacks').querySelectorAll('input')];
  inputs()[1].value = '90';
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('좌석마다'), 'the stacks refusal');
  assert.deepEqual(page.posts('/api/lab/preflop-solve')[0].body, { seats: 2, stacksBb: [100, 90], anteBbPercent: 0, payouts: null });
  assert.match(page.view(), /이 판은 아직 프리플랍 풀이가 받지 않습니다\. 좌석마다 스택이 다릅니다\. 다음 단계에서 지원합니다\./);
  page.$('pre-seats').value = '3'; page.$('pre-seats').dispatch('change');
  assert.equal(inputs().length, 3);
  page.$('pre-equal').click();
  assert.deepEqual(inputs().map((input) => input.value), ['100', '100', '100']);
  page.$('pre-payouts').value = 'sng-50-30-20'; page.$('pre-payouts').dispatch('change');
  page.$('pre-ante').checked = true; page.$('pre-ante').dispatch('change');
  assert.equal(page.$('pre-ante-field').hidden, false);
  page.$('pre-ante-pct').value = '50';
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('상금 구조'), 'the payouts refusal');
  assert.deepEqual(page.posts('/api/lab/preflop-solve')[1].body, { seats: 3, stacksBb: [100, 100, 100], anteBbPercent: 50, payouts: 'sng-50-30-20' });
  assert.match(page.view(), /이 판은 아직 프리플랍 풀이가 받지 않습니다\. 상금 구조의 ICM 은 아직 풀지 않습니다\. 다음 단계에서 지원합니다\./);
  assert.doesNotMatch(page.view(), /좌석마다/);
  // What the form can see is wrong: not sent.
  page.$('pre-ante-pct').value = '5';
  page.$('pre-form').dispatch('submit');
  assert.match(page.$('pre-error').textContent, /앤티/);
  page.$('pre-ante-pct').value = '50';
  inputs()[0].value = '14.5';
  page.$('pre-form').dispatch('submit');
  assert.match(page.$('pre-error').textContent, /15~100BB/);
  assert.equal(page.posts('/api/lab/preflop-solve').length, 2);
});

test('a solve: its progress and stop, then the summary with its claim, the seats, the exploitability and every simplification; the grid and the way down', async (t) => {
  let looks = 0;
  const page = await open(t, { script: {
    '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('starting') }
      : (looks += 1) < 3 ? { ok: true, preflop: META('running') } : { ok: true, preflop: META('done'), summary: SUMMARY() }),
    '/api/lab/preflop-node': nodeAnswer,
  } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.$('pre-line').textContent.includes('반복하는 중'), 'the progress line');
  assert.match(page.$('pre-line').textContent, /반복 7\/3000 · 1\.2초 경과/);
  assert.equal(page.$('pre-stop').hidden, false);
  assert.equal(page.$('pre-submit').disabled, true, 'one solve at a time');
  assert.doesNotMatch(page.view(), /EV/, 'a live solve shows no value');
  await until(() => page.cells().length === 169, 'the grid');
  assert.equal(page.$('pre-stop').hidden, true);
  assert.match(page.$('pre-line').textContent, /풀이 완료 · 반복 150/);
  const view = page.view();
  assert.match(view, /이 모델에서 이득 ≤ 0\.01BB/);
  assert.match(view, /2인 · 스택 100BB\(모든 좌석 같음\) · 앤티 없음 · 칩 EV/);
  assert.match(view, /SB-0\.13BB0\.0040BB/);
  assert.match(view, /BB\+0\.13BB0\.0031BB/);
  assert.match(view, /착취 가능성 0\.0036BB\/핸드/);
  for (const label of SUMMARY().abstraction) assert.ok(view.includes(abstractionLine(label)), label);
  assert.match(view, /보정 전/);
  assert.match(view, /첫 행동 · SB의 결정/);
  // The grid: cells found by their class names, a class that does not come here faint, a picked class its shares and its value.
  assert.equal(page.cells()[0].dataset.labCell, 'pre:0:AA');
  assert.match(page.cells()[0].title, /AA: 레이즈 2\.5BB 100%/);
  const offsuit = [...page.cells()].find((cell) => cell.dataset.labCell === 'pre:0:72o');
  assert.ok(offsuit.className.includes('is-absent'));
  page.cells()[0].click();
  assert.match(page.view(), /이 자리에서 AA의 EV \+3\.25BB/);
  // An action that ends the hand has no way down; one that a decision follows has.
  assert.match(page.view(), /폴드여기서 끝/);
  page.press('이 행동 뒤');
  await until(() => page.cells()[0]?.dataset.labCell === 'pre:1:AA' || page.view().includes('찾을 수') || page.view().includes('입력을 확인'), 'the limp node');
  assert.deepEqual(page.posts('/api/lab/preflop-node').map((r) => r.body), [{ id: ID, node: 0 }, { id: ID, node: 1 }]);
});

test('no claim for a solve that did not converge, or whose gains are over the line whatever the service said; no exploitability above two seats', async (t) => {
  for (const [extra, claimed] of [[{ converged: false, claim: false, stopReason: 'maxIterations' }, false], [{ claim: true, gains: [0.004, 0.02] }, false], [{ claim: true, converged: false }, false], [{}, true]]) {
    const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') } : { ok: true, preflop: META('done'), summary: SUMMARY(extra) }),
      '/api/lab/preflop-node': nodeAnswer } });
    page.$('tab-preflop').click();
    page.$('pre-form').dispatch('submit');
    await until(() => page.cells().length === 169, 'the grid');
    assert.equal(/이 모델에서 이득 ≤ 0\.01BB/.test(page.view()), claimed, JSON.stringify(extra));
    assert.equal(/덜 풀림/.test(page.view()), !claimed, JSON.stringify(extra));
  }
  const three = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') }
    : { ok: true, preflop: META('done'), summary: SUMMARY({ seats: 3, stacksBb: [100, 100, 100], gains: [0.004, 0.003, 0.002], ev: [0.1, -0.05, -0.05], exploitability: null, positions: ['BTN', 'SB', 'BB'],
      abstraction: ['tree-v1', 'triple-table-sampled', 'no-equilibrium-guarantee', 'a-label-of-later'] }) }), '/api/lab/preflop-node': nodeAnswer } });
  three.$('tab-preflop').click();
  three.$('pre-form').dispatch('submit');
  await until(() => three.cells().length === 169, 'the grid');
  assert.doesNotMatch(three.view(), /착취 가능성/);
  assert.match(three.view(), /균형 보장이 없습니다/);
  assert.match(three.view(), /단순화: a-label-of-later/, 'a label the page does not know is still said');
});

test('a lock: the content comes off, the progress line and the stop stay; a refused authorization takes them off too', async (t) => {
  let locked = false;
  const page = await open(t, { script: {
    '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('starting') } : locked ? { ok: false, code: 'GRID_LOCKED' } : { ok: true, preflop: META('running') }),
    '/api/lab/preflop-stop': { ok: true, preflop: META('stopped') },
  } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.$('pre-line').textContent.includes('반복하는 중'), 'the progress line');
  locked = true;
  await until(() => page.view().includes('측정') || page.$('lab-view').querySelectorAll('button').length > 0 && page.controller.state.locked, 'the lock');
  assert.equal(page.controller.state.locked, true);
  assert.match(page.$('pre-line').textContent, /반복하는 중/);
  assert.equal(page.$('pre-stop').hidden, false);
  page.$('pre-stop').click();
  await until(() => page.posts('/api/lab/preflop-stop').length === 1, 'the stop');
  await until(() => page.$('pre-line').textContent.includes('중지했습니다'), 'stopped');
  assert.match(page.$('pre-line').textContent, /값은 보이지 않습니다/);
  // A refused authorization: nothing of the tab stays.
  const lost = await open(t, { script: {
    '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('starting') } : { ok: false, code: 'UNAUTHORIZED' }),
  } });
  lost.$('tab-preflop').click();
  lost.$('pre-form').dispatch('submit');
  await until(() => lost.controller.authLost(), 'the refusal');
  await until(() => lost.$('pre-line').textContent === '' && lost.$('pre-stop').hidden, 'the line and the stop gone');
});

test('a result that is gone: said so, with a way to solve it again as it was asked', async (t) => {
  let starts = 0;
  const page = await open(t, { script: {
    '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? ((starts += 1), { ok: true, preflop: META('done') }) : { ok: false, code: 'LAB_NOT_FOUND', reason: 'gone' }),
  } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('결과가 더 이상 없습니다'), 'the notice');
  assert.match(page.view(), /결과가 더 이상 없습니다 — 다시 풀기/);
  page.press('다시 풀기');
  await until(() => starts === 2, 'asked again');
  assert.deepEqual(page.posts('/api/lab/preflop-solve')[1].body, page.posts('/api/lab/preflop-solve')[0].body);
});
