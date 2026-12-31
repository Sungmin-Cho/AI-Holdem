// #413 PR-C: the lab page with the ICM and push/fold tabs, as the user sees it. The page is mounted on a small DOM built from
// the elements lab.html gives an id, against a scripted fetch (the routes the service gives the page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mountLab } from '../server/drill-public/lab.js';
import { PF_HONESTY_KO, LAB_HONESTY_KO } from '../server/drill-public/lab-format.js';
import { startReplayHeartbeat } from '../server/drill-public/replay-library-state.js';
import { createMiniDocument } from './helpers/mini-dom.js';

const TOKEN = 'pf-page-token';
const HTML = fs.readFileSync(new URL('../server/drill-public/lab.html', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(predicate, what, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) assert.fail(`never: ${what}`); await sleep(2); }
}
const PRESETS = { ok: true, seated: [6], potTypes: ['srp'], streets: ['river'], lines: ['xx'], trees: { light: {} }, pairs: { 6: [] }, boardCards: { flop: 3, turn: 4, river: 5 },
  limits: { maxIterations: 1000 }, pushFold: { tables: { pair: 'present', triple: 'missing', tripleFile: 'allin3-v1.bin', build: ['node tools/build-allin-tables.js --table 3 --part 1/8', 'node tools/build-allin-tables.js --table 3 --merge --parts 8'] } } };
const SHA = 'ab12cd34'.repeat(8);
const result = (extra = {}) => ({
  phase: 'done', done: true, converged: true, claim: true, maxGain: 0.0042, gains: [0.004, 0.0042], iterations: 25, maxIterations: 500, modelKind: 'exact-pair', tableStdErrBound: 0,
  model: { name: 'exact-table', maxIn: 2, tables: { pair: { file: 'allin2-v1.bin', sha256: SHA } } }, positions: ['SB', 'BB'], request: { seats: 2, stacksBb: [10, 10], ante: false, payouts: null },
  nodes: [{ key: '0:', seat: 0, position: 'SB', kind: 'push', facing: [], reach: 1 }, { key: '1:1', seat: 1, position: 'BB', kind: 'call', facing: ['SB'], reach: 0.5 }], ...extra,
});
const RANKS = 'AKQJT98765432';
const grid = (key, p = 0.5) => ({ key, seat: 0, rows: RANKS.split('').map((a, r) => RANKS.split('').map((b, c) => ({ cls: r === c ? `${a}${a}` : `${RANKS[Math.min(r, c)]}${RANKS[Math.max(r, c)]}${r < c ? 's' : 'o'}`, p: r === 0 && c === 0 ? 1 : p }))) });
const ICM = { ok: true, icm: { payouts: { presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] }, seats: [{ stack: 50, chipShare: 0.5, prizeShare: 0.3839 }, { stack: 30, chipShare: 0.3, prizeShare: 0.3275 }, { stack: 20, chipShare: 0.2, prizeShare: 0.2886 }],
  bubble: [[null, { status: 'ok', bf: 1.2, riskPremium: 0.045, breakEvenEquity: 0.545, interval: [1.2, 1.2] }, { status: 'flat', bf: null, interval: null, riskPremium: null, breakEvenEquity: null }],
    [{ status: 'ok', bf: 1.4, riskPremium: 0.083, breakEvenEquity: 0.583, interval: [1.4, 1.4] }, null, { status: 'ok', bf: 1.3, riskPremium: 0.06, breakEvenEquity: 0.56, interval: [1.3, 1.3] }],
    [{ status: 'ok', bf: 1.5, riskPremium: 0.1, breakEvenEquity: 0.6, interval: [1.5, 1.5] }, { status: 'ok', bf: 1.4, riskPremium: 0.08, breakEvenEquity: 0.58, interval: [1.4, 1.4] }, null]] } };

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
    else if (route === '/api/lab/gate') body = script.gate ?? { ok: true, locked: false };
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

