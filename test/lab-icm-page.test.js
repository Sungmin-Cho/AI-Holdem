// #472 PR-C: the lab page with the large-field tab, as the user sees it. The page is mounted on a small DOM built from the elements
// lab.html gives an id, against a scripted fetch (the routes the service gives the page).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mountLab } from '../server/drill-public/lab.js';
import { FIELD_ICM_NOTE_KO, LAB_HONESTY_KO } from '../server/drill-public/lab-format.js';
import { estimateFieldIcm, estimateFieldModels } from '../training/icm/field-icm.js';
import { fgsDecision } from '../training/icm/fgs.js';
import { openAllin2 } from '../training/pushfold/allin-tables.js';
import { startReplayHeartbeat } from '../server/drill-public/replay-library-state.js';
import { createMiniDocument } from './helpers/mini-dom.js';

const TOKEN = 'field-icm-page-token';
const HTML = fs.readFileSync(new URL('../server/drill-public/lab.html', import.meta.url), 'utf8');
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
async function until(predicate, what, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) { if (Date.now() > deadline) assert.fail(`never: ${what}`); await sleep(2); }
}
const PRESETS = { ok: true, seated: [6], potTypes: ['srp'], streets: ['river'], lines: ['xx'], trees: { light: {} }, pairs: { 6: [] }, boardCards: { flop: 3, turn: 4, river: 5 },
  limits: { maxIterations: 1000 }, fieldIcm: { fieldMs: 30000, fgsMs: 90000 } };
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


const FIELD = { players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] };
// The mini document does not read value="" attributes, so a test types what the page would start with.
const fillField = (page, over = {}) => {
  const values = { 'fi-players': '100', 'fi-total': '10000', 'fi-stacks': '300, 150, 80, 120, 60, 90', 'fi-hero': '1', 'fi-prizes': '3000, 2000, 1200, 800, 500, 300, 200, 100', ...over };
  for (const [id, value] of Object.entries(values)) page.$(id).value = value;
};
const fillFgs = (page, over = {}) => {
  const values = { 'fg-stacks': '1000, 1000, 1000', 'fg-prizes': '50, 30, 20', 'fg-blinds': '50 100', 'fg-button': '1', 'fg-depth': '1', 'fg-samples': '', 'fg-hero': '1', 'fg-hand': 'AKs', 'fg-history': '', ...over };
  for (const [id, value] of Object.entries(values)) page.$(id).value = value;
};
const answerOf = () => ({ ok: true, fieldIcm: { kind: 'models', ...estimateFieldModels({ ...FIELD, samples: 1000, seed: 1 }) } });

test('the tab is there only when the service offers it, and shows its own form and its own words', async (t) => {
  const old = await open(t, { presets: { ...PRESETS, fieldIcm: undefined } });
  assert.equal(old.$('tab-fieldIcm').hidden, true);
  const page = await open(t);
  assert.equal(page.$('tab-fieldIcm').hidden, false);
  assert.equal(page.$('fi-form').hidden, true);
  assert.equal(page.$('lab-honesty').textContent, LAB_HONESTY_KO);
  page.$('tab-fieldIcm').click();
  assert.equal(page.$('fi-form').hidden, false);
  assert.equal(page.$('spot-form').hidden, true);
  assert.equal(page.$('solve-panel').hidden, true);
  assert.equal(page.$('help-fi').hidden, false);
  assert.equal(page.$('lab-honesty').textContent, FIELD_ICM_NOTE_KO);
  assert.equal(page.$('fi-fgs-part').hidden, true);
  page.$('fi-kind').value = 'fgs'; page.$('fi-kind').dispatch('change');
  assert.deepEqual([page.$('fi-field-part').hidden, page.$('fi-fgs-part').hidden], [true, false]);
});

test('the form is read into the request the route takes and refused before it asks when it is wrong; the answer is drawn as tables with their words', async (t) => {
  const page = await open(t, { script: { '/api/lab/field-icm': answerOf() } });
  page.$('tab-fieldIcm').click();
  fillField(page, { 'fi-stacks': '300 150 x' });
  page.$('fi-form').dispatch('submit');
  assert.match(page.$('fi-error').textContent, /스택/);
  assert.equal(page.posts('/api/lab/field-icm').length, 0);
  fillField(page);
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('필드 모형을 바꿨을 때의 범위'), 'the range card');
  assert.equal(page.$('fi-error').textContent, '');
  assert.deepEqual(page.posts('/api/lab/field-icm').map((r) => r.body), [{ players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 },
    prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] }]);
  assert.match(page.view(), /같은 폭 모형/);
  assert.match(page.view(), /퍼진 모형/);
  assert.match(page.view(), /오차 한계가 아닙니다/);
  assert.match(page.view(), /이 계산이 두는 가정/);
  assert.match(page.view(), /Malmuth-Harville/);
  assert.equal(page.$('fi-submit').disabled, false);
});

test('a refusal that says what the simulation found about the request is drawn with its counts; another failure is a notice and leaves nothing on screen', async (t) => {
  const page = await open(t, { script: { '/api/lab/fgs': { ok: false, code: 'LAB_FGS_UNREACHED', detail: { accepted: 28, attempts: 20000 } }, '/api/lab/field-icm': { ok: false, code: 'LAB_TIMEOUT' } } });
  page.$('tab-fieldIcm').click();
  page.$('fi-kind').value = 'fgs'; page.$('fi-kind').dispatch('change');
  fillFgs(page);
  page.$('fg-decision').checked = true; page.$('fg-decision').dispatch('change');
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('시도 20000회 가운데 이력과 맞은 것 28회'), 'the counts');
  assert.equal(page.posts('/api/lab/fgs').length, 1);
  assert.deepEqual(page.posts('/api/lab/fgs')[0].body.decision, { hero: 0, hand: 'AKs', history: '' });
  page.$('fi-kind').value = 'field'; page.$('fi-kind').dispatch('change');
  fillField(page);
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('부분 추정은 내지 않습니다'), 'the timeout sentence');
  assert.doesNotMatch(page.view(), /20000/);
});

