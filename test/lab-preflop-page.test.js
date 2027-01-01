// #498 PR-B1: the lab page's preflop tab as the user sees it. The page is mounted on a small DOM built from the elements lab.html
// gives an id, against a scripted fetch (the routes the service gives the page). What is checked: the tab is offered only by a
// service that says so; the help and the honesty line are the tab's own; the real form sends what it says, the refusals of what is
// not taken yet are said in their own words; the summary, its claim and its simplifications; the grid, a picked class and the way
// down; the progress and the stop through a lock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mountLab } from '../server/drill-public/lab.js';
import { LAB_HONESTY_KO, PREFLOP_HONESTY_KO, abstractionLine } from '../server/drill-public/lab-format.js';
import { startReplayHeartbeat } from '../server/drill-public/replay-library-state.js';
import { createMiniDocument } from './helpers/mini-dom.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';
import { createLabService } from '../tools/lab-service.js';
import { summaryOf } from '../training/preflop-solver/lab-view.js';
import { icmResults, requestOf } from './helpers/preflop-icm-results.mjs';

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

async function open(t, { script = {}, presets = PRESETS, mount = mountLab } = {}) {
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
  const controller = mount({ doc, location, history: { replaceState() {} }, fetcher,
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
  // (#498 PR-B2a) the tab says it takes a stack per seat, in its own words (not only as the constant it imports)
  // (#498 PR-B2b) and that it solves prize structures with ICM, in their own unit
  assert.match(page.$('lab-honesty').textContent, /^프리플랍 풀이는 좌석마다 15~100BB인 판을 칩 EV 또는 ICM\(상금 구조\)으로/);
  assert.match(page.$('lab-honesty').textContent, /ICM이면 기대 상금 가치의 변화를 칩으로 환산한 값\(상금 등가 BB\)/);
  assert.doesNotMatch(page.$('lab-honesty').textContent, /모든 좌석의 스택이 같은/);
  assert.equal(page.$('help-pre').hidden, false);
  const helpPre = /<li id="help-pre"[^>]*>(.*?)<\/li>/s.exec(fs.readFileSync(new URL('../server/drill-public/lab.html', import.meta.url), 'utf8'))[1];
  assert.match(helpPre, /2~9인, 좌석마다 15~100BB\(좌석마다 달라도 됩니다 — 앱을 업데이트했다면 프리플랍 풀이 전에 학습 서비스를 다시 띄우세요\)/);
  // (#498 PR-B2b) prizes are solved with ICM: its unit, its fold that may be positive, the bias, and its deadlines
  assert.doesNotMatch(helpPre, /아직 풀지 않습니다/);
  assert.match(helpPre, /칩 EV 또는 상금 구조의 ICM으로 푼/);
  assert.match(helpPre, /모든 자리의 상금이 같은 구조는 풀 것이 없어 받지 않습니다/);
  assert.match(helpPre, /칩 EV의 EV는 시작 스택에서의 변화\(BB\)라서 블라인드를 낸 자리의 폴드는 음수이고, ICM의 EV는 기대 상금 가치의 변화를 칩으로 환산한 값\(상금 등가 BB\)이라 폴드도 \+일 수 있습니다/);
  assert.match(helpPre, /플랍까지 가는 선택을 대개 실제보다 좋게 봅니다/);
  // (implementation review r1) not for prizes linear in chips, as the result's own sentence says
  assert.match(helpPre, /대개 실제보다 좋게 봅니다\(2등부터 마지막 자리까지 상금이 같은 구조는 기대 상금이 칩에 비례해 이 편향이 없습니다\)/);
  assert.match(helpPre, /시한\(2인 1분, 3인 이상 8분; ICM은 2분·16분\)/);
  assert.doesNotMatch(helpPre, /모든 좌석의 스택이 같은|좌석마다 다른 스택/);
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

test('the form sends what it says; what an older service does not take, and flat prizes, come back in the tab\'s own words; what it can see is wrong is not sent', async (t) => {
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => {
    const body = JSON.parse(init.body);
    if (new Set(body.stacksBb).size > 1) return { ok: false, code: 'PREFLOP_UNSUPPORTED', reason: 'stacks' };
    if (Array.isArray(body.payouts)) return { ok: false, code: 'PREFLOP_UNSUPPORTED', reason: 'icm-flat' };
    return body.payouts !== null ? { ok: false, code: 'PREFLOP_UNSUPPORTED', reason: 'payouts' } : { ok: false, code: 'LAB_BUSY' };
  } } });
  page.$('tab-preflop').click();
  const inputs = () => [...page.$('pre-stacks').querySelectorAll('input')];
  inputs()[1].value = '90';
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('좌석마다'), 'the stacks refusal');
  assert.deepEqual(page.posts('/api/lab/preflop-solve')[0].body, { seats: 2, stacksBb: [100, 90], anteBbPercent: 0, payouts: null });
  // (a study service of before B2a, under this page: it says 'stacks', and the page says to start it again before solving)
  assert.match(page.view(), /이 판은 아직 프리플랍 풀이가 받지 않습니다\. 좌석마다 스택이 다릅니다 — 지금 떠 있는 학습 서비스가 이전 판입니다\. 학습 서비스를 다시 띄운 뒤 푸세요\./);
  assert.doesNotMatch(page.view(), /다음 단계에서 지원합니다/);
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
  // (#498 PR-B2b: a study service of before B2b, under this page: it says 'payouts', and the page says to start it again)
  assert.match(page.view(), /이 판은 아직 프리플랍 풀이가 받지 않습니다\. 상금 구조의 ICM은 아직 풀지 않습니다 — 지금 떠 있는 학습 서비스가 이전 판입니다\. 학습 서비스를 다시 띄운 뒤 푸세요\./);
  assert.doesNotMatch(page.view(), /좌석마다|다음 단계에서 지원합니다/);
  // prizes that pay every seat the same: nothing to solve, said so (not as something to be taken later)
  page.$('pre-payouts').value = 'custom'; page.$('pre-payouts').dispatch('change');
  page.$('pre-custom').value = '3400, 3300, 3300';
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('풀 것이 없습니다'), 'the flat prizes\' refusal');
  assert.deepEqual(page.posts('/api/lab/preflop-solve')[2].body.payouts, [3400, 3300, 3300]);
  assert.match(page.view(), /모든 자리의 상금이 같아 풀 것이 없습니다\./);
  assert.doesNotMatch(page.view(), /아직|다음 단계에서 지원합니다/);
  page.$('pre-payouts').value = 'sng-50-30-20'; page.$('pre-payouts').dispatch('change');
  // What the form can see is wrong: not sent.
  page.$('pre-ante-pct').value = '5';
  page.$('pre-form').dispatch('submit');
  assert.match(page.$('pre-error').textContent, /앤티/);
  page.$('pre-ante-pct').value = '50';
  inputs()[0].value = '14.5';
  page.$('pre-form').dispatch('submit');
  assert.match(page.$('pre-error').textContent, /15~100BB/);
  assert.equal(page.posts('/api/lab/preflop-solve').length, 3);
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