test('the new tabs are there only when the service offers the push/fold lab', async (t) => {
  const old = await open(t, { presets: { ...PRESETS, pushFold: undefined } });
  assert.equal(old.$('tab-icm').hidden, true);
  assert.equal(old.$('tab-pushfold').hidden, true);
  const page = await open(t);
  assert.equal(page.$('tab-icm').hidden, false);
  assert.equal(page.$('tab-pushfold').hidden, false);
  assert.equal(page.$('icm-form').hidden, true);
  assert.equal(page.$('lab-honesty').textContent, LAB_HONESTY_KO);
});

test('the ICM tab: the form builds one stack per seat, the answer is a share table and a bubble-factor table', async (t) => {
  const page = await open(t, { script: { '/api/lab/icm': ICM } });
  page.$('tab-icm').click();
  assert.equal(page.$('icm-form').hidden, false);
  assert.equal(page.$('spot-form').hidden, true);
  assert.equal(page.$('icm-stacks').querySelectorAll('input').length, 3);
  assert.equal(page.$('lab-honesty').textContent, PF_HONESTY_KO);
  assert.equal(page.$('help-pf').hidden, false);
  page.$('icm-seats').value = '4'; page.$('icm-seats').dispatch('change');
  assert.equal(page.$('icm-stacks').querySelectorAll('input').length, 4);
  page.$('icm-seats').value = '3'; page.$('icm-seats').dispatch('change');
  [50, 30, 20].forEach((v, i) => { page.$('icm-stacks').querySelectorAll('input')[i].value = String(v); });
  page.$('icm-form').dispatch('submit');
  await until(() => page.view().includes('기대 상금 지분'), 'the share table');
  assert.deepEqual(page.posts('/api/lab/icm').map((r) => r.body), [{ stacks: [50, 30, 20], payouts: 'sng-50-30-20' }]);
  assert.match(page.view(), /38\.4%/);
  assert.match(page.view(), /버블 팩터/);
  assert.match(page.view(), /1\.20/);
  assert.doesNotMatch(page.view(), /GTO 정답이/);
});

test('the ICM form refuses input it can see is wrong before it asks, and sends custom shares as a list', async (t) => {
  const page = await open(t, { script: { '/api/lab/icm': ICM } });
  page.$('tab-icm').click();
  page.$('icm-stacks').querySelectorAll('input')[0].value = '0';
  page.$('icm-form').dispatch('submit');
  assert.match(page.$('icm-error').textContent, /스택/);
  assert.equal(page.posts('/api/lab/icm').length, 0);
  page.$('icm-stacks').querySelectorAll('input')[0].value = '50';
  page.$('icm-payouts').value = 'custom'; page.$('icm-payouts').dispatch('change');
  assert.equal(page.$('icm-custom-field').hidden, false);
  page.$('icm-custom').value = '5000, abc';
  page.$('icm-form').dispatch('submit');
  assert.match(page.$('icm-error').textContent, /상금 지분/);
  page.$('icm-custom').value = '5000, 3000, 2000';
  page.$('icm-form').dispatch('submit');
  await until(() => page.posts('/api/lab/icm').length === 1, 'the request');
  assert.deepEqual(page.posts('/api/lab/icm')[0].body.payouts, [5000, 3000, 2000]);
});

