// Issue 406 (part B): the lobby's ante and payout controls, and what the table, the final
// screen and the replays say about a tournament's ante, places and prizes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { normalizeSetup } from '../shared/game-setup.js';
import { createGame, legalFor, applyAction, startHand } from '../engine/hand.js';
import { viewFor } from '../engine/views.js';
import { replayRecord } from '../shared/hand-replay.js';
import { placementsOf } from '../shared/tournament-equity.js';
import { hudFromState } from '../tools/host-insights.js';
import { formatAmount, formatSignedAmount } from '../server/public/chip-format.js';
import { equityText, payoutText, rankLabel, shareText } from '../server/public/final-summary.js';
import { paintFinalPanel } from '../server/public/final-panel.js';
import { DISPLAY_KEYS, currentDisplaySettings, saveDisplaySetting } from '../server/public/display-settings.js';
import { formatReplay } from '../server/public/replay-format.js';
import { buildReplaySteps } from '../server/public/replay-model.js';
import { anteOf, createProjector } from '../server/public/replay-perspective.js';
import { mountReplayPlayer } from '../server/public/replay-player.js';
import { participantSummary, seatPresentation, viewerId, isSpectating } from '../server/public/seat-format.js';
import { createMiniDocument } from './helpers/mini-dom.js';

const source = fs.readFileSync(new URL('../server/public/lobby.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../server/public/lobby.html', import.meta.url), 'utf8');
const between = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `lobby.js has ${from} … ${to}`);
  return source.slice(start, end);
};