// (#498 PR-B2b, DESIGN §13.10 O19) The summary of a result in prize money, made by the product's summaryOf from a result solved
// here: every value in its unit, by the summary (not the form), the outcome model's sentence with its bias or its proportion.
const ICM_RESULTS = icmResults();
const icmSummary = (name, extra = {}) => ({ ...summaryOf(ICM_RESULTS[name].result, requestOf(ICM_RESULTS[name].spec)), ...extra });
test('B2b: a result in prize money: its values in prize-equivalent big blinds, the setup with its prizes, the outcome model\'s sentences; the form changed after it does not change them', async (t) => {
  for (const [name, seats] of [['two', 2], ['three', 3], ['four', 4]]) {
    const summary = icmSummary(name, { converged: true, claim: true, gains: Array(seats).fill(0.004), gainTarget: 0.009 });
    const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') } : { ok: true, preflop: META('done'), summary }),
      '/api/lab/preflop-node': nodeAnswer } });
    page.$('tab-preflop').click();
    // (implementation review r1) the form asks for the result's prizes, so that changing it to chip EV after the solve is a change
    page.$('pre-seats').value = String(seats); page.$('pre-seats').dispatch('change');
    if (seats === 2) {
      page.$('pre-payouts').value = 'custom'; page.$('pre-payouts').dispatch('change');
      page.$('pre-custom').value = '6000, 4000';
    } else {
      page.$('pre-payouts').value = 'sng-50-30-20'; page.$('pre-payouts').dispatch('change');
    }
    page.$('pre-form').dispatch('submit');
    await until(() => page.cells().length === 169, `${name}: the grid`);
    assert.deepEqual(page.posts('/api/lab/preflop-solve')[0].body.payouts, seats === 2 ? [6000, 4000] : 'sng-50-30-20', `${name}: asked in prize money`);
    const view = page.view();
    assert.match(view, /이 모델에서 이득 ≤ 0\.01 상금 등가 BB/, name);
    assert.doesNotMatch(view, /이 모델에서 이득 ≤ 0\.01BB/, name);
    assert.match(view, /좌석별 EV\(기대 상금 가치의 변화, 상금 등가 BB\)와 이 모델 안 최적 대응 이득/, name);
    assert.doesNotMatch(view, /시작 스택에서의 변화/, name);
    assert.match(view, /목표 이득\(0\.009 상금 등가 BB\)에 닿았습니다/, name);
    assert.match(view, / · 상금 50\/30\/20 · ICM|· 상금 60\/40 · ICM/, name);
    for (const position of summary.positions) assert.match(view, new RegExp(`${position}[+-][0-9]+\\.[0-9]{2} 상금 등가 BB0\\.0040 상금 등가 BB`), `${name} ${position}`);
    for (const label of summary.abstraction) assert.ok(view.includes(abstractionLine(label, summary)), `${name}: ${label}`);
    assert.equal(/착취 가능성 [0-9.]+ 상금 등가 BB\/핸드/.test(view), seats === 2, name);
    assert.equal(/플랍까지 가는 선택을 대개 실제보다 좋게 봅니다/.test(view), seats > 2, `${name}: the bias beside the label, not for linear prizes`);
    assert.equal(/분해한 선형 부분의 오차는 남습니다/.test(view), name === 'four', `${name}: the decomposition's parenthesis`);
    // a picked class: its value in prize money
    page.cells()[0].click();
    assert.match(page.view(), /이 자리에서 AA의 EV \+3\.25 상금 등가 BB\(기대 상금 가치의 변화, 이 자리에 왔을 때\)/, name);
    // the form changed after the solve (chip EV now, from the prizes it asked for): what is shown is still the result's
    page.$('pre-payouts').value = 'chips'; page.$('pre-payouts').dispatch('change');
    assert.equal(page.$('pre-payouts').value, 'chips', `${name}: the form says chip EV`);
    // (down the raise, whose node the script has: the page paints the result anew while the form says chip EV)
    [...page.$('lab-view').querySelectorAll('button')].filter((b) => b.textContent === '이 행동 뒤')[1].click();
    await until(() => page.cells()[0]?.dataset.labCell === 'pre:2:AA', `${name}: the node after the raise`);
    assert.match(page.view(), /좌석별 EV\(기대 상금 가치의 변화, 상금 등가 BB\)/, `${name}: after the form changed`);
    assert.match(page.view(), /· ICM/, `${name}: after the form changed`);
  }
});