test('the push/fold tab: solve, progress, the claim with the model and the files, the grid and the node buttons', async (t) => {
  let looks = 0;
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 3, maxIterations: 500, converged: false, done: false } }
      : (looks += 1) < 2 ? { ok: true, pushfold: { phase: 'running', iterations: 11, maxIterations: 500, converged: false, done: false } } : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key) }),
  } });
  page.$('tab-pushfold').click();
  assert.equal(page.$('pf-form').hidden, false);
  assert.equal(page.$('pf-stacks').querySelectorAll('input').length, 2);
  page.$('pf-stacks').querySelectorAll('input')[0].value = '10';
  page.$('pf-form').dispatch('submit');
  await until(() => page.$('pf-line').textContent.includes('풀이 중'), 'the progress line');
  assert.equal(page.$('pf-stop').hidden, false);
  assert.equal(page.$('pf-submit').disabled, true, 'one solve at a time');
  await until(() => page.cells().length === 169, 'the grid');
  assert.deepEqual(page.posts('/api/lab/pushfold-solve')[0].body, { seats: 2, stacksBb: [10, 15], ante: false, payouts: null });
  assert.match(page.view(), /이 모델에서 이득 ≤ 0\.01BB/);
  assert.match(page.view(), /정확한 2인 표/);
  assert.match(page.view(), /allin2-v1\.bin ab12cd34/);
  assert.match(page.view(), /0\.0042BB/);
  assert.doesNotMatch(page.view(), /실제 덱 진단/, 'the diagnostic belongs to the 4-seat-and-more model');
  assert.equal(page.$('pf-stop').hidden, true);
  assert.deepEqual(page.buttons().slice(0, 2), ['SB 푸시', 'BB 콜 · SB 올인에 대해']);
  assert.equal(page.cells()[0].dataset.labCell, 'pf:0::AA');
  assert.match(page.cells()[0].title, /AA: 푸시 100\.0%/);
  page.press('BB 콜 · SB 올인에 대해');
  await until(() => page.cells()[0]?.dataset.labCell === 'pf:1:1:AA', 'the other node\'s grid');
});

test('a solve that did not converge shows the exact in-model gain as "덜 풀림" and makes no claim', async (t) => {
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 100, maxIterations: 100, converged: false, done: true }, result: result({ converged: false, claim: false, maxGain: 0.031, iterations: 100, maxIterations: 100 }) }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  assert.match(page.view(), /덜 풀림/);
  assert.match(page.view(), /0\.0310BB/);
  assert.doesNotMatch(page.view(), /이 모델에서 이득 ≤ 0\.01BB/);
});

test('4 seats and more: the model is named with its pot cap and tables, and the real-deck diagnostic is next to the claim', async (t) => {
  const model = { name: 'independent-seats', maxIn: 3, showdowns: { 2: 'exact-table', 3: 'sampled-table' }, tables: { pair: { file: 'allin2-v1.bin', sha256: SHA }, triple: { file: 'allin3-v1.bin', sha256: 'cd34ef56'.repeat(8) } }, assumptions: [] };
  const presets = { ...PRESETS, pushFold: { tables: { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: [] } } };
  const page = await open(t, { presets, script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 100, converged: true, done: true }, result: result({ modelKind: 'independent-seats', model, tableStdErrBound: 0.0025, positions: ['UTG', 'BTN', 'SB', 'BB'] }) }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-seats').value = '4'; page.$('pf-seats').dispatch('change');
  assert.equal(page.$('pf-stacks').querySelectorAll('input').length, 4);
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  assert.match(page.view(), /좌석 독립 근사 \+ 팟 최대 3인/);
  assert.match(page.view(), /allin3-v1\.bin cd34ef56/);
  assert.match(page.view(), /실제 덱 진단/);
  assert.match(page.view(), /실제 덱의 최적 대응 이득이 아닙니다/);
});

test('3 seats or more without the three-seat table: the form cannot be submitted and the commands that build it are shown; heads-up still can', async (t) => {
  const page = await open(t);
  page.$('tab-pushfold').click();
  assert.equal(page.$('pf-submit').disabled, false);
  page.$('pf-seats').value = '3'; page.$('pf-seats').dispatch('change');
  assert.equal(page.$('pf-submit').disabled, true);
  assert.match(page.view(), /allin3-v1\.bin/);
  assert.match(page.view(), /build-allin-tables\.js --table 3 --part 1\/8/);
  assert.match(page.view(), /몇 시간/);
  page.$('pf-seats').value = '2'; page.$('pf-seats').dispatch('change');
  assert.equal(page.$('pf-submit').disabled, false);
  assert.doesNotMatch(page.view(), /build-allin-tables/);
});