// Every named control of the setup form, read from lobby.html itself: its default value is the
// selected (or first) option, or the value attribute.
function controls() {
  const form = html.slice(html.indexOf('<form id="setup-form"'), html.indexOf('</form>'));
  const fields = {};
  for (const [tag, kind] of form.matchAll(/<(input|select)\b[^>]*>/g)) {
    const attr = (name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
    const name = attr('name');
    if (!name || name === 'mode') continue;
    if (kind === 'input') { fields[name] = { name, type: attr('type') ?? 'text', value: attr('value') ?? 'on', checked: / checked\b/.test(tag) }; continue; }
    const at = form.indexOf(tag);
    const options = [...form.slice(at, form.indexOf('</select>', at)).matchAll(/<option([^>]*)>([^<]*)/g)]
      .map(([, attrs, text]) => ({ value: /value="([^"]*)"/.exec(attrs)?.[1] ?? text.trim(), text: text.trim(), selected: / selected\b/.test(attrs) }));
    fields[name] = { name, type: 'select-one', options, value: (options.find((option) => option.selected) ?? options[0]).value, checked: false };
  }
  return fields;
}
function lobby({ room = null, over = {}, mode = 'tournament' } = {}) {
  const fields = controls();
  for (const [name, value] of Object.entries(over)) { assert.ok(fields[name], name); fields[name].value = String(value); }
  const nodes = new Map();
  const $ = (id) => {
    if (id === 'ai-count') return fields.aiCount;
    if (!nodes.has(id) && !html.includes(` id="${id}"`)) return null;
    if (!nodes.has(id)) nodes.set(id, { id, hidden: false, disabled: false, textContent: '', value: id === 'total-seats' ? '6' : '', dataset: {}, setAttribute() {} });
    return nodes.get(id);
  };
  const radio = { value: mode };
  const form = { elements: { ...fields, mode: [], namedItem: (name) => fields[name] ?? null } };
  class FormData {
    get(name) { return name === 'mode' ? radio.value : !fields[name] ? null : fields[name].type === 'checkbox' ? (fields[name].checked ? 'on' : null) : fields[name].value; }
    has(name) { return this.get(name) !== null; }
  }
  const context = { $, form, FormData, snapshot: { state: 'lobby', room }, normalizeSetup, formatAmount, validationShown: false, commands: [], errors: [], marked: [],
    OPPONENT_HELP: {}, PACE_LABELS: { normal: '보통' }, paintSeatDots(count) { context.dots = count; }, markFieldError(error) { context.marked.push(error?.field ?? null); return error ? context.fieldInputs(error.field)[0] : null; },
    showError(error) { context.errors.push(error.field); }, confirm(run) { run(); }, command(kind, setup) { context.commands.push(setup); } };
  vm.createContext(context);
  vm.runInContext(source.match(/^const roomIsLive = .*$/m)[0].replace('const roomIsLive', 'var roomIsLive'), context);
  vm.runInContext(between('form.onchange = () => {', 'const OPPONENT_HELP'), context);
  vm.runInContext(between('function setupFromForm()', '/** Shows the failing field inline').replace('const FIELD_ERRORS', 'var FIELD_ERRORS'), context);
  vm.runInContext(between('form.onsubmit = (e) => {', '$("review").onclick'), context);
  for (const field of Object.values(fields)) Object.assign(field, { setAttribute() {}, closest: () => null, focus() { context.focused = field.name; } });
  const submit = () => { context.commands.length = 0; context.errors.length = 0; context.focused = null; form.onsubmit({ preventDefault() {} }); return context.commands[0] ?? null; };
  return { context, $, fields, form, radio, submit };
}
const plain = (value) => JSON.parse(JSON.stringify(value));

test('U1: a lobby tournament without an ante, winner-take-all, sends the setup it always sent', () => {
  // (what a new tournament starts with is the script's to say: test/lobby-ante-default.test.js)
  const page = lobby();
  assert.deepEqual([page.fields.ante.value, page.fields.payouts.value, page.fields.anteBbPercent.value], ['off', 'winner-take-all', '100']);
  const setup = page.submit();
  for (const key of ['ante', 'anteBbPercent', 'payouts']) assert.equal(Object.hasOwn(setup, key), false, key);
  page.form.onchange();
  assert.deepEqual(['ante-percent-field', 'payout-shares-field', 'tournament-rules-help'].map((id) => page.$(id).hidden), [true, true, false]);
  assert.match(page.$('setup-summary').textContent, / · 앤티 없음$/);
  assert.doesNotMatch(page.$('setup-summary').textContent, /상금/);
  // A cash game never sends them, whatever the hidden controls hold.
  const cash = lobby({ mode: 'cash-training', over: { ante: 'bb', payouts: 'custom', payoutShares: 'x' } });
  const sent = cash.submit();
  for (const key of ['ante', 'anteBbPercent', 'payouts']) assert.equal(Object.hasOwn(sent, key), false, key);
  cash.form.onchange();
  assert.equal(cash.$('tournament-rules-help').hidden, true);
});

test('U2: the chosen ante and payouts are the ones the start command carries and the summary names', () => {
  const page = lobby({ over: { ante: 'bb', anteBbPercent: 50, payouts: 'sng-50-30-20' } });
  const setup = plain(page.submit());
  assert.deepEqual([setup.ante, setup.anteBbPercent, setup.payouts], ['bb', 50, 'sng-50-30-20']);
  page.form.onchange();
  assert.deepEqual(['ante-percent-field', 'payout-shares-field'].map((id) => page.$(id).hidden), [false, true]);
  for (const id of ['setup-summary', 'details-value']) assert.match(page.$(id).textContent, / · BB 앤티 50% · 상금 50 \/ 30 \/ 20%( · |$)/, id);
  for (const [runtime, label] of [['policy', '로컬 정책'], ['llm', 'LLM'], ['jev', 'JEV']]) {
    page.fields.opponentRuntime.value = runtime;
    page.form.onchange();
    assert.ok(page.$('setup-summary').textContent.startsWith(`토너먼트 · ${label} · 총 6명 · `), page.$('setup-summary').textContent);
  }
  page.fields.opponentRuntime.value = 'policy';
  // The whole big blind is the ante's usual size: it is not repeated.
  page.fields.anteBbPercent.value = '100';
  page.form.onchange();
  assert.match(page.$('setup-summary').textContent, / · BB 앤티 · 상금/);
  // A custom list in percent: parts of 10000, two decimals at most.
  page.fields.payouts.value = 'custom';
  for (const [text, shares] of [['50, 30, 20', [5000, 3000, 2000]], ['33.34 33.33 33.33', [3334, 3333, 3333]], ['65%/35%', [6500, 3500]], ['65 %, 35 %', [6500, 3500]], ['050, 050', [5000, 5000]], ['71.1,28.9', [7110, 2890]], ['65, 30, 5', [6500, 3000, 500]], ['100', [10000]]]) {
    page.fields.payoutShares.value = text;
    assert.deepEqual(plain(page.submit()).payouts, shares, text);
  }
  page.form.onchange();
  assert.equal(page.$('payout-shares-field').hidden, false);
  page.fields.payoutShares.value = '65, 35';
  page.form.onchange();
  assert.match(page.$('setup-summary').textContent, / · 상금 65 \/ 35%$/);
});

test('U3: a structure the game would refuse is refused in the form, at the field that holds it', () => {
  // Nothing is marked while the form is first filled in: the start button shows what is wrong.
  const typing = lobby({ over: { payouts: 'custom', payoutShares: '50' } });
  typing.form.onchange();
  assert.deepEqual(typing.context.marked, []);
  typing.submit();
  typing.context.marked.length = 0;
  typing.form.onchange();
  assert.deepEqual(typing.context.marked, ['payouts']);
  // What the last valid setup said about itself goes with it.
  typing.fields.payouts.value = 'winner-take-all';
  typing.form.onchange();
  assert.match(typing.$('setup-assistance').textContent, /쇼다운 모두 공개/);
  typing.fields.payouts.value = 'custom';
  typing.form.onchange();
  assert.equal(typing.$('setup-assistance').textContent, '유효한 설정을 입력하면 시작 전 요약을 확인할 수 있습니다.');
  assert.equal(typing.$('details-value').textContent, '설정 확인 필요');
  delete typing.context.FIELD_ERRORS.payouts;
  typing.form.onchange();
  assert.equal(typing.$('setup-summary').textContent, '설정 확인 필요 · 입력값을 확인하세요.');
  const page = lobby({ over: { payouts: 'custom' } });
  for (const text of ['', '50, 30', '20, 30, 50', '50, 30, 20.001', '50, 50, 0', 'fifty', '-50, 150', '101, -1', '20,20,20,20,10,5,5', '0050, 0050', '6%5/35%', '5%0, 50%', '50%%, 50%', '%50, 50']) {
    page.fields.payoutShares.value = text;
    assert.equal(page.submit(), null, text);
    assert.deepEqual([plain(page.context.errors), page.context.focused], [['payouts'], 'payoutShares'], text);
  }
  page.form.onchange();
  assert.match(page.$('setup-summary').textContent, /^설정 확인 필요 · 상금 구조를 확인하세요\. 직접 입력은 1위부터 적고 아래 순위가 위 순위보다 클 수 없으며 합이 100%여야 하고, 상금 자리는 총 인원보다 많을 수 없습니다\. 50 \/ 30 \/ 20%는 3명, 9자리는 9명부터 고를 수 있습니다\.$/);
  // A preset that needs more seats than the game has.
  page.fields.payouts.value = 'mtt-ft-9';
  assert.equal(page.submit(), null);
  assert.equal(page.context.focused, 'payouts');
  page.fields.aiCount.value = '8';
  assert.equal(page.submit().payouts, 'mtt-ft-9');
  for (const percent of ['9', '101', '50.5', '']) {
    const ante = lobby({ over: { ante: 'bb', anteBbPercent: percent } });
    assert.equal(ante.submit(), null, percent);
    assert.equal(ante.context.focused, 'anteBbPercent', percent);
    ante.form.onchange();
    assert.match(ante.$('setup-summary').textContent, / · 앤티 크기는 BB의 10~100% 정수로 입력하세요\.$/);
  }
  const blinds = lobby({ over: { ante: 'bb', blinds: '40/50' } });
  assert.equal(blinds.submit(), null);
  assert.equal(blinds.context.focused, 'blinds');
  blinds.form.onchange();
  assert.match(blinds.$('setup-summary').textContent, / · BB 앤티를 쓰면 작은 블라인드는 큰 블라인드의 절반 이하여야 합니다\. 상세 설정에서 앤티를 '없음'으로 바꾸면 이 블라인드를 쓸 수 있습니다\.$/);
  const digits = lobby({ over: { ante: 'bb', blinds: '40' } });
  digits.form.onchange();
  assert.match(digits.$('setup-summary').textContent, / · 블라인드는 "작은 블라인드\/큰 블라인드" 숫자로 입력하세요\. 예: 25\/50\. BB 앤티를 쓰면 작은 블라인드는 큰 블라인드의 절반 이하여야 합니다\.$/);
});

test('U4: while a room is open the payouts are checked against the room\'s seats, not the form\'s', () => {
  // A new host tab on an open nine-seat room: its form still says six.
  const nine = lobby({ room: { status: 'open', totalSeats: 9 }, over: { payouts: 'mtt-ft-9' } });
  assert.equal(nine.$('total-seats').value, '6');
  const setup = nine.submit();
  assert.deepEqual([setup.payouts, setup.totalSeats], ['mtt-ft-9', 9]);
  nine.form.onchange();
  assert.match(nine.$('setup-summary').textContent, /총 9명 .* · 상금 파이널 테이블 9자리$/);
  assert.equal(nine.$('seats').textContent, '호스트 포함 총 9명 · 빈 자리는 AI');
  const two = lobby({ room: { status: 'open', totalSeats: 2 }, over: { payouts: 'sng-50-30-20' } });
  assert.equal(two.submit(), null);
  assert.deepEqual(plain(two.context.errors), ['payouts']);
  // A closed room seats nobody: the AI count decides again.
  const closed = lobby({ room: { status: 'closed', totalSeats: 9 }, over: { payouts: 'mtt-ft-9' } });
  assert.equal(closed.submit(), null);
});

test('U6: a room opened, resized or closed repaints the seats and the settings they allow', () => {
  const screen = lobby({ over: { payouts: 'sng-50-30-20', ante: 'bb' } });
  vm.runInContext(`var roomShown; function follow() { ${source.match(/^ +if \(\w+\(\) !== roomShown\).*$/m)[0]} }`, screen.context);
  const text = (id) => screen.$(id).textContent;
  const seen = (room) => {
    screen.context.snapshot.room = room;
    screen.context.follow();
    assert.equal(screen.context.dots, Number(/총 (\d)명/.exec(text('seats'))[1]), 'as many seats drawn as named');
    return [text('seats'), /총 (\d)명/.exec(text('setup-summary'))?.[1] ?? null, text('details-value')];
  };
  const own = seen(null);
  assert.deepEqual(own.slice(0, 2), ['나 1명 + AI 5명 = 총 6명', '6']);
  assert.match(own[2], / · BB 앤티 · 상금 50 \/ 30 \/ 20%/);
  assert.deepEqual(seen({ status: 'open', totalSeats: 9 }).slice(0, 2), ['호스트 포함 총 9명 · 빈 자리는 AI', '9']);
  assert.deepEqual(seen({ status: 'open', totalSeats: 3 }).slice(0, 2), ['호스트 포함 총 3명 · 빈 자리는 AI', '3']);
  // Two seats cannot pay three places: nothing of the settings before it is left standing.
  const two = seen({ status: 'open', totalSeats: 2 });
  assert.deepEqual(two, ['호스트 포함 총 2명 · 빈 자리는 AI', null, '설정 확인 필요']);
  assert.match(text('setup-summary'), /^설정 확인 필요 · 상금 구조를 확인하세요/);
  assert.deepEqual(seen({ status: 'closed', totalSeats: 2 }), own);
});

test('U5: the setup the server keeps as its default fills the ante and the payouts in, a custom list as percents', () => {
  const fill = (defaults) => {
    const page = lobby();
    Object.assign(page.context, { snapshot: { ...page.context.snapshot, defaultSetup: defaults }, appliedDefaults: false });
    page.form.elements.mode = [];
    // (the whole block that puts the server's default setup on the form)
    vm.runInContext(between('if (!appliedDefaults && snapshot.defaultSetup) {', '\n  render();\n}\nconst BOOT_ORDER'), page.context);
    assert.equal(page.context.appliedDefaults, true);
    return page;
  };
  const custom = fill({ mode: 'tournament', ante: 'bb', anteBbPercent: 40, payouts: [6550, 3450] });
  assert.deepEqual(['ante', 'anteBbPercent', 'payouts', 'payoutShares'].map((name) => custom.fields[name].value), ['bb', '40', 'custom', '65.5, 34.5']);
  const sent = plain(custom.submit());
  assert.deepEqual([sent.ante, sent.anteBbPercent, sent.payouts], ['bb', 40, [6550, 3450]]);
  const decimals = fill({ mode: 'tournament', payouts: [7110, 2890] });
  assert.equal(decimals.fields.payoutShares.value, '71.1, 28.9');
  assert.deepEqual(plain(decimals.submit()).payouts, [7110, 2890]);
  const preset = fill({ mode: 'tournament', payouts: 'sng-50-30-20' });
  assert.deepEqual([preset.fields.payouts.value, preset.fields.ante.value, preset.fields.payoutShares.value], ['sng-50-30-20', 'off', '50, 30, 20']);
});

// ---- the table, the final screens and the replays ----

const app = fs.readFileSync(new URL('../server/public/app.js', import.meta.url), 'utf8');
const join = fs.readFileSync(new URL('../server/public/join.js', import.meta.url), 'utf8');
const cut = (text, from, to) => {
  const start = text.indexOf(from);
  const end = text.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${from} … ${to}`);
  return text.slice(start, end);
};
const FULL_DECK = ['2', '3', '4', '5', '6', '7', '8', '9', 'T', 'J', 'Q', 'K', 'A'].flatMap((rank) => ['c', 'd', 'h', 's'].map((suit) => rank + suit));

// The host, p1 and p2 with 500, 300 and 200 chips at 25/50 with a 50-chip ante, paying
// 50/30/20: p2 is all in against the host and out, p1 folded.
function bustedGame({ payouts = 'sng-50-30-20' } = {}) {
  const state = createGame({ aiCount: 2, startStack: 1000, levelEvery: 50, payouts, ante: { format: 'bb', bbPercent: 100 } });
  const stacks = { user: 500, p1: 300, p2: 200 };
  for (const seat of state.seats) { seat.stack = stacks[seat.playerId]; seat.name = { user: '호스트', p1: '철수', p2: '영희' }[seat.playerId]; }
  const order = Object.keys(startHand(state).state.hand.startStacks);
  const pairs = { user: ['As', 'Ah'], p1: ['7h', '2c'], p2: ['Ks', 'Kd'] };
  const front = [...order.map((id) => pairs[id][0]), ...order.map((id) => pairs[id][1]), '3d', '8s', '9c', 'Jd', '4h'];
  let next = startHand(state, { deck: [...front, ...FULL_DECK.filter((card) => !front.includes(card))] }).state;
  const opening = next;
  while (!legalFor(next).handOver) {
    const legal = legalFor(next);
    const act = legal.toAct === 'p1' ? ['fold'] : legal.canRaise && legal.toAct === 'p2' ? ['raise', legal.maxRaiseTo] : [legal.canCheck ? 'check' : 'call'];
    next = applyAction(next, legal.toAct, ...act).state;
  }
  return { opening, state: next };
}
// The mini DOM with the table accessors the painters use.
function page() {
  const doc = createMiniDocument();
  const create = doc.createElement;
  doc.createElement = (tag) => {
    const node = create(tag);
    if (tag === 'table') {
      Object.defineProperty(node, 'tHead', { get: () => node.querySelector('thead') });
      Object.defineProperty(node, 'tBodies', { get: () => [node.querySelector('tbody')] });
    }
    if (tag === 'tr') Object.defineProperty(node, 'firstChild', { get: () => node.children[0] });
    return node;
  };
  return doc;
}
const cells = (table) => [...table.querySelectorAll('tr')].map((row) => row.children.filter((cell) => ['th', 'td'].includes(cell.localName)).map((cell) => cell.textContent));

function tableScreen({ hud = 'on', participantMode = false } = {}) {
  const doc = page();
  const nodes = new Map();
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, doc.createElement('div')); return nodes.get(id); };
  const context = { $, document: doc, AbortSignal, Date, JSON, ui: { view: null, log: [], handReplays: {} }, participantMode, appGameId: 'game', displayUnit: 'chips',
    setting: hud, currentDisplaySettings: () => ({ hud: context.setting }), requests: [], answers: {}, openReplayHandNo: null, painted: [],
    appFetch: async (endpoint) => { context.requests.push(endpoint); const body = context.answers[endpoint]; return { ok: body !== undefined, json: async () => body }; },
    paintReview() { context.painted.push('review'); }, paintReplay() { context.painted.push('replay'); }, paintSeatDetails() {},
    timers: [], setTimeout: (done, ms) => { context.timers.push([done, ms]); },
    hudLine: () => '통계 줄', formatAmount, formatSignedAmount, equityText, payoutText, rankLabel, shareText, participantSummary, seatPresentation, viewerId, isSpectating, anteOf,
    handsUntilLevel: () => 3, levelSecondsOf: () => null, shellConn: 'on', shellRetries: 0, playerName: (id) => id, ACTION: {}, formatReplay };
  vm.createContext(context);
  vm.runInContext(cut(app, 'function el(tag, className, text) {', 'function svgUse('), context);
  vm.runInContext(cut(app, 'function formatChip(n) {', 'function formatCard(code)'), context);
  vm.runInContext(cut(app, 'function shellContext(view) {', 'function showBootError('), context);
  vm.runInContext(cut(app, 'let hud=null,hudKey=null', 'let coachToastTimer=null;'), context);
  vm.runInContext(cut(app, 'const hudRow=', 'function paintSeatDetails() {'), context);
  vm.runInContext(cut(app, 'function logNode(item, verb, bb) {', '\nfunction '), context);
  const run = (code) => vm.runInContext(code, context);
  return { context, $, doc, run,
    async load(view) { context.ui.view = view; await run('loadInsights(ui.view)'); },
    paint(view) { context.ui.view = view; run('paintParticipants(ui.view)'); return $('participants-list').querySelector('table'); } };
}

test('D1: the host\'s participants table names each seat\'s chips and prize equity, and a busted seat\'s place and prize', async () => {
  const { opening, state } = bustedGame();
  const screen = tableScreen({ hud: 'off' });
  const view = viewFor(opening, 'user');
  // Nothing about prizes before the host's HUD answered.
  assert.deepEqual(cells(screen.paint(view))[0], ['이름', '상태', '스택']);
  screen.context.answers = { hud: JSON.parse(JSON.stringify(hudFromState(opening))), report: { checks: [], hands: 0 } };
  await screen.load(view);
  assert.deepEqual(screen.context.requests, ['hud', 'report'], 'hiding the statistics does not hide a tournament\'s prizes');
  const before = screen.$('participants-list').querySelector('table');
  assert.deepEqual(cells(before)[0], ['이름', '상태', '스택', '상금']);
  assert.equal(before.querySelectorAll('td.participant-prize.num').length, 3);
  assert.match(before.querySelector('caption').textContent, / · 상금 50% \/ 30% \/ 20% · 지분은 핸드 시작 스택 기준 ICM 추정$/);
  const row = (table, name) => cells(table).find((line) => line[0] === name).at(-1);
  // 500, 300 and 200 of 1,000 chips for 50/30/20 (Malmuth-Harville).
  assert.deepEqual(['나', '철수', '영희'].map((name) => row(before, name)), ['칩 50% · 지분 38.4%', '칩 30% · 지분 32.8%', '칩 20% · 지분 28.9%']);

  // The hand over: the busted seat has its place and prize, the two others play for 50 and 30.
  screen.context.answers.hud = JSON.parse(JSON.stringify(hudFromState(state)));
  const after = viewFor(state, 'user');
  await screen.load(after);
  const settled = screen.paint(after);
  assert.equal(row(settled, '영희'), '3위 · 20%');
  const left = Object.fromEntries(state.seats.filter((seat) => !seat.out).map((seat) => [seat.playerId, seat.stack]));
  for (const [name, id] of [['나', 'user'], ['철수', 'p1']]) {
    const share = left[id] / 1000;
    assert.equal(row(settled, name), `칩 ${shareText(share * 10000, 1)} · 지분 ${shareText(3000 + 2000 * share, 1)}`);
  }
  assert.match(settled.querySelector('caption').textContent, /지분은 현재 스택 기준 ICM 추정$/);

  // One decimal, whatever the fraction.
  screen.context.third = { ...hudFromState(state), tournament: { ...hudFromState(state).tournament, seats: [{ playerId: 'user', stack: 1, chipShare: 3333.333, equity: 2666.666 }] } };
  screen.run('hud=third');
  assert.equal(row(screen.paint(after), '나'), '칩 33.3% · 지분 26.7%');

  // Two out together share their places and what those pay.
  screen.context.third = { ...hudFromState(state), tournament: { ...hudFromState(state).tournament, placements: ['p1', 'p2'].map((playerId) => ({ playerId, place: 2, placeTo: 3, prize: 2500 })) } };
  screen.run('hud=third');
  assert.deepEqual(['철수', '영희'].map((name) => row(screen.paint(after), name)), ['2–3위 · 25%', '2–3위 · 25%']);

  // With the statistics on both columns are there.
  screen.context.setting = 'on';
  assert.deepEqual(cells(screen.paint(after))[0], ['이름', '상태', '스택', '상금', '통계']);
});

test('D8: the equities are those of the hand and the phase the table shows, or none', async () => {
  const { opening, state } = bustedGame();
  const hudOf = (game) => JSON.parse(JSON.stringify(hudFromState(game)));
  const stopped = { ...opening, gameOver: true, result: 'abort', hand: null, phase: 'idle' };
  const later = startHand(state).state;
  const ended = { ...later, gameOver: true, result: 'abort', hand: null, phase: 'idle' };
  const games = { opening, state, stopped, later, ended };
  const bases = { opening: 'hand-start', state: 'settled', stopped: null, later: 'hand-start', ended: 'last-hand' };
  // Every moment of a game against the HUD read at every other: only its own gives equities.
  for (const [shown, game] of Object.entries(games)) {
    for (const [read, other] of Object.entries(games)) {
      const screen = tableScreen({ hud: 'off' });
      const view = viewFor(game, 'user');
      screen.context.answers = { hud: hudOf(other), report: { checks: [] } };
      await screen.load(view);
      const table = screen.paint(view);
      const equities = cells(table).filter((line) => /지분/.test(line.at(-1))).length;
      // A HUD without equities has none to be out of date.
      const fits = shown === read || (bases[read] === null && game.handNo === other.handNo);
      assert.equal(equities, fits && bases[read] ? game.seats.filter((seat) => !seat.out).length : 0, `${shown} with the HUD of ${read}`);
      assert.equal(/ICM 추정/.test(table.querySelector('caption').textContent), equities > 0, `${shown} with the HUD of ${read}`);
      // The structure holds whatever the hand, a place once the table shows its seat out.
      assert.match(table.querySelector('caption').textContent, /상금 50% \/ 30% \/ 20%/);
      assert.equal(cells(table).find((line) => line[0] === '영희').at(-1), other.seats[2].out && game.seats[2].out ? '3위 · 20%' : equities ? '칩 20% · 지분 28.9%' : '—', `${shown} with the HUD of ${read}`);
      // A HUD of another moment is not the answer: it is asked for again, after a pause.
      screen.context.requests.length = 0;
      await screen.load(view);
      assert.deepEqual(screen.context.requests, []);
      screen.run('insightRetryAt=0');
      await screen.load(view);
      assert.deepEqual(screen.context.requests, fits ? [] : ['hud', 'report'], `${shown} with the HUD of ${read}`);
    }
  }
  // A HUD or a report that did not come is asked for again, and takes nothing off the screen.
  const missing = tableScreen({ hud: 'off' });
  const now = viewFor(state, 'user');
  missing.context.answers = { hud: hudOf(state), report: { checks: ['점검'], hands: 1 } };
  await missing.load(now);
  for (const [answers, label] of [[{ report: { checks: ['점검'], hands: 1 } }, 'hud'], [{ hud: hudOf(state) }, 'report']]) {
    missing.context.answers = answers;
    missing.run('insightLoaded=null;insightRetryAt=0');
    await missing.load(now);
    missing.context.requests.length = 0;
    missing.run('insightRetryAt=0');
    await missing.load(now);
    assert.deepEqual(missing.context.requests, ['hud', 'report'], label);
    assert.deepEqual([missing.run('report.hands'), missing.run('hud.handNo')], [1, state.handNo], label);
  }
  // The HUD is painted as soon as it answers, however long the report takes; an answer that a
  // later request overtook is not.
  const slow = tableScreen({ hud: 'off' });
  const view = viewFor(state, 'user');
  slow.context.answers = { hud: hudOf(state) };
  const answer = slow.context.appFetch;
  let finish;
  const report = new Promise((resolve) => { finish = resolve; });
  slow.context.appFetch = async (endpoint) => (endpoint === 'report' ? report : answer(endpoint));
  const loading = slow.load(view);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.deepEqual(slow.context.painted, ['review']);
  assert.match(cells(slow.paint(view)).find((line) => line[0] === '나').at(-1), /지분/);
  finish({ ok: true, json: async () => ({ checks: [] }) });
  await loading;
  assert.deepEqual(slow.context.painted, ['review', 'review']);
  const overtaken = tableScreen({ hud: 'off' });
  let late;
  overtaken.context.appFetch = (endpoint) => (endpoint === 'hud' ? new Promise((resolve) => { late = resolve; }) : Promise.resolve({ ok: true, json: async () => ({ checks: [] }) }));
  const first = overtaken.load(view);
  const answerFirst = late;
  const second = overtaken.load(viewFor(later, 'user'));
  answerFirst({ ok: true, json: async () => hudOf(state) });
  await first;
  assert.equal(overtaken.run('hud'), null);
  late({ ok: true, json: async () => hudOf(later) });
  await second;
  assert.equal(overtaken.run('hud.handNo'), later.handNo);
});

test('D2: prizes are asked for and shown only on the host\'s table of a tournament', async () => {
  const { state } = bustedGame();
  const view = viewFor(state, 'user');
  const hud = JSON.parse(JSON.stringify(hudFromState(state)));
  // A participant's table asks no host route, and shows nothing even if it somehow held one.
  const guest = tableScreen({ participantMode: true });
  guest.context.answers = { hud, report: { checks: [] } };
  await guest.load(view);
  assert.deepEqual(guest.context.requests, []);
  guest.context.forced = hud;
  guest.run('hud=forced');
  assert.deepEqual(cells(guest.paint(view))[0], ['이름', '상태', '스택']);
  // A cash game with the statistics off asks for the report alone, as before.
  const cash = tableScreen({ hud: 'off' });
  cash.context.answers = { report: { checks: [] } };
  await cash.load({ ...view, mode: 'cash-training' });
  assert.deepEqual(cash.context.requests, ['report']);
  cash.run('insightRetryAt=0');
  await cash.load({ ...view, mode: 'cash-training' });
  assert.deepEqual(cash.context.requests, ['report'], 'and once a hand');
  // A tournament from before placements: the HUD names no prizes, so the table is the old one.
  const old = tableScreen();
  const { tournament, ...plainHud } = hud;
  assert.ok(tournament);
  old.context.answers = { hud: plainHud, report: { checks: [] } };
  await old.load(view);
  assert.deepEqual(cells(old.paint(view))[0], ['이름', '상태', '스택', '통계']);
  assert.equal(old.$('participants-list').querySelector('caption').textContent, participantSummary(view));
  // Placements that do not add up: the structure, no place and no equity.
  const torn = tableScreen({ hud: 'off' });
  const broken = structuredClone(state);
  broken.placements = [];
  torn.context.answers = { hud: JSON.parse(JSON.stringify(hudFromState(broken))), report: { checks: [] } };
  await torn.load(view);
  const table = torn.paint(view);
  assert.match(table.querySelector('caption').textContent, / · 상금 50% \/ 30% \/ 20% · 탈락 순위 기록 없음( ·|$)/);
  assert.equal(cells(table).find((line) => line[0] === '영희').at(-1), '—');
  // Insights that arrive refresh the final screen and an open replay, but open none.
  assert.equal(torn.context.painted.includes('replay'), false);
  torn.context.openReplayHandNo = 1;
  torn.run('insightLoaded=null');
  await torn.load(view);
  assert.equal(torn.context.painted.at(-1), 'replay');
});

test('D3: the blinds line, the shell header and the log name the ante, and nothing in a game without one', () => {
  const { opening } = bustedGame();
  const screen = tableScreen();
  const view = viewFor(opening, 'user');
  assert.equal(view.ante, 50);
  screen.context.next = view;
  assert.equal(screen.run('shellContext(next)').ante, 50);
  // An ante follows its blind past the safe integers, and the shell reads it all the same.
  screen.context.next = { ...view, ante: 2 ** 53 };
  assert.equal(screen.run('shellContext(next)').ante, 2 ** 53);
  const { ante, ...without } = view;
  screen.context.next = without;
  assert.equal(screen.run('shellContext(next)').ante, null);
  const blinds = cut(app, "$('blinds').textContent", ';\n');
  const line = (value) => { screen.context.view = value; screen.run(blinds); return screen.$('blinds').textContent; };
  assert.equal(line(view), '25 / 50 칩 · 앤티 50 · 1 BB = 50 칩');
  assert.equal(line({ ...view, ante: 20 }), '25 / 50 칩 · 앤티 20 · 1 BB = 50 칩');
  assert.equal(line(without), '25 / 50 칩 · 1 BB = 50 칩');
  const posted = (item) => { screen.context.item = { type: 'blinds_posted', sb: 500, bb: 1000, ...item }; const row = screen.run('logNode(item)'); assert.equal(row.querySelectorAll('span.log-amount.num').length, 1); return row.textContent; };
  assert.equal(posted({ antes: [{ playerId: 'p2', amount: 1000 }] }), '블라인드 게시500/1,000 · 앤티 1,000');
  assert.equal(posted({}), '블라인드 게시500/1,000');
  // The chips posted, not the level's ante: a big blind with less left posts less.
  assert.equal(posted({ antes: [{ playerId: 'p2', amount: 400 }] }), '블라인드 게시500/1,000 · 앤티 400');
  for (const antes of [[null], [{}], [{ playerId: 'p2', amount: '400' }], []]) assert.equal(posted({ antes }), '블라인드 게시500/1,000', JSON.stringify(antes));
});

function finalPanel(options) {
  const doc = page();
  const container = doc.createElement('div');
  const saved = globalThis.document;
  globalThis.document = doc;
  try { paintFinalPanel(container, options); } finally { globalThis.document = saved; }
  return { table: container.querySelector('.final-ranking'), note: container.querySelector('p.final-payouts')?.textContent ?? null, container };
}

test('D4: the final ranking shows the places taken and what they pay, and the equity left only to the host', () => {
  const { state } = bustedGame();
  const players = state.seats.map((seat) => ({ playerId: seat.playerId, name: seat.name, finalStack: seat.stack, out: seat.out }));
  const summary = { schemaVersion: 1, handCount: 1, startStack: 1000, complete: true, players, hands: [], tournament: placementsOf(state) };
  const view = { seats: [] };
  // Stopped early, two still in play: no place yet. Their equity is the host's HUD's.
  const open = finalPanel({ summary, view });
  const lines = cells(open.table);
  assert.deepEqual(lines[0], ['순위', '이름', '최종 스택', '상금']);
  const column = (rows, name) => rows.find((line) => line[1] === name);
  assert.deepEqual(['호스트', '철수'].map((name) => [column(lines, name)[0], column(lines, name).at(-1)]), [['미확정', '—'], ['미확정', '—']]);
  assert.deepEqual(column(lines, '영희'), ['3', '영희', '0 칩', '20%']);
  assert.equal(open.note, '상금 구조 50% / 30% / 20%');
  const standings = JSON.parse(JSON.stringify(hudFromState(state).tournament));
  const host = finalPanel({ summary, view, standings });
  const left = Object.fromEntries(standings.seats.map((seat) => [seat.playerId, seat.stack]));
  assert.deepEqual(['호스트', '철수', '영희'].map((name) => column(cells(host.table), name).at(-1)), [`지분 ${30 + left.user / 50}%`, `지분 ${30 + left.p1 / 50}%`, '20%']);
  const thirds = { ...standings, seats: standings.seats.map((seat) => ({ ...seat, equity: 4333.333 })) };
  assert.equal(column(cells(finalPanel({ summary, view, standings: thirds }).table), '호스트').at(-1), '지분 43.3%');
  assert.equal(host.note, '상금 구조 50% / 30% / 20% · 지분은 현재 스택 기준 ICM 추정');

  // Aborted during a later hand, the equities are the last finished hand's; during the first
  // hand there are none, and the note claims none.
  const stopped = (current) => hudFromState({ ...current, gameOver: true, result: 'abort', hand: null, phase: 'idle' }).tournament;
  assert.match(finalPanel({ summary, view, standings: stopped(state) }).note, / · 지분은 마지막으로 끝난 핸드의 스택 기준 ICM 추정$/);
  const { opening } = bustedGame();
  const first = finalPanel({ summary: { ...summary, tournament: placementsOf(opening) }, view, standings: stopped(opening) });
  assert.equal(first.note, '상금 구조 50% / 30% / 20%');
  assert.deepEqual(cells(first.table).slice(1).map((row) => [row[0], row.at(-1)]), Array(3).fill(['미확정', '—']));

  // Two out in the same hand with the same chips share a place, and its prizes.
  const shared = { ...summary, tournament: { ...summary.tournament, placements: [
    { playerId: 'p1', place: 2, placeTo: 3, prize: 2500 }, { playerId: 'p2', place: 2, placeTo: 3, prize: 2500 }, { playerId: 'user', place: 1, placeTo: 1, prize: 5000 }] } };
  const done = finalPanel({ summary: shared, view, standings });
  assert.deepEqual(cells(done.table).slice(1).map((line) => [line[0], line[1], line.at(-1)]), [['1', '호스트', '50%'], ['2–3', '철수', '25%'], ['2–3', '영희', '25%']]);
  assert.doesNotMatch(done.note, /지분/);

  // Winner-take-all, over: second place is worth nothing, which is not the same as unknown.
  const all = { payouts: { presetId: 'winner-take-all', shares: [10000] }, ranking: 'recorded', placements: [['user', 1, 10000], ['p1', 2, 0], ['p2', 3, 0]].map(([playerId, place, prize]) => ({ playerId, place, placeTo: place, prize })) };
  assert.deepEqual(cells(finalPanel({ summary: { ...summary, tournament: all }, view, standings }).table).slice(1).map((line) => line.at(-1)), ['100%', '0%', '0%']);

  // While the summary is on its way a tournament names no place: two with no chips left are
  // not both second. A cash game's running totals are known already.
  const seats = [['user', '호스트', 1000, false], ['p1', '철수', 0, true], ['p2', '영희', 0, true]].map(([playerId, name, stack, out]) => ({ playerId, name, stack, out }));
  const places = (options) => cells(finalPanel(options).table).slice(1).map((line) => line[0]);
  assert.deepEqual(places({ summary: null, view: { seats }, pending: true }), ['—', '—', '—']);
  assert.deepEqual(places({ summary: null, view: { seats }, pending: false }), ['1', '2', '2']);
  assert.deepEqual(places({ summary: null, view: { seats } }), ['1', '2', '2'], 'a page with no summary to wait for');
  // One player left and the places incomplete: the prize column is that player's alone.
  const lone = finalPanel({ summary: null, view: { seats }, standings: { ...standings, ranking: 'incomplete', placements: [], seats: [{ playerId: 'user', stack: 1000, chipShare: 10000, equity: 5000 }] } });
  assert.deepEqual(cells(lone.table).map((line) => line.at(-1)), ['상금', '지분 50%', '—', '—']);
  assert.deepEqual(places({ summary: null, view: { seats: state.seats }, standings, pending: true }), ['미확정', '미확정', '3']);
  assert.deepEqual(places({ summary: null, pending: true, view: { mode: 'cash-training', blinds: [25, 50], seats, sessionNet: { user: 100, p1: -40, p2: -60 } } }), ['1', '2', '3']);

  // No rows, no columns that only a row's value calls for. A chip count that is not one is not
  // shown as one, and a host may have left the name empty.
  assert.deepEqual(cells(finalPanel({ summary: null, view: { seats: [] } }).table), [['순위', '이름', '최종 스택']]);
  const unnamed = { ...summary, players: players.map((row) => (row.playerId === 'user' ? { ...row, name: '' } : row.playerId === 'p1' ? { ...row, finalStack: null } : row)) };
  assert.deepEqual(cells(finalPanel({ summary: unnamed, view }).table).slice(1).map((line) => [line[1], line[2] === '—']).sort(), [['', false], ['영희', false], ['철수', true]]);

  // Running totals have their column, with the places or without.
  const netted = { ...summary, tournament: all, players: players.map((row, i) => ({ ...row, net: [150, -50, -100][i] })) };
  assert.deepEqual(cells(finalPanel({ summary: netted, view }).table).map((line) => [line.length, line[2]]), [[5, '증감'], [5, '+150 칩'], [5, '−50 칩'], [5, '−100 칩']]);

  // Before the summary arrives the host's HUD already gives the places and the equities.
  const pending = finalPanel({ summary: null, view: { seats: state.seats.map((seat) => ({ ...seat })) }, standings });
  assert.deepEqual(cells(pending.table), cells(host.table));
  assert.equal(pending.note, host.note);

  // Winner-take-all is named; incomplete places fall back to the chips and say so.
  const incomplete = finalPanel({ view, standings, summary: { ...summary, tournament: { payouts: { presetId: 'winner-take-all', shares: [10000] }, ranking: 'incomplete', placements: [] } } });
  assert.equal(incomplete.note, '상금 구조 승자 독식 · 탈락 순위 기록이 빠져 있어 칩 순서로 보입니다 · 지분은 현재 스택 기준 ICM 추정');
  assert.deepEqual(cells(incomplete.table).slice(1).map((line) => line.at(-1)), cells(host.table).slice(1).map((line) => (line.at(-1) === '20%' ? '—' : line.at(-1))));
  // A participant, who is sent no equity, has nothing to put in the column.
  const public_ = finalPanel({ view, summary: { ...summary, tournament: { payouts: { presetId: 'winner-take-all', shares: [10000] }, ranking: 'incomplete', placements: [] } } });
  assert.equal(public_.note, '상금 구조 승자 독식 · 탈락 순위 기록이 빠져 있어 칩 순서로 보입니다');
  assert.equal(cells(public_.table)[0].includes('상금'), false);
  // A game without placements has the old table and no note.
  const { tournament, ...before } = summary;
  assert.ok(tournament);
  const old = finalPanel({ summary: before, view });
  assert.equal(old.note, null);
  assert.equal(cells(old.table)[0].includes('상금'), false);
});

test('D5: the participant\'s final table keeps the server\'s order, places and prizes', () => {
  const doc = page();
  const nodes = new Map();
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, doc.createElement('div')); return nodes.get(id); };
  const panels = [];
  const context = { $, document: doc, finalSummary: null, finalPanelKey: null, formatAmount, formatSignedAmount, rankLabel, shareText, isSpectating: () => false, paintFinalPanel: (_node, options) => panels.push(options) };
  vm.createContext(context);
  vm.runInContext(cut(join, 'function paintFinal(final,state) {', 'let tableGame = null;'), context);
  const paint = (stacks) => {
    context.finalPanelKey = null;
    context.paintFinal({ result: 'abort', stacks }, { me: { playerId: 'h1', roomRole: 'seated' }, game: { gameId: 'g' } });
    return cells($('final-stacks'));
  };
  assert.deepEqual(paint([
    { playerId: 'h1', name: 'Guest', stack: 700, rank: null, rankTo: null, prize: null },
    { playerId: 'user', name: 'Host', stack: 300, rank: null, rankTo: null, prize: null },
    { playerId: 'p1', name: '철수', stack: 0, rank: 3, rankTo: 4, prize: 1000 },
  ]), [['순위', '이름', '최종 스택', '상금'], ['미확정', 'Guest', '700 칩', '—'], ['미확정', 'Host', '300 칩', '—'], ['3–4', '철수', '0 칩', '10%']]);
  assert.deepEqual(paint([{ playerId: 'p1', name: '철수', stack: 0, rank: 2, rankTo: 2, prize: 0 }, { playerId: 'h1', name: 'Guest', stack: 1000, rank: 1, rankTo: 1, prize: 10000 }]).slice(1),
    [['1', 'Guest', '1,000 칩', '100%'], ['2', '철수', '0 칩', '0%']]);
  // Games without placements, as before: no rank without a net, ranks in order with one.
  assert.deepEqual(paint([{ playerId: 'h1', name: 'Guest', stack: 700 }, { playerId: 'user', name: 'Host', stack: 300 }]),
    [['순위', '이름', '최종 스택'], ['—', 'Guest', '700 칩'], ['—', 'Host', '300 칩']]);
  assert.deepEqual(paint([{ playerId: 'h1', name: 'Guest', stack: 700, net: -300, rank: 2 }, { playerId: 'user', name: 'Host', stack: 1300, net: 300, rank: 1 }]).map((line) => line[0]), ['순위', '1', '2']);
  assert.deepEqual(paint([{ playerId: 'user', name: 'Host', stack: 1300, net: 300, rank: 1 }, { playerId: 'h1', name: 'Guest', stack: 700, net: -300, rank: 2 }]).map((line) => [line[0], line[2]]), [['순위', '증감'], ['1', '+300 칩'], ['2', '−300 칩']]);
  assert.deepEqual(paint([{ playerId: 'user', name: '', stack: 1000, rank: 1 }])[1], ['1', '', '1,000 칩']);
});

test('D9: a participant\'s page that meets the next game\'s end drops the last game\'s summary before it paints', async () => {
  const doc = page();
  const nodes = new Map();
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, doc.createElement('div')); return nodes.get(id); };
  const panels = [];
  const asked = [];
  const context = { $, document: doc, AbortSignal, Promise, JSON, setTimeout, formatAmount, formatSignedAmount, rankLabel, shareText, isSpectating: () => false, latest: null, token: 'member',
    fetch: (url, { headers }) => new Promise((resolve) => { asked.push({ url, epoch: headers['x-game-epoch'], answer: (summary) => resolve({ ok: true, json: async () => summary }) }); }),
    paintFinalPanel: (_node, options) => panels.push(options.summary) };
  vm.createContext(context);
  vm.runInContext(cut(join, 'let summaryIdentity=null', 'const JOIN_ERRORS'), context);
  vm.runInContext(cut(join, 'function paintFinal(final,state) {', 'let tableGame = null;'), context);
  vm.runInContext(`function finalShown(state) { const final = state.game.final; latest = state; ${cut(join, 'if (final) {', "$('final-reason')")} } }`, context);
  const ended = (gameId, gameEpoch) => ({ me: { playerId: 'h1', roomRole: 'seated' }, game: { gameId, gameEpoch, final: { result: 'win', stacks: [{ playerId: 'h1', name: 'Guest', stack: 700 }] } } });
  const settle = () => new Promise((resolve) => { setImmediate(resolve); });
  context.finalShown(ended('a', 'e1'));
  asked[0].answer({ game: 'a' });
  await settle();
  assert.deepEqual(panels, [null, { game: 'a' }]);
  // The same end again asks and paints nothing.
  context.finalShown(ended('a', 'e1'));
  assert.deepEqual([asked.length, panels.length], [1, 2]);
  // Straight to another game's end, and to the same game's later epoch: nothing of the old one.
  for (const [gameId, gameEpoch] of [['b', 'e1'], ['b', 'e2']]) {
    panels.length = 0;
    context.finalShown(ended(gameId, gameEpoch));
    assert.deepEqual(panels, [null], `${gameId} ${gameEpoch}`);
    assert.deepEqual([asked.at(-1).url, asked.at(-1).epoch], [`/api/p/game/${gameId}/summary`, gameEpoch]);
    asked.at(-1).answer({ game: gameEpoch });
    await settle();
    assert.deepEqual(panels, [null, { game: gameEpoch }]);
  }
});

test('D6: a replay names the ante that was posted, and the host\'s names the equity the hand cost or won', () => {
  const { state } = bustedGame();
  const replay = replayRecord(state.lastHand, { reveal: 'all' });
  assert.equal(anteOf(replay), 50);
  assert.equal(anteOf({ ...replay, antes: [] }), null);
  assert.equal(anteOf(null), null);
  assert.equal(anteOf({ antes: [{ playerId: 'p1', amount: 1 }] }), 1);
  for (const antes of [[null], ['50'], [{}], [{ amount: '50' }], [{ amount: 0 }], [{ amount: 12.5 }], { amount: 50 }]) assert.equal(anteOf({ antes }), null, JSON.stringify(antes));
  const model = buildReplaySteps(replay);
  const header = (value, perspective) => createProjector({ perspective, replay: value, model, view: formatReplay(value), viewer: 'user', name: (id) => id }).header;
  for (const perspective of ['own', 'full']) {
    assert.deepEqual([header(replay, perspective).kind, header(replay, perspective).ante], [perspective, 50]);
    if (perspective === 'own') assert.deepEqual(Object.keys(header(replay, 'own')).sort(), ['absent', 'ante', 'banner', 'blinds', 'handNo', 'kind']);
    const { antes, ...without } = replay;
    assert.equal(Object.hasOwn(header(without, perspective), 'ante'), false, perspective);
  }
  // The shared player (the study room and the live replay library).
  const doc = page();
  const container = doc.createElement('div');
  doc.body.append(container);
  mountReplayPlayer(container, { replay, names: {} });
  assert.equal(container.querySelector('span.replay-ante').textContent, '앤티 50');
  const short = doc.createElement('div');
  doc.body.append(short);
  mountReplayPlayer(short, { replay: { ...replay, antes: [{ ...replay.antes[0], amount: 20 }] }, names: {} });
  assert.equal(short.querySelector('span.replay-ante').textContent, '앤티 20');
  const bare = doc.createElement('div');
  doc.body.append(bare);
  const { antes: _antes, ...anteless } = replay;
  mountReplayPlayer(bare, { replay: anteless, names: {} });
  assert.equal(bare.querySelector('span.replay-ante'), null);

  // The table's own replay: the host's report adds the equity before and after the hand.
  const nodes = new Map();
  const $ = (id) => { if (!nodes.has(id)) nodes.set(id, doc.createElement('div')); return nodes.get(id); };
  const row = (handNo, start, end, stacks = replay) => ({ handNo, start, end, startStacks: stacks.startStacks, endStacks: stacks.endStacks });
  const context = { $, document: doc, JSON, Object, openReplayHandNo: 1, participantMode: false, displayUnit: 'chips', replayMount: null, replayController: null,
    replayUi: { speed: 1, listOpen: false }, ui: { view: { seats: [] }, handReplays: { 1: replay } }, report: { equity: [row(2, 1, 2), row(1, 3839.2857, 4412.34)] },
    replayViewFor: () => formatReplay(replay), seatNames: () => ({}), disposeReplayController() {}, buildReplaySteps: () => ({ ok: false }), replaySeatOrder: () => [], replayList: () => doc.createElement('div'),
    anteOf, shareText };
  vm.createContext(context);
  vm.runInContext(cut(app, 'function el(tag, className, text) {', 'function svgUse('), context);
  vm.runInContext(cut(app, 'function formatChip(n) {', 'function amountText('), context);
  vm.runInContext(cut(app, 'function paintReplay() {', 'function openReplay(handNo) {'), context);
  const meta = (selector) => { context.paintReplay(); return $('replay-body').querySelector(selector)?.textContent ?? null; };
  assert.equal(meta('span.replay-ante'), '앤티 50');
  assert.equal(meta('span.replay-equity'), '내 상금 지분 38.4% → 44.1%');
  // A replay sent again with another ante (a restored record) is painted again.
  context.ui.handReplays = { 1: { ...replay, antes: [{ ...replay.antes[0], amount: 40 }] } };
  assert.equal(meta('span.replay-ante'), '앤티 40');
  context.ui.handReplays = { 1: anteless };
  assert.equal(meta('span.replay-ante'), null);
  // Equity that arrives after the replay opened is painted; a participant's replay has none.
  context.report = null;
  assert.equal(meta('span.replay-equity'), null);
  context.report = { equity: [row(1, 5000, 0)] };
  assert.equal(meta('span.replay-equity'), '내 상금 지분 50% → 0%');
  // The same stacks in another order are the same stacks.
  const turned = (stacks) => Object.fromEntries(Object.entries(stacks).reverse());
  assert.notEqual(JSON.stringify(turned(replay.startStacks)), JSON.stringify(replay.startStacks));
  context.report = { equity: [row(1, 4000, 0, { startStacks: turned(replay.startStacks), endStacks: turned(replay.endStacks) })] };
  assert.equal(meta('span.replay-equity'), '내 상금 지분 40% → 0%');
  // One read from another record of the hand (a file put back) is not this replay's.
  for (const key of ['startStacks', 'endStacks']) {
    context.report = { equity: [row(1, 5000, 0, { ...replay, [key]: { ...replay[key], user: 1 } })] };
    assert.equal(meta('span.replay-equity'), null, key);
  }
  context.report = { equity: [row(1, 5000, 0)] };
  assert.equal(meta('span.replay-equity'), '내 상금 지분 50% → 0%');
  context.participantMode = true;
  assert.equal(meta('span.replay-equity'), null);
});

test('D7: shares keep two decimals at most, and the final screen is painted again when the host\'s equities arrive', () => {
  assert.deepEqual([shareText(10000), shareText(0), shareText(1450), shareText(3333.3333), shareText(6666.6667, 1)], ['100%', '0%', '14.5%', '33.33%', '66.7%']);
  // Half up, and only from the half: 100,101 of 200,002 chips are a little under 50.05%.
  assert.deepEqual([shareText(5005, 1), shareText(100101 / 200002 * 10000, 1), shareText(4632.5), shareText(4632.4999)], ['50.1%', '50%', '46.33%', '46.32%']);
  assert.deepEqual([equityText(null), equityText({ basis: null })], [null, null]);
  const painted = [];
  const context = { JSON, Object, $: (id) => id, summaryVersion: 1, view: { handNo: 3 }, viewer: 'user', ui: { log: [], handReplays: {}, lastHandResult: null }, displayUnit: 'bb', hud: null, participantMode: false,
    finalPanelKey: null, finalSummary: { handCount: 2 }, summaryLoading: true, spectator: false, paintFinalPanel: (...args) => painted.push(args) };
  vm.createContext(context);
  vm.runInContext(`${cut(app, 'const basisOf=', '// HUD and the process report')}\nfunction paint() {${cut(app, '// The final ranking takes the HUD', "const last=$('final-last-hand')")}}}`, context);
  context.paint();
  context.paint();
  assert.equal(painted.length, 1, 'nothing new, nothing painted');
  // One read before the last hand ended is not this ranking's: its places may be short of one.
  context.hud = { handNo: 3, tournament: { basis: 'hand-start', seats: [], placements: [] } };
  context.paint();
  context.hud = { handNo: 2, tournament: { basis: 'settled', seats: [], placements: [] } };
  context.paint();
  assert.equal(painted.length, 1);
  context.hud = { handNo: 3, tournament: { basis: 'settled', seats: [], placements: [] } };
  context.paint();
  assert.equal(painted.length, 2);
  assert.equal(painted[1][0], 'final-summary');
  assert.deepEqual([painted[0][1].standings, painted[1][1].standings], [null, context.hud.tournament]);
  assert.equal(painted[1][1].summary, context.finalSummary);
  context.participantMode = true;
  context.paint();
  assert.equal(painted[2][1].standings, null);
  // Waiting for the summary is part of what is painted: it ends with the summary, or without.
  assert.deepEqual(painted.map(([, options]) => options.pending), [false, false, false]);
  context.finalSummary = null;
  context.paint();
  context.summaryLoading = false;
  context.paint();
  assert.deepEqual(painted.slice(3).map(([, options]) => options.pending), [true, false]);
  // A host's HUD tells a game that records no places (one from before them): it is not waited
  // for. One that has them is, even when its HUD is another moment's.
  Object.assign(context, { participantMode: false, summaryLoading: true, hud: { handNo: 3 } });
  painted.length = 0;
  context.finalPanelKey = null;
  context.paint();
  context.hud = { handNo: 2, tournament: { basis: 'settled', seats: [], placements: [] } };
  context.paint();
  context.hud = null;
  context.finalPanelKey = null;
  context.paint();
  assert.deepEqual(painted.map(([, options]) => [options.pending, options.standings]), [[false, null], [true, null], [true, null]]);
});

test('D10: the final screen waits for the summary only while one can still come', async () => {
  const start = (answer) => {
    const context = { AbortSignal, Promise, appGameId: 'game', terminalRecord: false, ui: { view: { handNo: 3 }, sessionEnded: true }, waits: 0, seen: [], asked: 0,
      setTimeout: (done) => { context.waits += 1; setImmediate(done); }, appFetch: async () => { context.asked += 1; return answer(context); } };
    vm.createContext(context);
    vm.runInContext(`${cut(app, 'let finalSummary=null,summaryPhase', '// Each review heading becomes')}
      function paintReview(view) { seen.push([view.handNo, summaryLoading && !finalSummary, finalSummary]); void loadFinalSummary(); }`, context);
    return context;
  };
  const settle = async (context) => { for (let i = 0; i < 40; i += 1) await new Promise((resolve) => { setImmediate(resolve); }); return context; };
  const answered = start(() => ({ ok: true, json: async () => 'summary' }));
  vm.runInContext('void loadFinalSummary()', answered);
  await settle(answered);
  assert.deepEqual([plain(answered.seen), answered.asked], [[[3, false, 'summary']], 1]);
  // Four refusals: painted once more without waiting, and not asked again.
  const refused = start(() => ({ ok: false }));
  vm.runInContext('void loadFinalSummary()', refused);
  await settle(refused);
  assert.deepEqual([plain(refused.seen), refused.asked, refused.waits], [[[3, false, null]], 4, 3]);
  // The game ended while the first series ran: the second series is still waited for.
  const ending = start((context) => { if (context.asked === 4) context.ui.sessionEnded = true; return { ok: false }; });
  ending.ui.sessionEnded = false;
  vm.runInContext('void loadFinalSummary()', ending);
  await settle(ending);
  assert.deepEqual([plain(ending.seen), ending.asked], [[[3, true, null], [3, false, null]], 8]);
});

test('D11: a finished game\'s page, which nothing else paints, asks again by a timer, three times at most', async () => {
  const { state } = bustedGame();
  const now = viewFor(state, 'user');
  const hud = JSON.parse(JSON.stringify(hudFromState(state)));
  const unanswered = tableScreen({ hud: 'off' });
  unanswered.context.answers = { report: { checks: [], hands: 1 } };
  await unanswered.load(now);
  for (let round = 1; round <= 5; round += 1) {
    const waiting = unanswered.context.timers.splice(0);
    assert.deepEqual(waiting.map(([, ms]) => ms), round <= 3 ? [5000] : [], `round ${round}`);
    unanswered.context.requests.length = 0;
    for (const [done] of waiting) done();
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.deepEqual(unanswered.context.requests, round <= 3 ? ['hud', 'report'] : [], `round ${round}`);
  }
  // After the last of them only a paint asks, five seconds after the last answer and no sooner.
  let clock = 1_000_000;
  const spent = tableScreen({ hud: 'off' });
  spent.context.Date = { now: () => clock };
  spent.context.answers = { report: { checks: [], hands: 1 } };
  await spent.load(now);
  while (spent.context.timers.length) { spent.context.timers.shift()[0](); await new Promise((resolve) => { setImmediate(resolve); }); }
  for (const [wait, asked] of [[4999, []], [5000, ['hud', 'report']]]) {
    spent.context.requests.length = 0;
    clock = 1_000_000 + wait;
    await spent.load(now);
    assert.deepEqual(spent.context.requests, asked, `${wait} ms`);
  }
  // Another moment of the game has three of its own.
  await unanswered.load({ ...now, handNo: now.handNo + 1 });
  assert.equal(unanswered.context.timers.length, 1);
  // The answer that comes to a timer is painted, and ends it. One overtaken by the next hand's
  // answers asks nothing.
  const back = tableScreen({ hud: 'off' });
  await back.load(now);
  back.context.answers = { hud: hud, report: { checks: [], hands: 1 } };
  back.context.painted.length = 0;
  back.context.timers.shift()[0]();
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.ok(back.context.painted.includes('review'));
  assert.deepEqual([back.run('hud.handNo'), back.context.timers.length], [state.handNo, 0]);
  back.context.answers = {};
  const second = { ...now, handNo: now.handNo + 1 };
  await back.load(second);
  const [overtaken] = back.context.timers.shift();
  const third = { ...now, handNo: now.handNo + 2 };
  await back.load(third);
  back.context.requests.length = 0;
  overtaken();
  assert.deepEqual([back.context.requests, back.context.timers.length], [[], 1]);
});

test('D12: the statistics turned off in the lobby leave a finished game\'s table at once, and the prizes stay', async () => {
  const { state } = bustedGame();
  const now = viewFor(state, 'user');
  // The lobby and the table it embeds are two documents on one storage: saving in the first
  // sends its own page an event, and the table a storage event.
  const data = new Map();
  const listeners = {};
  const screen = tableScreen();
  const { context } = screen;
  const send = (event) => { for (const listener of listeners[event.type] ?? []) listener(event); };
  const tell = (key, newValue) => send({ type: 'storage', key, newValue });
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => { data.set(key, value); tell(key, value); }, removeItem: (key) => { data.delete(key); tell(key, null); } };
  const lobbyPage = createMiniDocument();
  lobbyPage.documentElement = lobbyPage.createElement('html');
  lobbyPage.defaultView = { dispatchEvent() {} };
  let paints = 0;
  Object.assign(context, { DISPLAY_KEYS, CustomEvent, window: context, addEventListener: (type, listener) => { (listeners[type] ??= []).push(listener); }, dispatchEvent: send,
    currentDisplaySettings: () => currentDisplaySettings({ doc: context.document, storage }), onboarding: { reset() {} }, followUnit() {}, readPreference() {},
    paint: () => { paints += 1; void screen.run('loadInsights(ui.view)'); screen.paint(context.ui.view); } });
  for (const [from, to] of [["globalThis.addEventListener?.('holdem:display-learning'", "$('btn-fold')"], ["window.addEventListener('storage'", "$('replay-close')"]]) screen.run(cut(app, from, to));
  context.answers = { hud: JSON.parse(JSON.stringify(hudFromState(state))), report: { checks: [], hands: 1 } };
  await screen.load(now);
  const head = () => cells(screen.$('participants-list').querySelector('table'))[0];
  const prizes = () => [...screen.$('participants-list').querySelectorAll('td.participant-prize')].map((cell) => cell.textContent);
  assert.deepEqual(head(), ['이름', '상태', '스택', '상금', '통계']);
  const shown = prizes();
  assert.equal(shown.filter((text) => /지분/.test(text)).length, 2);
  for (const [choice, columns] of [['off', ['이름', '상태', '스택', '상금']], ['on', ['이름', '상태', '스택', '상금', '통계']]]) {
    saveDisplaySetting('hud', choice, { doc: lobbyPage, storage });
    assert.deepEqual([head(), prizes()], [columns, shown], choice);
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.deepEqual([head(), prizes()], [columns, shown], `${choice}, answered again`);
  }
  // The decision aid is the other choice the table paints; a key of neither paints nothing.
  paints = 0;
  saveDisplaySetting('aid', 'off', { doc: lobbyPage, storage });
  assert.equal(paints, 1);
  saveDisplaySetting('deck', '2', { doc: lobbyPage, storage });
  assert.equal(paints, 1);
});