// (#498 PR-B2b, #583) A service from before #583 gives six seats in prize money solved on icm-v1 (caps-3332): the page says those caps
// beside the label. It does not of six seats in prize money solved now, of a chip result of six seats, or of four in prize money.
test('B2b caps: the page says a six-seat result in prize money keeps two seats from the four-bet when its caps do, and only then', async (t) => {
  const SIX_SAID = 'ICM 6인은 칩 EV 6인(단계마다 3명)과 달리 4벳부터 두 좌석까지만 팟에 남깁니다.';
  const before = (summary) => ({ ...summary, abstraction: summary.abstraction.map((label) => (label === 'caps-3333' ? 'caps-3332' : label)) });
  for (const [name, said, from = (summary) => summary] of [['six', false], ['six', true, before], ['sixChip', false], ['four', false]]) {
    const summary = from(icmSummary(name, { converged: true, claim: true, gains: Array(ICM_RESULTS[name].spec.seats).fill(0.004), gainTarget: 0.009 }));
    const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') } : { ok: true, preflop: META('done'), summary }),
      '/api/lab/preflop-node': nodeAnswer } });
    page.$('tab-preflop').click();
    page.$('pre-seats').value = String(ICM_RESULTS[name].spec.seats); page.$('pre-seats').dispatch('change');
    if (name !== 'sixChip') { page.$('pre-payouts').value = 'sng-50-30-20'; page.$('pre-payouts').dispatch('change'); }
    page.$('pre-form').dispatch('submit');
    await until(() => page.cells().length === 169, `${name}: the grid`);
    assert.equal(page.view().includes(SIX_SAID), said, name);
    for (const label of summary.abstraction) assert.ok(page.view().includes(abstractionLine(label, summary)), `${name}: ${label}`);
  }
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