test('the trainer on the page: a question, an answer, the grade, and the review list with its note', async (t) => {
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 500, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key, 0.02) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  page.press('이 자리에서 한 문제');
  assert.match(page.view(), /AA/);
  page.press('폴드');
  assert.match(page.view(), /이 칸은 푸시입니다/);
  assert.match(page.view(), /틀린 칸 복습/);
  assert.match(page.view(), /새로 고치면 사라집니다/);
  assert.ok(page.buttons().includes('2인 · 스택 10·10BB · 앤티 없음 · 칩 EV · SB 푸시 · AA'));
  page.press('다음 문제');
  assert.doesNotMatch(page.view(), /이 칸은/);
});

test('a cover and a measurement run take everything of the tabs off the screen', async (t) => {
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 500, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  page.endMinute();
  await until(() => page.cells().length === 0, 'the grid is gone');
  assert.doesNotMatch(page.view(), /이 모델에서 이득/);
  assert.doesNotMatch(page.view(), /allin2-v1/);
  assert.match(page.view(), /확인/);
});

test('the push/fold form refuses a stack outside 5 to 25 BB before it asks', async (t) => {
  const page = await open(t);
  page.$('tab-pushfold').click();
  page.$('pf-stacks').querySelectorAll('input')[0].value = '4';
  page.$('pf-form').dispatch('submit');
  assert.match(page.$('pf-error').textContent, /5~25BB/);
  assert.equal(page.posts('/api/lab/pushfold-solve').length, 0);
  page.$('pf-stacks').querySelectorAll('input')[0].value = '26';
  page.$('pf-form').dispatch('submit');
  assert.equal(page.posts('/api/lab/pushfold-solve').length, 0);
});

test('the trainer takes one answer per question: the answer buttons are off once it is graded', async (t) => {
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 500, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key, 0.02) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  page.press('이 자리에서 한 문제');
  const answers = () => [...page.$('lab-view').querySelectorAll('button')].filter((b) => b.textContent === '푸시' || b.textContent === '폴드');
  assert.equal(answers().length, 2);
  assert.ok(answers().every((b) => !b.disabled));
  page.press('폴드');
  assert.ok(answers().every((b) => b.disabled));
});

test('the grid says which settings it was solved for, from the result and not from the form, and names the unit of an ICM gain', async (t) => {
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 500, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: result({ request: { seats: 2, stacksBb: [10, 10], ante: false, payouts: [6500, 3500] } }) }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  page.$('pf-stacks').querySelectorAll('input')[0].value = '20';       // the form moves on; the result does not
  assert.match(page.view(), /푼 설정: 2인 · 스택 10·10BB · 앤티 없음 · ICM 상금 6500\/3500/);
  assert.match(page.view(), /ICM 칩 환산 효용 기준/);
});

test('the bubble table shows the win rate it needs as text in the cell', async (t) => {
  const page = await open(t, { script: { '/api/lab/icm': ICM } });
  page.$('tab-icm').click();
  page.$('icm-form').dispatch('submit');
  await until(() => page.view().includes('버블 팩터'), 'the tables');
  assert.match(page.view(), /1\.20.*필요 54\.5%/);
});

test('leaving a tab takes its content off the screen even when the next paint fails', async (t) => {
  const page = await open(t, { script: { '/api/lab/icm': ICM } });
  page.$('tab-icm').click();
  page.$('icm-form').dispatch('submit');
  await until(() => page.view().includes('기대 상금 지분'), 'the share table');
  const lookup = page.doc.getElementById.bind(page.doc);
  page.doc.getElementById = (id) => { if (id === 'solve-line') throw new Error('a paint that fails'); return lookup(id); };
  page.$('tab-pushfold').click();
  assert.doesNotMatch(page.view(), /기대 상금 지분/);
  assert.doesNotMatch(page.view(), /버블 팩터/);
  page.doc.getElementById = lookup;
  await page.controller.settled();
  assert.ok(page.paintErrors.length >= 1, 'the paint did fail');
  page.paintErrors.splice(0);       // the failure is the test's own
});