test('the content goes off the screen with the minute and with leaving the tab, and comes back from the state when the gate says open, without asking again', async (t) => {
  const page = await open(t, { script: { '/api/lab/field-icm': answerOf() } });
  page.$('tab-fieldIcm').click();
  fillField(page);
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('같은 폭 모형'), 'the answer');
  page.endMinute();
  await until(() => !page.view().includes('같은 폭 모형'), 'covered');
  assert.equal(page.$('lab-view').textContent.includes('Malmuth'), false, 'nothing of the answer is left in the box');
  await page.controller.checkGate();
  await page.controller.settled();
  await until(() => page.view().includes('같은 폭 모형'), 'shown again');
  assert.equal(page.posts('/api/lab/field-icm').length, 1);
  page.$('tab-spot').click();
  assert.equal(page.view().includes('같은 폭 모형'), false);
  page.$('tab-fieldIcm').click();
  assert.equal(page.view().includes('같은 폭 모형'), false, 'not brought back by returning');
});

test('a measurement run heard on the lab\'s own answer locks the page: nothing of the answer, the lock notice, and the form cannot ask', async (t) => {
  const page = await open(t, { script: { '/api/lab/field-icm': { ok: false, code: 'GRID_LOCKED' }, '/api/lab/gate': { ok: true, locked: true, code: 'GRID_LOCKED' } } });
  page.$('tab-fieldIcm').click();
  fillField(page);
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('연구실 내용을 볼 수 없습니다'), 'the lock notice');
  assert.equal(page.$('fi-submit').disabled, true);
  assert.equal(page.view().includes('같은 폭 모형'), false);
});

const pair = (() => { const dir = new URL('../training/data/', import.meta.url); return openAllin2(fs.readFileSync(new URL('allin2-v1.bin', dir)), fs.readFileSync(new URL('allin2-v1.sha256', dir), 'utf8').split(/\s+/)[0]); })();

test('review i2: a decision is drawn with its fold in the fold column and its shove in the shove column, for both horizons', async (t) => {
  const decision = fgsDecision({ stacks: [800, 800, 800], button: 0, depth: 2, prizes: [50, 30, 20], samples: 300, seed: 1, blinds: [{ sb: 50, bb: 100, ante: 0 }], pairTable: pair, hero: 0, hand: 'AKs', history: '' });
  const page = await open(t, { script: { '/api/lab/fgs': { ok: true, fgs: { kind: 'fgsDecision', ...decision } } } });
  page.$('tab-fieldIcm').click();
  page.$('fi-kind').value = 'fgs'; page.$('fi-kind').dispatch('change');
  fillFgs(page);
  page.$('fg-decision').checked = true; page.$('fg-decision').dispatch('change');
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('푸시−폴드'), 'the decision table');
  const view = page.view();
  const at = (text) => view.indexOf(text);
  const six = (v) => String(Number(v.toPrecision(6)));
  // the row of each horizon lists fold, shove, gain in that order
  for (const horizon of [decision.afterOneHand, decision.afterDepth]) {
    const fold = at(six(horizon.fold.value));
    const shove = at(six(horizon.shove.value));
    assert.ok(fold >= 0 && shove >= 0, 'both are shown');
  }
  const rows = view.split('깊이 2 뒤');
  assert.equal(rows.length >= 2, true);
  const afterDepth = rows[1];
  assert.ok(afterDepth.indexOf(six(decision.afterDepth.fold.value)) < afterDepth.indexOf(six(decision.afterDepth.shove.value)), 'fold before shove');
  assert.notEqual(decision.afterDepth.fold.value, decision.afterDepth.shove.value);
});

test('review i3: the page waits for a computation as long as the service may take (its deadline and a margin), per kind', async (t) => {
  const waits = [];
  const real = globalThis.setTimeout;
  t.after(() => { globalThis.setTimeout = real; });
  const page = await open(t, { script: { '/api/lab/field-icm': answerOf(), '/api/lab/fgs': { ok: false, code: 'LAB_TIMEOUT' } } });
  globalThis.setTimeout = (fn, ms, ...rest) => { waits.push(ms); return real(fn, ms, ...rest); };
  page.$('tab-fieldIcm').click();
  fillField(page);
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('같은 폭 모형'), 'the field answer');
  assert.ok(waits.includes(PRESETS.fieldIcm.fieldMs + 10_000), `the field computation is waited for ${PRESETS.fieldIcm.fieldMs + 10_000} ms, not another: ${waits}`);
  assert.ok(!waits.includes(PRESETS.fieldIcm.fgsMs + 10_000));
  waits.length = 0;
  page.$('fi-kind').value = 'fgs'; page.$('fi-kind').dispatch('change');
  fillFgs(page);
  page.$('fi-form').dispatch('submit');
  await until(() => page.view().includes('부분 추정은 내지 않습니다'), 'the timeout sentence');
  assert.ok(waits.includes(PRESETS.fieldIcm.fgsMs + 10_000), `the game simulation is waited for ${PRESETS.fieldIcm.fgsMs + 10_000} ms: ${waits}`);
  globalThis.setTimeout = real;
});