test('the form names its seats as the result does: at four seats the first stack is the cutoff\'s, where the push/fold form has UTG', async (t) => {
  const page = await open(t, { script: {} });
  page.$('tab-preflop').click();
  page.$('pre-seats').value = '4'; page.$('pre-seats').dispatch('change');
  assert.match(page.$('pre-stacks').textContent, /^CO 스택\(BB\)BTN 스택\(BB\)SB 스택\(BB\)BB 스택\(BB\)$/);
  page.$('tab-pushfold').click();
  page.$('pf-seats').value = '4'; page.$('pf-seats').dispatch('change');
  assert.match(page.$('pf-stacks').textContent, /^UTG 스택\(BB\)/, 'the push/fold form as it was');
});

test('B2b: a prize structure the seats do not fit cannot be chosen on the preflop form, and one chosen goes back to chip EV when the seats no longer fit it; the other tabs keep theirs', async (t) => {
  const page = await open(t, { script: {} });
  page.$('tab-preflop').click();
  const disabled = () => Object.fromEntries([...page.$('pre-payouts').querySelectorAll('option')].map((o) => [o.value, o.disabled]));
  const seats = (n) => { page.$('pre-seats').value = String(n); page.$('pre-seats').dispatch('change'); };
  const fits = (n) => ({ chips: false, 'winner-take-all': false, 'sng-50-30-20': n < 3, 'mtt-ft-9': n < 9, custom: false });
  // (the preset's fewest seats are shared/payouts.js's: the service refuses one that does not fit, PAYOUTS_INVALID)
  assert.deepEqual(disabled(), fits(2), 'two seats at first');
  for (const n of [3, 4, 8, 9, 2]) { seats(n); assert.deepEqual(disabled(), fits(n), `${n} seats`); }
  seats(9);
  page.$('pre-payouts').value = 'mtt-ft-9'; page.$('pre-payouts').dispatch('change');
  seats(8);
  assert.equal(page.$('pre-payouts').value, 'chips', 'the nine-seat table no longer fits: chip EV');
  page.$('pre-payouts').value = 'sng-50-30-20'; page.$('pre-payouts').dispatch('change');
  seats(3);
  assert.equal(page.$('pre-payouts').value, 'sng-50-30-20', 'one that still fits stays');
  seats(2);
  assert.equal(page.$('pre-payouts').value, 'chips');
  page.$('pre-payouts').value = 'custom'; page.$('pre-payouts').dispatch('change');
  seats(3);
  assert.deepEqual([page.$('pre-payouts').value, page.$('pre-custom-field').hidden], ['custom', false], 'a custom list stays at any count');
  // the push/fold and ICM tabs keep every choice (the service says what does not fit)
  page.$('tab-pushfold').click();
  assert.ok([...page.$('pf-payouts').querySelectorAll('option')].every((o) => !o.disabled));
  assert.ok([...page.$('icm-payouts').querySelectorAll('option')].every((o) => !o.disabled));
});

test('the form: two to nine seats, a stack field per seat in BB from 15 to 100, chip EV first; the ante and a custom prize list are read only when chosen', async (t) => {
  const page = await open(t, { script: { '/api/lab/preflop-solve': { ok: false, code: 'LAB_BUSY' } } });
  page.$('tab-preflop').click();
  assert.deepEqual([...page.$('pre-seats').children].map((o) => o.value), ['2', '3', '4', '5', '6', '7', '8', '9']);
  assert.equal(page.$('pre-payouts').value, 'chips');
  const inputs = () => [...page.$('pre-stacks').querySelectorAll('input')];
  assert.deepEqual(inputs().map((input) => [input.min, input.max, input.step, input.value]), [['15', '100', '0.01', '100'], ['15', '100', '0.01', '100']]);
  assert.match(page.$('pre-stacks').textContent, /SB 스택\(BB\)/);
  // The ante: a value left in its field counts only while the box is checked. Its field is disabled while hidden (a browser does not
  // check a disabled field's range: a value out of it, left there, cannot stop the submission with nothing on screen to say why).
  assert.equal(page.$('pre-ante-pct').disabled, true, 'off at first');
  page.$('pre-ante').checked = true; page.$('pre-ante').dispatch('change');
  assert.equal(page.$('pre-ante-pct').disabled, false);
  page.$('pre-ante-pct').value = '9';
  page.$('pre-ante').checked = false; page.$('pre-ante').dispatch('change');
  assert.deepEqual([page.$('pre-ante-field').hidden, page.$('pre-ante-pct').disabled], [true, true]);
  page.$('pre-form').dispatch('submit');
  await until(() => page.posts('/api/lab/preflop-solve').length === 1, 'sent');
  assert.equal(page.posts('/api/lab/preflop-solve')[0].body.anteBbPercent, 0);
  // A custom prize list: its field shows, it is read, and one that cannot be read is not sent (and its notice goes with the next good read).
  page.$('pre-payouts').value = 'custom'; page.$('pre-payouts').dispatch('change');
  assert.equal(page.$('pre-custom-field').hidden, false);
  page.$('pre-custom').value = 'not a list';
  page.$('pre-form').dispatch('submit');
  assert.notEqual(page.$('pre-error').textContent, '');
  assert.equal(page.posts('/api/lab/preflop-solve').length, 1);
  page.$('pre-custom').value = '6000, 4000';
  page.$('pre-form').dispatch('submit');
  await until(() => page.posts('/api/lab/preflop-solve').length === 2, 'sent again');
  assert.deepEqual(page.posts('/api/lab/preflop-solve')[1].body.payouts, [6000, 4000]);
  assert.equal(page.$('pre-error').textContent, '');
  page.$('pre-payouts').value = 'chips'; page.$('pre-payouts').dispatch('change');
  assert.equal(page.$('pre-custom-field').hidden, true);
});