test('a miss of an earlier solve stays listed with its settings, and cannot be asked while another solve is on screen', async (t) => {
  let stack = 10;
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 500, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: result({ request: { seats: 2, stacksBb: [stack, stack], ante: false, payouts: null } }) }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key, 0.02) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  page.press('이 자리에서 한 문제');
  page.press('폴드');
  const label = '2인 · 스택 10·10BB · 앤티 없음 · 칩 EV · SB 푸시 · AA';
  assert.ok(page.buttons().includes(label));
  stack = 20;
  page.$('pf-stacks').querySelectorAll('input')[0].value = '20';
  page.$('pf-stacks').querySelectorAll('input')[1].value = '20';
  page.$('pf-form').dispatch('submit');
  await until(() => page.view().includes('푼 설정: 2인 · 스택 20·20BB'), 'the second solve');
  const miss = [...page.$('lab-view').querySelectorAll('button')].find((b) => b.textContent === label);
  assert.ok(miss, 'the miss is still listed');
  assert.equal(miss.disabled, true);
  assert.match(miss.title, /다시 풀면/);
});

test('a resubmission whose repaint fails still leaves nothing of the earlier answer on screen after a tab change or the minute', async (t) => {
  let second = null;
  const page = await open(t, { script: { '/api/lab/icm': () => second ?? ICM } });
  page.$('tab-icm').click();
  page.$('icm-form').dispatch('submit');
  await until(() => page.view().includes('기대 상금 지분'), 'the share table');
  const lookup = page.doc.getElementById.bind(page.doc);
  second = { ok: false, code: 'ICM_INVALID' };
  page.doc.getElementById = (id) => { if (id === 'solve-line') throw new Error('a paint that fails'); return lookup(id); };
  page.$('icm-form').dispatch('submit');                          // clears the answer in the controller; the repaint fails
  await page.controller.settled();
  page.$('tab-pushfold').click();
  assert.doesNotMatch(page.view(), /기대 상금 지분/);
  page.doc.getElementById = lookup;
  await page.controller.settled();
  page.paintErrors.splice(0);
});

test('the bubble cell shows the risk premium as text as well', async (t) => {
  const page = await open(t, { script: { '/api/lab/icm': ICM } });
  page.$('tab-icm').click();
  page.$('icm-form').dispatch('submit');
  await until(() => page.view().includes('버블 팩터'), 'the tables');
  assert.match(page.view(), /필요 54\.5% · \+4\.5%p/);
});

test('the calculator names the payout structure of the answer on screen, and the page says how to build a table that went missing after the preset said present', async (t) => {
  const presets = { ...PRESETS, pushFold: { tables: { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: ['node tools/build-allin-tables.js --table 3 --part 1/8'] } } };
  const page = await open(t, { presets, script: { '/api/lab/icm': ICM, '/api/lab/pushfold-solve': () => ({ ok: false, code: 'PFLAB_TABLE_MISSING' }) } });
  page.$('tab-icm').click();
  page.$('icm-form').dispatch('submit');
  await until(() => page.view().includes('기대 상금 지분'), 'the share table');
  page.$('icm-payouts').value = 'winner-take-all'; page.$('icm-payouts').dispatch('change');   // the form moves on, the answer does not
  assert.match(page.view(), /상금 구조: sng-50-30-20 \(5000\/3000\/2000\)/);
  page.$('tab-pushfold').click();
  page.$('pf-seats').value = '3'; page.$('pf-seats').dispatch('change');
  assert.doesNotMatch(page.view(), /build-allin-tables/);
  page.$('pf-form').dispatch('submit');
  await until(() => page.view().includes('build-allin-tables.js --table 3 --part 1/8'), 'the build commands');
  assert.equal(page.$('pf-submit').disabled, true);
  page.$('pf-seats').value = '2'; page.$('pf-seats').dispatch('change');
  assert.equal(page.$('pf-submit').disabled, false, 'heads-up stays selectable');
});

