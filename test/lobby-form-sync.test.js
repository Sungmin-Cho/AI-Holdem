// Issue 427: four places where the lobby's setup form disagreed with the open room or the server.
//   1. the server names the setup item it refused (INVALID_SETUP carries `field`) and the form marks it;
//   2. a room with guests checks "my tendency" opponents against the AI seats that are left (aiPreview);
//   3. an open room's total seats are shown and fixed, and closing the room gives the old choice back;
//   4. a prefill that names guests opens with totalSeats - 1 AIs.
// The lobby tests run the lobby's own functions in a VM with a small form; the server tests use the app server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { normalizeSetup, setupError, SETUP_KEYS } from '../shared/game-setup.js';
import { formatAmount } from '../server/public/chip-format.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const source = fs.readFileSync(new URL('../server/public/lobby.js', import.meta.url), 'utf8');
const between = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `lobby.js has ${from} … ${to}`);
  return source.slice(start, end);
};

// ---- the server: what an INVALID_SETUP answer carries ----

async function appWith(t, command) {
  const { startAppServer } = await import('../tools/app-server.js');
  const root = createOwnedTempDir('holdem-427-server');
  const token = 'host-427';
  const manager = { current: null, snapshot: () => ({ state: 'lobby' }), command };
  const app = await startAppServer({ manager, token, storeDir: root, publicPort: 0 });
  t.after(() => app.close());
  const post = async () => {
    const response = await fetch(`${app.origin}/api/commands`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, origin: app.origin, 'content-type': 'application/json' }, body: '{}',
    });
    return { status: response.status, text: await response.text() };
  };
  return { post };
}

test('427-1: an INVALID_SETUP answer names the setup item only by a name the setup defines', async (t) => {
  let thrown;
  const { post } = await appWith(t, () => { throw thrown; });
  // Every name the setup check can report, and the two names the code itself uses.
  for (const field of [...SETUP_KEYS, 'playerSoftMs/playerHardMs', 'setup']) {
    thrown = setupError(field);
    const answer = await post();
    assert.equal(answer.status, 400, field);
    assert.equal(answer.text, JSON.stringify({ code: 'INVALID_SETUP', field }), field);
  }
  // A key the caller invented comes back as the bare code: nothing the caller sent is echoed.
  for (const field of ['evil-key', '<script>', '__proto__', 'constructor', 'playerSoftMs/other', '', 'Setup']) {
    thrown = setupError(field);
    assert.equal((await post()).text, '{"code":"INVALID_SETUP"}', JSON.stringify(field));
  }
  for (const field of [undefined, null, 7, ['hands'], { toString: () => 'hands' }]) {
    thrown = Object.assign(new Error('x'), { code: 'INVALID_SETUP', field });
    assert.equal((await post()).text, '{"code":"INVALID_SETUP"}', String(field));
  }
  // Refusals from the room carry no item at all.
  thrown = Object.assign(new Error('x'), { code: 'INVALID_SETUP' });
  assert.equal((await post()).text, '{"code":"INVALID_SETUP"}');
});

test('427-1: every other code is answered byte for byte as before, whatever field it carries', async (t) => {
  let thrown;
  const { post } = await appWith(t, () => { throw thrown; });
  const answers = [['BAD_JSON', 400], ['BAD_COMMAND', 400], ['BAD_QUERY', 400], ['PAYLOAD_TOO_LARGE', 413], ['ENOENT', 404],
    ['STALE_APP', 409], ['ROOM_FULL', 409], ['USAGE', 409], ['SOMETHING_ELSE', 409]];
  for (const [code, status] of answers) {
    thrown = Object.assign(new Error('x'), { code, field: 'hands' });
    const answer = await post();
    assert.deepEqual([answer.status, answer.text], [status, JSON.stringify({ code })], code);
  }
  thrown = new Error('no code');
  assert.deepEqual(await post(), { status: 409, text: '{"code":"APP_UNAVAILABLE"}' });
});