test('a table the start needed: said from the refusal, the build command for the three-way one; the push/fold tab is left as the service said it', async (t) => {
  let answer = { ok: false, code: 'PFLAB_TABLE_MISSING', table: 'triple' };
  // (the three-seat table was there when the page opened)
  const presets = structuredClone(PRESETS);
  presets.pushFold.tables.triple = 'present';
  const page = await open(t, { presets, script: { '/api/lab/preflop-solve': () => answer } });
  page.$('tab-preflop').click();
  page.$('pre-seats').value = '3'; page.$('pre-seats').dispatch('change');
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('3인 이상 풀이에는'), 'the three-way guidance');
  assert.match(page.view(), /올인 에퀴티 표\(allin3-v1\.bin\)가 필요한데 없습니다/);
  assert.match(page.view(), /node tools\/build-allin-tables\.js --table 3 --part 1\/8/);
  answer = { ok: false, code: 'PFLAB_TABLE_MISMATCH', table: 'triple' };
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('크기나 내용이 저장소에 고정된 값과 다릅니다'), 'the three-way table not the committed one');
  answer = { ok: false, code: 'PFLAB_TABLE_MISSING', table: 'pair' };
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('allin2-v1.bin'), 'the heads-up guidance');
  assert.match(page.view(), /2인 올인 에퀴티 표\(allin2-v1\.bin\)가 없거나 크기가 맞지 않습니다/);
  assert.doesNotMatch(page.view(), /3인 이상 풀이에는/);
  answer = { ok: false, code: 'PFLAB_TABLE_MISMATCH', table: 'pair' };
  page.$('pre-form').dispatch('submit');
  await until(() => page.view().includes('allin2-v1.bin)가 저장소에 고정된 값과 다릅니다'), 'the heads-up table not the committed one');
  // the push/fold tab: three seats can still be solved, as the service said at the opening
  page.$('tab-pushfold').click();
  page.$('pf-seats').value = '3'; page.$('pf-seats').dispatch('change');
  assert.equal(page.$('pf-submit').disabled, false);
  assert.doesNotMatch(page.view(), /3인 이상 풀이에는/);
});

test('a place taken by another solve: a button closes it and solves the form as it is now', async (t) => {
  let starts = 0;
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST'
    ? ((starts += 1) === 1 ? { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'r'.repeat(24), kind: 'river', state: 'running' } } : { ok: true, preflop: META('starting') })
    : { ok: true, preflop: META('running') }) } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.buttons().includes('그 풀이를 닫고 풀기'), 'the way to replace');
  page.$('pre-stacks').querySelectorAll('input').forEach((input) => { input.value = '40'; });
  page.press('그 풀이를 닫고 풀기');
  await until(() => starts === 2, 'asked again');
  assert.deepEqual(page.posts('/api/lab/preflop-solve')[1].body, { seats: 2, stacksBb: [40, 40], anteBbPercent: 0, payouts: null, replace: 'r'.repeat(24) });
  await until(() => page.view().includes('풀고 있습니다'), 'the solving line');
});