test('a trainer button left on screen by a failed repaint grades nothing of the question that replaced it', async (t) => {
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 500, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 500, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => ({ ok: true, grid: grid(JSON.parse(init.body).key, 0.02) }),
  } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  page.press('이 자리에서 한 문제');
  const fold = [...page.$('lab-view').querySelectorAll('button')].find((b) => b.textContent === '폴드');
  const lookup = page.doc.getElementById.bind(page.doc);
  page.doc.getElementById = (id) => { if (id === 'solve-line') throw new Error('a paint that fails'); return lookup(id); };
  page.controller.pfAsk();                                        // a new question; the repaint fails, the old button stays
  page.doc.getElementById = lookup;
  fold.click();
  assert.equal(page.controller.state.pf.graded, null, 'the old button graded nothing');
  assert.deepEqual(page.controller.state.pf.misses, []);
  page.paintErrors.splice(0);
});

test('entering the calculator or the push/fold tab takes the earlier tab\'s content off the screen even when the paint fails', async (t) => {
  const page = await open(t);
  page.$('lab-view').append('postflop content: a solved spot');
  const lookup = page.doc.getElementById.bind(page.doc);
  page.doc.getElementById = (id) => { if (id === 'solve-line') throw new Error('a paint that fails'); return lookup(id); };
  page.$('tab-icm').click();
  assert.doesNotMatch(page.view(), /postflop content/);
  page.doc.getElementById = lookup;
  await page.controller.settled();
  page.paintErrors.splice(0);
});

test('a two-seat table that went wrong is said so and stops every solve, while the three-seat table keeps its own status', async (t) => {
  const presets = { ...PRESETS, pushFold: { tables: { pair: 'present', triple: 'present', tripleFile: 'allin3-v1.bin', build: [] } } };
  const page = await open(t, { presets, script: { '/api/lab/pushfold-solve': () => ({ ok: false, code: 'PFLAB_TABLE_MISMATCH', table: 'pair' }) } });
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.view().includes('allin2-v1.bin'), 'the note');
  assert.match(page.view(), /저장소에 고정된 값과 다릅니다/);
  assert.equal(page.$('pf-submit').disabled, true);
  assert.doesNotMatch(page.view(), /allin3-v1\.bin/);
});

test('with both tables wrong the page does not say that heads-up still works', async (t) => {
  const presets = { ...PRESETS, pushFold: { tables: { pair: 'missing', triple: 'missing', tripleFile: 'allin3-v1.bin', build: ['node tools/build-allin-tables.js --table 3 --part 1/8'] } } };
  const page = await open(t, { presets });
  page.$('tab-pushfold').click();
  page.$('pf-seats').value = '3'; page.$('pf-seats').dispatch('change');
  assert.match(page.view(), /allin2-v1\.bin/);
  assert.match(page.view(), /allin3-v1\.bin/);
  assert.doesNotMatch(page.view(), /헤즈업\)은 지금도 풀 수 있습니다/);
});