test('427-1: the participant listener never names a setup item', async (t) => {
  const { startAppServer } = await import('../tools/app-server.js');
  const root = createOwnedTempDir('holdem-427-public');
  const manager = { current: null, snapshot: () => ({ state: 'lobby' }), command() { throw setupError('hands'); } };
  const app = await startAppServer({ manager, token: 'host-427', storeDir: root, publicPort: 0 });
  t.after(() => app.close());
  for (const route of ['/api/commands', '/api/app']) {
    const response = await fetch(`http://127.0.0.1:${app.publicPort}${route}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.equal((await response.text()).includes('field'), false, route);
  }
});

// ---- the lobby ----

function lobbyForm(over = {}) {
  const fields = {};
  const add = (name, value, extra = {}) => { fields[name] = { name, value: String(value), type: 'text', checked: false, disabled: false, ...extra }; };
  add('blinds', '25/50');
  add('aiCount', '5', { type: 'select-one' });
  add('totalSeats', '6', { type: 'select-one' });
  add('opponentRuntime', 'policy', { type: 'select-one' });
  add('cashStackUnit', 'bb', { type: 'select-one' });
  add('cashStack', '5000', { type: 'number' });
  add('stackBb', '100', { type: 'number' });
  add('hands', '20', { type: 'number' });
  add('stack', '5000', { type: 'number' });
  add('levelMode', 'time', { type: 'select-one' });
  add('levelMinutes', '2', { type: 'number' });
  add('levelEvery', '8', { type: 'number' });
  add('hints', 'off', { type: 'select-one' });
  add('dealBias', 'off', { type: 'select-one' });
  add('mirrorSelf', 'on', { type: 'checkbox' });
  add('exploitSelf', 'on', { type: 'checkbox' });
  add('showdownPolicy', 'open', { type: 'select-one' });
  add('replayReveal', 'all', { type: 'select-one' });
  add('pace', 'normal', { type: 'select-one' });
  add('resultHoldSec', '4', { type: 'select-one' });
  add('playerSoftMs', '25000', { type: 'number' });
  add('playerHardMs', '300000', { type: 'number' });
  add('ante', 'off', { type: 'select-one' });
  add('anteBbPercent', '100', { type: 'number' });
  const mode = ['cash-training', 'tournament'].map((value) => ({ name: 'mode', type: 'radio', value, checked: value === 'cash-training', disabled: false }));
  for (const [name, value] of Object.entries(over)) {
    if (name === 'mode') for (const radio of mode) radio.checked = radio.value === value;
    else if (typeof value === 'boolean') fields[name].checked = value;
    else fields[name].value = String(value);
  }
  const changes = [];
  const elements = { ...fields, mode, namedItem: (name) => (name === 'mode' ? mode : fields[name] ?? null) };
  const form = { elements, changes, onchange() { changes.push('change'); }, querySelector: () => ({ open: false }) };
  class FormData {
    #entry(name) {
      if (name === 'mode') return mode.find((radio) => radio.checked && !radio.disabled)?.value ?? null;
      const field = fields[name];
      if (!field || field.disabled) return null;
      if (field.type === 'checkbox') return field.checked ? field.value : null;
      return field.value;
    }
    get(name) { return this.#entry(name); }
    has(name) { return this.#entry(name) !== null; }
  }
  return { form, fields, FormData };
}

function lobby({ room = null, over = {}, defaults = { hands: 20 } } = {}) {
  const form = lobbyForm(over);
  const nodes = new Map();
  const $ = (id) => {
    if (id === 'ai-count') return form.fields.aiCount;
    if (id === 'total-seats') return form.fields.totalSeats;
    if (!nodes.has(id)) {
      nodes.set(id, { id, hidden: false, disabled: false, textContent: '', value: '', attrs: {}, dataset: {}, children: [],
        classList: { toggle() {}, remove() {}, contains: () => false },
        setAttribute(key, value) { this.attrs[key] = String(value); }, getAttribute(key) { return this.attrs[key] ?? null; }, focus() {} });
    }
    return nodes.get(id);
  };
  const marked = [];
  const context = { $, form: form.form, FormData: form.FormData, snapshot: { state: 'lobby', room, defaultSetup: defaults },
    remoteHost: false, setTimeout, clearTimeout, commands: [], normalizeSetup, formatAmount, validationShown: false, marked,
    OPPONENT_HELP: {}, PACE_LABELS: {}, FIELD_ERRORS: {}, paintSeatDots() {}, showError(error) { context.shown = error; },
    markFieldError(error) { marked.push(error?.field ?? null); return form.fields[error?.field] ? { focus() {}, closest: () => ({ setAttribute: (key, value) => { context.opened = [key, value]; } }) } : null; },
    confirm(fn) { fn(); }, command(kind, setup) { context.commands.push({ kind, setup }); },
    preparing: null, bootShown: false, startingSeen: null, document: { body: { classList: { contains: () => false, remove() {} } } },
    paintBoot() {}, paintNotices() {}, paintResultCard() {}, paintInvite() {}, paintContext() {}, watchTrainingProgress() {}, shellBridge: {},
    spectatorCardsChoice: (value) => value };
  vm.createContext(context);
  vm.runInContext(source.match(/^const roomIsLive = .*$/m)[0].replace('const roomIsLive', 'var roomIsLive'), context);
  vm.runInContext('var roomShown; var aiShown; var seatsHeld = null;', context);
  vm.runInContext(between('function setupFromForm()', 'const FIELD_ERRORS = {').replace('const TRAINING_PRESET', 'var TRAINING_PRESET'), context);
  vm.runInContext(between('form.onsubmit = (e) => {', '$("review").onclick'), context);
  vm.runInContext(between('function paintShell() {', 'function paintBoot() {'), context);
  return { context, $, form, setSummaryCount() {
    const counter = { n: 0 };
    context.paintPreset = () => { counter.n += 1; };
    return counter;
  } };
}
const room = (extra = {}) => ({ status: 'open', totalSeats: 3, aiPreview: 1, ...extra });

test('427-2: a room with a guest checks both "my tendency" opponents against the AI seats left', () => {
  // A three-seat room with one guest has one AI seat: both kinds need two.
  const page = lobby({ room: room(), over: { mirrorSelf: true, exploitSelf: true } });
  const sent = page.context.setupFromForm();
  assert.deepEqual([sent.totalSeats, sent.aiCount], [3, undefined], 'the request carries the room\'s seats and the server seats the guests');
  assert.throws(() => page.context.checkSetup(sent), { code: 'INVALID_SETUP', field: 'mirrorSelf' });
  // The same form with no guest (two AI seats) passes, and so does one kind with one guest.
  const two = lobby({ room: room({ aiPreview: 2 }), over: { mirrorSelf: true, exploitSelf: true } });
  assert.doesNotThrow(() => two.context.checkSetup(two.context.setupFromForm()));
  const one = lobby({ room: room(), over: { mirrorSelf: true, exploitSelf: false } });
  assert.doesNotThrow(() => one.context.checkSetup(one.context.setupFromForm()));
  // A guest-full room has no AI seat left.
  const full = lobby({ room: room({ aiPreview: 0 }), over: { mirrorSelf: true } });
  assert.throws(() => full.context.checkSetup(full.context.setupFromForm()), { field: 'mirrorSelf' });
  // The kind that is asked for is the one named.
  const exploitOnly = lobby({ room: room({ aiPreview: 0 }), over: { exploitSelf: true } });
  assert.throws(() => exploitOnly.context.checkSetup(exploitOnly.context.setupFromForm()), { field: 'exploitSelf' });
  // Submitting shows the refusal at the field and sends nothing.
  page.form.form.onsubmit({ preventDefault() {} });
  assert.equal(page.context.commands.length, 0);
  assert.deepEqual([...page.context.marked], ['mirrorSelf']);
  // Without a live room, or without a count in the room, nothing changes.
  for (const live of [null, { status: 'closed', totalSeats: 3, aiPreview: 0 }, { status: 'open', totalSeats: 3 }]) {
    const other = lobby({ room: live, over: { mirrorSelf: true, exploitSelf: true } });
    assert.doesNotThrow(() => other.context.checkSetup(other.context.setupFromForm()), JSON.stringify(live));
  }
});

test('427-2: guests sitting down or leaving check the form again and redraw its summary', () => {
  const page = lobby({ room: room({ aiPreview: 2 }), over: { mirrorSelf: true, exploitSelf: true } });
  const summary = () => page.$('setup-summary').textContent;
  page.context.paintShell();
  assert.match(summary(), /^캐시 트레이닝 · 로컬 정책 · 총 3명 /);
  // A guest sits down: the seat count is the same, the AI seats are one fewer.
  page.context.snapshot.room = room({ aiPreview: 1 });
  page.context.paintShell();
  assert.equal(summary(), '설정 확인 필요 · 입력값을 확인하세요.', 'no FIELD_ERRORS in the fixture: the general words');
  assert.equal(page.$('details-value').textContent, '설정 확인 필요');
  // The guest leaves: valid again.
  page.context.snapshot.room = room({ aiPreview: 2 });
  page.context.paintShell();
  assert.match(summary(), /^캐시 트레이닝 · 로컬 정책 · 총 3명 /);
  // What the user typed and where focus is are not touched by a repaint.
  const before = JSON.stringify(Object.values(page.form.fields));
  page.context.snapshot.room = room({ aiPreview: 1 });
  page.context.paintShell();
  assert.equal(JSON.stringify(Object.values(page.form.fields)).replace(/"disabled":(true|false)/g, ''), before.replace(/"disabled":(true|false)/g, ''));
  // A repaint with the same room does not redraw the summary again.
  const redraws = page.setSummaryCount();
  page.context.paintShell();
  page.context.paintShell();
  assert.equal(redraws.n, 0);
  page.context.snapshot.room = room({ aiPreview: 0 });
  page.context.paintShell();
  assert.equal(redraws.n, 1);
});

test('427-3: an open room shows its seat count and fixes it; closing it gives the earlier choice back', () => {
  const page = lobby({ over: { totalSeats: 4 } });
  const select = page.form.fields.totalSeats;
  page.context.paintShell();
  assert.deepEqual([select.value, select.disabled], ['4', false], 'no room: the choice stands');
  const before = page.context.setupFromForm();
  page.context.snapshot.room = room({ totalSeats: 9, aiPreview: 8 });
  page.context.paintShell();
  assert.deepEqual([select.value, select.disabled], ['9', true]);
  // The request is the one the enabled selector gave: the room's seats, from the room.
  const live = page.context.setupFromForm();
  assert.equal(live.totalSeats, 9);
  select.disabled = false;
  assert.deepEqual(page.context.setupFromForm(), live, 'a disabled selector leaves FormData and the request does not change');
  select.disabled = true;
  // The room is resized: the selector follows, the held choice stays the one before the room.
  page.context.snapshot.room = room({ totalSeats: 7, aiPreview: 6 });
  page.context.paintShell();
  assert.equal(select.value, '7');
  // The room closes: the earlier choice, enabled, and the request is what it was.
  page.context.snapshot.room = { status: 'closed', totalSeats: 7 };
  page.context.paintShell();
  assert.deepEqual([select.value, select.disabled], ['4', false]);
  assert.deepEqual(page.context.setupFromForm(), before);
  // A second room does the same again.
  page.context.snapshot.room = room({ totalSeats: 2, aiPreview: 1 });
  page.context.paintShell();
  assert.deepEqual([select.value, select.disabled], ['2', true]);
  page.context.snapshot.room = null;
  page.context.paintShell();
  assert.deepEqual([select.value, select.disabled], ['4', false]);
  // A new tab on an open room has no choice of its own: the default comes back.
  const fresh = lobby({ room: room({ totalSeats: 9, aiPreview: 8 }) });
  fresh.context.paintShell();
  assert.deepEqual([fresh.form.fields.totalSeats.value, fresh.form.fields.totalSeats.disabled], ['9', true]);
  fresh.context.snapshot.room = { status: 'closed' };
  fresh.context.paintShell();
  assert.deepEqual([fresh.form.fields.totalSeats.value, fresh.form.fields.totalSeats.disabled], ['6', false]);
});

test('427-4: a prefill that names guests fills the AI count with totalSeats - 1', () => {
  const guest = { playerId: 'h1', name: 'Guest', participantId: 'guest' };
  const fill = (defaults) => {
    const page = lobby({ defaults });
    Object.assign(page.context, { snapshot: { ...page.context.snapshot, defaultSetup: defaults }, appliedDefaults: false });
    page.form.form.elements.levelMode = { value: '' };
    // (the whole block that puts the server's default setup on the form, the mode radios included)
    vm.runInContext(between('if (!appliedDefaults && snapshot.defaultSetup) {', '\n  render();\n}\nconst BOOT_ORDER'), page.context);
    assert.equal(page.context.appliedDefaults, true);
    return page;
  };
  const prefill = normalizeSetup({ aiCount: 1, totalSeats: 3, participants: [guest], actionTimeoutSec: 60 });
  assert.equal(prefill.aiCount, 1, 'fixture: the stored count is the AI seats beside one guest');
  const page = fill(prefill);
  assert.equal(page.form.fields.aiCount.value, '2');
  assert.equal(page.form.fields.totalSeats.value, '3');
  const sent = page.context.setupFromForm();
  assert.equal(sent.aiCount, 2);
  for (const key of ['participants', 'totalSeats', 'hostName', 'actionTimeoutSec']) assert.equal(Object.hasOwn(sent, key), false, key);
  page.context.updateSetupSummary();
  assert.match(page.$('seats').textContent, /총 3명/);
  // Several guests, and a table of nine.
  assert.equal(fill(normalizeSetup({ totalSeats: 9, participants: [guest, { ...guest, participantId: 'g2', playerId: 'h2', name: 'G2' }], actionTimeoutSec: 60 })).form.fields.aiCount.value, '8');
  // No roster: the stored count stands. An empty roster is no roster.
  assert.equal(fill({ aiCount: 3 }).form.fields.aiCount.value, '3');
  assert.equal(fill({ aiCount: 3, totalSeats: 6, participants: [] }).form.fields.aiCount.value, '3');
});

// ---- the form shows what the server refused ----

test('427-1: the lobby keeps the field of an INVALID_SETUP answer and marks it in the form', async () => {
  const run = async (status, body) => {
    const context = { fetch: async () => ({ status, ok: false, json: async () => body }), sessionStorage: { getItem: () => 't' },
      remoteHost: false, AbortSignal, Object, Error, goToLogin() {}, HOST_TOKEN_KEY: 'k' };
    vm.createContext(context);
    vm.runInContext(between('async function api(url, options = {}) {', 'let interruptBusy=false;'), context);
    return context.api('/api/commands').then(() => null, (error) => error);
  };
  const refused = await run(400, { code: 'INVALID_SETUP', field: 'hands' });
  assert.deepEqual([refused.message, refused.status, refused.field], ['INVALID_SETUP', 400, 'hands']);
  assert.equal(Object.hasOwn(await run(400, { code: 'INVALID_SETUP' }), 'field'), false);
  assert.equal(Object.hasOwn(await run(400, { code: 'INVALID_SETUP', field: 7 }), 'field'), false);
  const other = await run(409, { code: 'STALE_APP', field: 'hands' });
  assert.deepEqual([other.message, Object.hasOwn(other, 'field')], ['STALE_APP', false], 'only INVALID_SETUP names an item');
});

test('427-1: a refused start marks the named input, opens its section, and keeps the sentence for an item the form lacks', async () => {
  const run = async (error) => {
    const page = lobby();
    const { context } = page;
    Object.assign(context, { busy: false, viewingRecord: false, selecting: false, pauseLock: null, sent: false, refreshSeq: 0,
      uuid: () => 'id', render() {}, refresh: async () => {}, storedPause: () => false,
      commands: { send: async () => { throw error; } } });
    context.snapshot = { ...context.snapshot, instanceId: 'i', appRevision: 1, gameId: null, selectionVersion: 0 };
    vm.runInContext(between('function storedPause(', 'function confirm(fn) {'), context);
    await context.command('start', { aiCount: 5 });
    return context;
  };
  const named = await run(Object.assign(new Error('INVALID_SETUP'), { status: 400, field: 'hands' }));
  assert.deepEqual([...named.marked], ['hands']);
  assert.deepEqual(named.opened, ['open', '']);
  assert.equal(named.validationShown, true, 'editing the form clears the mark as it does for a form check');
  assert.equal(named.shown.message, 'INVALID_SETUP');
  // An item the form has no input for: the general sentence stands and nothing is opened.
  const lacking = await run(Object.assign(new Error('INVALID_SETUP'), { status: 400, field: 'participants' }));
  assert.equal(lacking.opened, undefined);
  assert.equal(lacking.validationShown, false);
  assert.equal(lacking.shown.message, 'INVALID_SETUP');
  // An older service names no item; another code never marks.
  const older = await run(Object.assign(new Error('INVALID_SETUP'), { status: 400 }));
  assert.deepEqual([...older.marked], []);
  const stale = await run(Object.assign(new Error('STALE_APP'), { status: 409, field: 'hands' }));
  assert.deepEqual([...stale.marked], []);
});