test('a look at the solve that cannot reach the service: said so, with a way to look again', async (t) => {
  let reachable = false;
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('starting') }
    : reachable ? { ok: true, preflop: META('running') } : { ok: false, code: 'CONNECTION' }) } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.buttons().includes('진행 상태 다시 보기'), 'the way to look again');
  assert.match(page.view(), /읽기를 멈췄습니다/);
  reachable = true;
  page.press('진행 상태 다시 보기');
  await until(() => page.$('pre-line').textContent.includes('반복하는 중'), 'looked again');
  assert.doesNotMatch(page.view(), /읽기를 멈췄습니다/);
});

test('a picked class is marked; two decisions down, one step back is the decision before, and the first decision is the first', async (t) => {
  const page = await open(t, { script: {
    '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') } : { ok: true, preflop: META('done'), summary: SUMMARY() }),
    '/api/lab/preflop-node': (path, init) => (JSON.parse(init.body).node === 7
      ? { ok: true, node: node(7, 'SB', '0r250a', [{ code: 'f', label: '폴드', child: null }, { code: 'c', label: '콜', child: null }], () => [0.4, 0.6]) } : nodeAnswer(path, init)) } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  page.cells()[0].click();
  assert.match(page.cells()[0].className, /is-picked/);
  assert.doesNotMatch(page.cells()[1].className, /is-picked/);
  const down = (label) => { const item = [...page.$('lab-view').querySelectorAll('.lab-action')].find((n) => n.textContent.startsWith(label)); item.querySelector('button').click(); };
  down('레이즈 2.5BB');
  await until(() => page.cells()[0]?.dataset.labCell === 'pre:2:AA', 'the decision after the raise');
  down('올인');
  await until(() => page.cells()[0]?.dataset.labCell === 'pre:7:AA', 'the decision after the all-in');
  page.press('한 단계 뒤로');
  await until(() => page.cells()[0]?.dataset.labCell === 'pre:2:AA', 'one step back');
  page.press('처음 결정으로');
  await until(() => page.cells()[0]?.dataset.labCell === 'pre:0:AA', 'the first decision');
  assert.deepEqual(page.posts('/api/lab/preflop-node').map((r) => r.body.node), [0, 2, 7, 2, 0]);
});

test('a refused authorization takes the progress line and the stop off the screen even when the paints after it fail', async (t) => {
  let refuse = false;
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('starting') }
    : refuse ? { ok: false, code: 'UNAUTHORIZED' } : { ok: true, preflop: META('running') }) } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.$('pre-line').textContent.includes('반복하는 중'), 'the progress line');
  // (Every paint fails at its first step from here: what comes off, the scrub takes off.)
  const tab = page.$('tab-spot');
  tab.setAttribute = () => { throw new Error('a paint that fails'); };
  refuse = true;
  await until(() => page.controller.authLost(), 'the refusal');
  assert.deepEqual([page.$('pre-line').textContent, page.$('pre-stop').hidden], ['', true]);
  delete tab.setAttribute;
  assert.ok(page.paintErrors.length >= 1, 'the paint did fail');
  page.paintErrors.splice(0);
});

test('the tab is marked as the one pressed; a live solve says it is solving; the progress line is the tab\'s own; a lock with no solve running keeps "풀기" from being pressed', async (t) => {
  let looks = 0;
  const page = await open(t, { script: {
    '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('starting') } : (looks += 1) < 2 ? { ok: true, preflop: META('running') } : { ok: true, preflop: META('done'), summary: SUMMARY() }),
    '/api/lab/preflop-node': (path, init) => (JSON.parse(init.body).node === 2 ? { ok: false, code: 'GRID_LOCKED' } : nodeAnswer(path, init)),
  } });
  page.$('tab-preflop').click();
  assert.deepEqual([page.$('tab-preflop').getAttribute('aria-pressed'), page.$('tab-spot').getAttribute('aria-pressed')], ['true', 'false']);
  page.$('pre-form').dispatch('submit');
  assert.equal(page.$('pre-submit').disabled, true, 'not while the start is on its way');
  await until(() => page.$('pre-line').textContent.includes('반복하는 중'), 'the progress line');
  assert.match(page.view(), /풀고 있습니다\. 끝나면 여기에 결과가 나옵니다/);
  page.$('tab-spot').click();
  assert.equal(page.$('pre-line').textContent, '', 'not on another tab');
  page.$('tab-preflop').click();
  await until(() => page.cells().length === 169, 'the grid');
  assert.equal(page.$('pre-submit').disabled, false);
  [...page.$('lab-view').querySelectorAll('.lab-action')].find((n) => n.textContent.startsWith('레이즈 2.5BB')).querySelector('button').click();
  await until(() => page.controller.state.locked, 'the lock');
  assert.equal(page.$('pre-submit').disabled, true);
});