test('a read of the finished solve that failed, its result or a node\'s grid, is made again with the page\'s own button (#596)', async (t) => {
  const refuse = { result: 0, node: 0 };
  const no = { ok: false, code: 'LOCKED' };
  const once = (what, answer) => (refuse[what] > 0 ? ((refuse[what] -= 1), no) : answer);
  const looks = { n: 0 };
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => {
      if (init.method === 'POST') return { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } };
      looks.n += 1;
      return once('result', { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 100, converged: true, done: true }, result: result() });
    },
    '/api/lab/pushfold-node': (path, init) => once('node', { ok: true, grid: grid(JSON.parse(init.body).key) }),
  } });
  const { state } = page.controller;
  const retry = page.$('lab-retry');
  const nodes = () => page.posts('/api/lab/pushfold-node').map((r) => r.body.key);
  page.$('tab-pushfold').click();
  refuse.node = 1;
  page.$('pf-form').dispatch('submit');
  await until(() => state.pf.error === 'LOCKED', 'the first grid refused');
  await page.controller.settled();
  assert.deepEqual([page.cells().length, retry.hidden], [0, false]);
  retry.click();
  assert.equal(state.pf.error, null, 'what was said of the read goes as it is made again');
  await until(() => page.cells().length === 169, 'the grid');
  assert.deepEqual([state.pf.error, retry.hidden, nodes()], [null, true, ['0:', '0:']]);
  // A node picked: that node is what is asked for again. Another picked meanwhile takes the failure with it.
  refuse.node = 1;
  page.press('BB 콜 · SB 올인에 대해');
  await page.controller.settled();
  assert.equal(retry.hidden, false);
  retry.click();
  await until(() => page.cells()[0]?.dataset.labCell === 'pf:1:1:AA', 'the node picked');
  refuse.node = 1;
  await page.controller.pfPick('0:');
  assert.equal(retry.hidden, false);
  const pick = page.controller.pfPick('1:1');
  assert.deepEqual([state.retryContent, state.pf.error, retry.hidden], [null, null, true]);
  await pick;
  assert.equal(state.pf.grid.key, '1:1');
  // The result itself, read again as the tab is opened again.
  await page.controller.setMode('icm');
  refuse.result = 1;
  await page.controller.setMode('pushfold');
  await page.controller.settled();
  assert.deepEqual([state.pf.error, state.pf.result, retry.hidden], ['LOCKED', null, false]);
  const seen = looks.n;
  retry.click();
  await until(() => page.cells().length === 169, 'the grid again');
  assert.deepEqual([looks.n, state.pf.error, retry.hidden], [seen + 1, null, true]);
  // A cover takes it off with the content; what the tab shows after it is read afresh.
  refuse.node = 1;
  await page.controller.pfPick('0:');
  assert.equal(retry.hidden, false);
  page.endMinute();
  assert.deepEqual([state.retryContent, retry.hidden], [null, true]);
});

test('the button of a read of the finished solve that failed goes as the read is let go of, also when the paint after it fails (#596)', async (t) => {
  for (const [what, act] of [['another solve', (page) => page.controller.pfStart({ seats: 2, stacksBb: [9, 9], ante: false, payouts: null })], ['another node', (page) => page.controller.pfPick('1:1')]]) {
    const refuse = { node: 1 };
    const page = await open(t, { script: {
      '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } }
        : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 100, converged: true, done: true }, result: result() }),
      '/api/lab/pushfold-node': (path, init) => (refuse.node > 0 ? ((refuse.node -= 1), { ok: false, code: 'LOCKED' }) : { ok: true, grid: grid(JSON.parse(init.body).key) }),
    } });
    const retry = page.$('lab-retry');
    page.$('tab-pushfold').click();
    page.$('pf-form').dispatch('submit');
    await until(() => page.controller.state.pf.error === 'LOCKED', 'the first grid refused');
    await page.controller.settled();
    assert.equal(retry.hidden, false);
    const lookup = page.doc.getElementById;
    page.doc.getElementById = (id) => { if (id === 'lab-retry') throw new Error('a paint that fails'); return lookup.call(page.doc, id); };
    const acted = act(page);
    const hidden = retry.hidden;
    page.doc.getElementById = lookup;
    assert.ok(page.paintErrors.length >= 1, 'the paint did fail');
    page.paintErrors.splice(0);
    await acted;
    await page.controller.settled();
    assert.equal(hidden, true, what);
  }
});