test('leaving the tab takes the result off the screen even when the paints after it fail', async (t) => {
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') } : { ok: true, preflop: META('done'), summary: SUMMARY() }),
    '/api/lab/preflop-node': nodeAnswer } });
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  const tab = page.$('tab-spot');
  tab.setAttribute = () => { throw new Error('a paint that fails'); };
  tab.click();
  assert.deepEqual([page.cells().length, /착취 가능성|EV/.test(page.view())], [0, false]);
  delete tab.setAttribute;
  await page.controller.settled();
  assert.ok(page.paintErrors.length >= 1, 'the paint did fail');
  page.paintErrors.splice(0);
});

test('a read of a finished solve that failed, its summary or a node, is made again with the page\'s own button (#596)', async (t) => {
  const refuse = { summary: 1, node: 0 };
  const no = { ok: false, code: 'LOCKED' };
  const once = (what, answer) => (refuse[what] > 0 ? ((refuse[what] -= 1), no) : answer());
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') } : once('summary', () => ({ ok: true, preflop: META('done'), summary: SUMMARY() }))),
    '/api/lab/preflop-node': (path, init) => once('node', () => nodeAnswer(path, init)) } });
  const { state } = page.controller;
  const retry = page.$('lab-retry');
  const nodes = () => page.posts('/api/lab/preflop-node').map((r) => r.body.node);
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => state.pre.error === 'LOCKED', 'the summary refused');
  await page.controller.settled();
  assert.deepEqual([state.pre.summary, retry.hidden], [null, false]);
  retry.click();
  await until(() => page.cells().length === 169, 'the grid');
  assert.deepEqual([state.pre.error, state.pre.errorAnswer, retry.hidden, nodes()], [null, null, true, [0]]);
  // A node gone down to: that node is what is asked for again.
  refuse.node = 1;
  await page.controller.preDescend(2);
  assert.deepEqual([state.pre.node, state.pre.error, retry.hidden], [null, 'LOCKED', false]);
  retry.click();
  await until(() => page.cells().length === 169, 'the node');
  assert.deepEqual([state.pre.node.index, state.pre.error, retry.hidden, nodes()], [2, null, true, [0, 2, 2]]);
  // Another node asked for takes the failure with it, and so does a cover.
  await page.controller.preBack(0);
  refuse.node = 1;
  await page.controller.preDescend(2);
  const back = page.controller.preBack(0);
  assert.deepEqual([state.retryContent, state.pre.error, retry.hidden], [null, null, true]);
  await back;
  assert.equal(state.pre.node.index, 0);
  refuse.node = 1;
  await page.controller.preDescend(2);
  assert.equal(retry.hidden, false);
  page.endMinute();
  assert.deepEqual([state.retryContent, state.pre.error, retry.hidden], [null, null, true]);
});

test('the button of a read of a finished solve that failed goes as the read is let go of, also when the paint after it fails (#596)', async (t) => {
  for (const [what, act] of [['another solve', (page) => page.$('pre-form').dispatch('submit')], ['another node', (page) => page.controller.preBack(0)]]) {
    const refuse = { node: 0 };
    const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => ({ ok: true, preflop: META('done'), ...(init.method === 'POST' ? {} : { summary: SUMMARY() }) }),
      '/api/lab/preflop-node': (path, init) => (refuse.node > 0 ? ((refuse.node -= 1), { ok: false, code: 'LOCKED' }) : nodeAnswer(path, init)) } });
    const retry = page.$('lab-retry');
    page.$('tab-preflop').click();
    page.$('pre-form').dispatch('submit');
    await until(() => page.cells().length === 169, 'the grid');
    await page.controller.settled();
    refuse.node = 1;
    await page.controller.preDescend(2);
    assert.equal(retry.hidden, false);
    const lookup = page.doc.getElementById;
    page.doc.getElementById = (id) => { if (id === 'lab-retry') throw new Error('a paint that fails'); return lookup.call(page.doc, id); };
    act(page);
    const hidden = retry.hidden;
    page.doc.getElementById = lookup;
    assert.ok(page.paintErrors.length >= 1, 'the paint did fail');
    page.paintErrors.splice(0);
    await page.controller.settled();
    assert.equal(hidden, true, what);
  }
});