test('a missed hand whose node could not be read is asked again once it can (#596)', async (t) => {
  let refused = false;
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 100, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => { if (refused) { refused = false; return { ok: false, code: 'LOCKED' }; } return { ok: true, grid: grid(JSON.parse(init.body).key, 0.02) }; },
  } });
  const { state } = page.controller;
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  for (let round = 0; round < 50 && state.pf.misses.length === 0; round += 1) { page.controller.pfAsk(); page.controller.pfAnswer(state.pf.question.p < 0.5 ? 'go' : 'fold'); }
  const [miss] = state.pf.misses;
  assert.ok(miss);
  refused = true;
  await page.controller.pfReview(0);
  assert.deepEqual([state.pf.question, page.$('lab-retry').hidden], [null, false]);
  page.$('lab-retry').click();
  await page.controller.settled();
  assert.deepEqual([state.pf.question?.key, state.pf.question?.cls, state.pf.error], [miss.key, miss.cls, null]);
});

test('a missed hand picked while the read made again waits its turn is asked: that read is no longer the one wanted (#596)', async (t) => {
  let refused = false;
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 100, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => { if (refused) { refused = false; return { ok: false, code: 'LOCKED' }; } return { ok: true, grid: grid(JSON.parse(init.body).key, 0.02) }; },
  } });
  const { state } = page.controller;
  const nodes = () => page.posts('/api/lab/pushfold-node').map((r) => r.body.key);
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  for (let round = 0; round < 50 && state.pf.misses.length === 0; round += 1) { page.controller.pfAsk(); page.controller.pfAnswer(state.pf.question.p < 0.5 ? 'go' : 'fold'); }
  const [miss] = state.pf.misses;
  assert.ok(miss);
  const other = ['0:', '1:1'].find((key) => key !== miss.key);
  refused = true;
  await page.controller.pfPick(other);
  assert.deepEqual([state.pf.error, page.$('lab-retry').hidden], ['LOCKED', false]);
  const before = nodes().length;
  page.$('lab-retry').click();
  await page.controller.pfReview(0);
  await page.controller.settled();
  assert.deepEqual([state.pf.question?.key, state.pf.question?.cls, state.pf.grid?.key, state.pf.error], [miss.key, miss.cls, miss.key, null]);
  assert.deepEqual(nodes().slice(before), [miss.key], 'and its node is read once');
});

test('a read of the finished solve that failed waits for the user, however often its tab was opened meanwhile (#596)', async (t) => {
  let refused = 0;
  const page = await open(t, { script: {
    '/api/lab/pushfold-solve': (path, init) => (init.method === 'POST' ? { ok: true, pushfold: { id: 'abc', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } }
      : { ok: true, pushfold: { phase: 'done', iterations: 25, maxIterations: 100, converged: true, done: true }, result: result() }),
    '/api/lab/pushfold-node': (path, init) => (refused > 0 ? ((refused -= 1), { ok: false, code: 'LOCKED' }) : { ok: true, grid: grid(JSON.parse(init.body).key) }),
  } });
  const { state } = page.controller;
  const nodes = () => page.posts('/api/lab/pushfold-node').length;
  page.$('tab-pushfold').click();
  page.$('pf-form').dispatch('submit');
  await until(() => page.cells().length === 169, 'the grid');
  const before = nodes();
  refused = 1;
  for (const tab of ['spot', 'pushfold', 'spot', 'pushfold']) page.$(`tab-${tab}`).click();
  await page.controller.settled();
  assert.deepEqual([nodes(), state.pf.grid, state.pf.error, page.$('lab-retry').hidden], [before + 1, null, 'LOCKED', false]);
  page.$('lab-retry').click();
  await until(() => page.cells().length === 169, 'the grid again');
  assert.deepEqual([nodes(), state.pf.error, page.$('lab-retry').hidden], [before + 2, null, true]);
});