test('a read of a finished solve that failed waits for the user, however often its tab was opened meanwhile (#596)', async (t) => {
  let refused = 0;
  const page = await open(t, { script: { '/api/lab/preflop-solve': (path, init) => ({ ok: true, preflop: META('done'), ...(init.method === 'POST' ? {} : { summary: SUMMARY() }) }),
    '/api/lab/preflop-node': (path, init) => (refused > 0 ? ((refused -= 1), { ok: false, code: 'LOCKED' }) : nodeAnswer(path, init)) } });
  const { state } = page.controller;
  const nodes = () => page.posts('/api/lab/preflop-node').length;
  page.$('tab-preflop').click();
  page.$('pre-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  const before = nodes();
  refused = 1;
  for (const tab of ['spot', 'preflop', 'spot', 'preflop']) page.$(`tab-${tab}`).click();
  await page.controller.settled();
  assert.deepEqual([nodes(), state.pre.node, state.pre.error, page.$('lab-retry').hidden], [before + 1, null, 'LOCKED', false]);
  page.$('lab-retry').click();
  await until(() => page.cells().length === 169, 'the grid again');
  assert.deepEqual([nodes(), state.pre.error, page.$('lab-retry').hidden], [before + 2, null, true]);
});

test('#626: a node that says how rough it is: between its actions and the grid, under the seats\' gains; one of an older result or service says nothing', async (t) => {
  const said = { 0: { reach: 1, loss: 0.0621 }, 2: { reach: 1e-9, loss: null } };
  const open2 = async (withThem, summary, mount = mountLab) => {
    const page = await open(t, { mount, script: { '/api/lab/preflop-solve': (path, init) => (init.method === 'POST' ? { ok: true, preflop: META('done') } : { ok: true, preflop: META('done'), summary }),
      '/api/lab/preflop-node': (path, init) => { const answer = nodeAnswer(path, init); return answer.ok && withThem ? { ...answer, node: { ...answer.node, ...said[answer.node.index] } } : answer; } } });
    page.$('tab-preflop').click();
    page.$('pre-form').dispatch('submit');
    await until(() => page.cells().length === 169, 'the grid');
    return page;
  };
  const page = await open2(true, SUMMARY());
  const view = page.view();
  const order = ['좌석별 EV(', '첫 행동 · SB의 결정', '이 행동 뒤', '이 자리의 평균 손실 0.062BB', '이 자리의 빈도는 거칩니다.', '이 결정 하나만', '칸을 누르면'].map((text) => view.indexOf(text));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1])), `${order}`);
  assert.doesNotMatch(view, /거의 이르지 않는/);
  // the node after the raise: nobody comes there, and that is all it says
  [...page.$('lab-view').querySelectorAll('button')].filter((b) => b.textContent === '이 행동 뒤')[1].click();
  await until(() => page.cells()[0]?.dataset.labCell === 'pre:2:AA', 'the node after the raise');
  assert.match(page.view(), /거의 이르지 않는 자리입니다/);
  assert.doesNotMatch(page.view(), /평균 손실|이 결정 하나만/);
  // the unit is the result's
  const icm = await open2(true, icmSummary('two', { gains: [0.004, 0.004] }));
  assert.match(icm.view(), /이 자리의 평균 손실 0\.062 상금 등가 BB/);
  const before = await open2(false, SUMMARY());
  assert.doesNotMatch(before.view(), /평균 손실|거칩니다|거의 이르지 않는/);
  assert.equal(before.$('lab-view').querySelectorAll('.lab-pre-loss').length, 0);
  // a page whose words are of before (the service reads its files from the disk as they are asked for): the node whole, without these lines
  const copy = createOwnedTempDir('lab-preflop-mixed');
  fs.writeFileSync(path.join(copy, 'package.json'), '{ "type": "module" }');
  for (const folder of ['server', 'shared']) fs.cpSync(new URL(`../${folder}`, import.meta.url), path.join(copy, folder), { recursive: true });
  const words = path.join(copy, 'server', 'drill-public', 'lab-format.js');
  const text = fs.readFileSync(words, 'utf8');
  assert.match(text, /^export function preflopLossView\(/m);
  fs.writeFileSync(words, text.replace(/^export function preflopLossView\(/m, 'function preflopLossView('));
  const mixed = await open2(true, SUMMARY(), (await import(pathToFileURL(path.join(copy, 'server', 'drill-public', 'lab.js')).href)).mountLab);
  assert.match(mixed.view(), /첫 행동 · SB의 결정/);
  assert.doesNotMatch(mixed.view(), /평균 손실/);
});
