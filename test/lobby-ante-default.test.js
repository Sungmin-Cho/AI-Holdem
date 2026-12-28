// Issue #498 PR-C1: a new lobby tournament starts with the big-blind ante on, and nothing else changes. The default lives in one
// place, the lobby's script where the server's default setup is put on the form: lobby.html keeps "none" (the two files are read
// from disk one by one, so a page may get one of each version), and shared/game-setup.js still reads a setup without the key as a
// game without an ante. The first tests run the lobby's own functions in a VM, on the fields lobby.html declares; the last ones
// run the session manager with real games.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { cliModeDefaults, normalizeSetup } from '../shared/game-setup.js';
import { formatAmount } from '../server/public/chip-format.js';
import { createSessionManager } from '../tools/session-manager.js';
import { resolveCurrentSession } from '../engine/session-catalog.js';
import { createOwnedTempDir } from './helpers/owned-fixtures.mjs';

const source = fs.readFileSync(new URL('../server/public/lobby.js', import.meta.url), 'utf8');
const html = fs.readFileSync(new URL('../server/public/lobby.html', import.meta.url), 'utf8');
const between = (from, to) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `lobby.js has ${from} … ${to}`);
  return source.slice(start, end);
};
const plain = (value) => JSON.parse(JSON.stringify(value));

/** The setup form as lobby.html declares it: every named control with its first value, the two mode radios among them. */
function formOf() {
  const text = html.slice(html.indexOf('<form id="setup-form"'), html.indexOf('</form>'));
  const fields = {};
  const mode = [];
  for (const [tag, kind] of text.matchAll(/<(input|select)\b[^>]*>/g)) {
    const attr = (name) => new RegExp(`\\b${name}="([^"]*)"`).exec(tag)?.[1];
    const name = attr('name');
    if (!name) continue;
    const checked = / checked\b/.test(tag);
    if (name === 'mode') { mode.push({ name, type: 'radio', value: attr('value'), checked }); continue; }
    if (kind === 'input') { fields[name] = { name, type: attr('type') ?? 'text', value: attr('value') ?? 'on', checked }; continue; }
    const at = text.indexOf(tag);
    const options = [...text.slice(at, text.indexOf('</select>', at)).matchAll(/<option([^>]*)>([^<]*)/g)]
      .map(([, attrs, label]) => ({ value: /value="([^"]*)"/.exec(attrs)?.[1] ?? label.trim(), selected: / selected\b/.test(attrs) }));
    fields[name] = { name, type: 'select-one', options, value: (options.find((option) => option.selected) ?? options[0]).value, checked: false };
  }
  assert.deepEqual(mode.map((radio) => radio.value), ['cash-training', 'tournament']);
  return { fields, mode };
}

/**
 * The lobby page before its first answer. `answer(defaults)` applies the server's default setup as `refresh` does, `pick(mode)` and
 * `choose(field, value)` are the user's (their events reach the form's handlers), `submit()` gives the setup the start command
 * carries, or null when the form refuses it.
 */
function page({ room = null, script = source, markup = html } = {}) {
  const { fields, mode } = formOf();
  const nodes = new Map();
  const messages = {};
  const $ = (id) => {
    if (id === 'ai-count') return fields.aiCount;
    if (!nodes.has(id) && !markup.includes(` id="${id}"`)) return null;
    if (!nodes.has(id)) nodes.set(id, { id, hidden: false, disabled: false, textContent: '', value: id === 'total-seats' ? '6' : '', dataset: {}, setAttribute() {} });
    return nodes.get(id);
  };
  const listeners = [];
  const form = { elements: { ...fields, mode, namedItem: (name) => (name === 'mode' ? mode : fields[name] ?? null) },
    addEventListener(type, run) { listeners.push([type, run]); }, querySelector: () => ({ open: false }) };
  for (const field of Object.values(fields)) {
    Object.assign(field, { setAttribute() {}, removeAttribute() {}, focus() {}, closest: (selector) => (selector === 'details' ? null : { append(node) { messages[field.name] = node.textContent; } }) });
  }
  class FormData {
    get(name) {
      if (name === 'mode') return mode.find((radio) => radio.checked)?.value ?? null;
      const field = fields[name];
      return !field || field.disabled ? null : field.type === 'checkbox' ? (field.checked ? 'on' : null) : field.value;
    }
    has(name) { return this.get(name) !== null; }
  }
  const context = { $, form, FormData, Option: class {}, snapshot: { state: 'lobby', room }, appliedDefaults: false, normalizeSetup, formatAmount, validationShown: false, commands: [],
    document: { querySelectorAll: () => [], createElement: () => ({ remove() {} }) },
    OPPONENT_HELP: {}, PACE_LABELS: { normal: '보통' }, paintSeatDots() {}, showError() {}, confirm(run) { run(); }, command(kind, setup) { context.commands.push(setup); } };
  const cut = (from, to) => { const start = script.indexOf(from); const end = script.indexOf(to, start); assert.ok(start >= 0 && end > start, `${from} … ${to}`); return script.slice(start, end); };
  vm.createContext(context);
  vm.runInContext(script.match(/^const roomIsLive = .*$/m)[0].replace('const roomIsLive', 'var roomIsLive'), context);
  vm.runInContext(cut('form.onchange = ', 'const OPPONENT_HELP'), context);
  vm.runInContext(cut('function setupFromForm()', '$("review").onclick').replace('const FIELD_ERRORS', 'var FIELD_ERRORS'), context);
  const apply = cut('if (!appliedDefaults && snapshot.defaultSetup) {', '\n  render();\n}\nconst BOOT_ORDER');
  // (The `onchange` property was set before the listeners were added, so it hears a change first.)
  const fire = (target) => {
    for (const type of ['input', 'change']) {
      if (type === 'change') form.onchange({ type, target });
      for (const [kind, run] of listeners) if (kind === type) run({ type, target });
    }
  };
  form.onchange();
  const self = {
    $, fields, context, messages,
    answer(defaults) { context.snapshot = { ...context.snapshot, defaultSetup: defaults }; vm.runInContext(apply, context); return self; },
    pick(value) {
      const radio = mode.find((one) => one.value === value);
      if (radio.checked) return self; // (choosing the one that is chosen says nothing)
      for (const one of mode) one.checked = one === radio;
      fire(radio);
      return self;
    },
    choose(name, value) {
      const field = fields[name];
      assert.ok(!field.disabled, `${name} can be changed`);
      if (field.type === 'select-one' && field.value === String(value)) return self; // (choosing what a select already shows fires no event)
      field.value = String(value);
      fire(field);
      return self;
    },
    ante: () => [fields.ante.value, fields.anteBbPercent.value],
    submit() { context.commands.length = 0; form.onsubmit({ preventDefault() {} }); return context.commands.length ? plain(context.commands[0]) : null; },
    summary: () => $('setup-summary').textContent,
  };
  return self;
}
const FIRST = () => normalizeSetup({});
const tournament = (over = {}) => normalizeSetup({ mode: 'tournament', ...over });
const anteOf = (setup) => [setup?.ante, setup?.anteBbPercent];
const NONE = [undefined, undefined];

test('L2: a tournament chosen for the first time has the big-blind ante, whatever a cash setup said of one', () => {
  for (const [name, defaults] of [['the first default', FIRST()], ['a cash prefill', normalizeSetup({ hands: 30 })], ['a cash prefill that says off', normalizeSetup({ mode: 'cash-training', ante: 'off' })]]) {
    const lobby = page().answer(defaults).pick('tournament');
    assert.deepEqual(lobby.ante(), ['bb', '100'], name);
    assert.deepEqual(anteOf(lobby.submit()), ['bb', 100], name);
    assert.equal(lobby.$('ante-percent-field').hidden, false, name);
    for (const id of ['setup-summary', 'details-value']) assert.match(lobby.$(id).textContent, / · BB 앤티( · |$)/, `${name}: ${id}`);
  }
  // The help says what the default is; the sentence comes with the script that makes it so.
  assert.match(page().$('ante-default-help')?.textContent ?? '', /새 토너먼트의 기본은 BB 앤티/);
});

test('L1: lobby.html itself says no ante, so a page whose script only copies the setup it gets keeps a stored tournament as it was', () => {
  const { fields } = formOf();
  assert.deepEqual([fields.ante.value, fields.anteBbPercent.value], ['off', '100']);
  assert.doesNotMatch(html, /기본은 BB 앤티/, 'lobby.html does not claim a default only the script makes');
  // The script before #498 PR-C1: it copies what the setup says, and an ante it does not say is left as lobby.html has it.
  const copy = `for (const [key, value] of Object.entries(defaults)) {
    const field = form.elements.namedItem(key);
    if (!field) continue;
    if (key === "mode") { for (const radio of field) radio.checked = radio.value === value; }
    else if (field.type === "checkbox") field.checked = value;
    else field.value = String(value);
  }`;
  for (const blinds of ['25/50', '30/50']) {
    const lobby = page();
    lobby.fields.ante.disabled = false; // (that script did not hold the control)
    Object.assign(lobby.context, { defaults: tournament({ blinds }) });
    vm.runInContext(copy, lobby.context);
    lobby.pick('tournament');
    const sent = lobby.submit();
    assert.ok(sent, `${blinds}: the form takes it`);
    assert.deepEqual(anteOf(sent), NONE, blinds);
  }
  // The other mix: this script on a page without the place for its sentence still works, and has the default.
  const older = page({ markup: html.replace('<span id="ante-default-help"></span>', '') });
  assert.equal(older.$('ante-default-help'), null);
  assert.deepEqual(anteOf(older.answer(FIRST()).pick('tournament').submit()), ['bb', 100]);
});

test('L3: a tournament the server hands over keeps the ante it says, and has none when it says nothing', () => {
  const cases = [
    ['no key', { blinds: '25/50' }, NONE], ['no key, an odd small blind', { blinds: '30/50' }, NONE], ['off', { ante: 'off' }, NONE],
    ['40%', { ante: 'bb', anteBbPercent: 40 }, ['bb', 40]], ['no key, payouts', { payouts: 'sng-50-30-20' }, NONE],
  ];
  for (const [name, over, wanted] of cases) {
    const lobby = page().answer(tournament(over));
    const sent = lobby.submit();
    assert.ok(sent, `${name}: the form takes it`);
    assert.deepEqual(anteOf(sent), wanted, name);
    if (wanted === NONE) for (const key of ['ante', 'anteBbPercent']) assert.equal(Object.hasOwn(sent, key), false, `${name}: ${key}`);
    assert.deepEqual([sent.blinds, sent.payouts], [over.blinds ?? '25/50', over.payouts], name);
    for (const id of ['setup-summary', 'details-value']) assert.match(lobby.$(id).textContent, wanted === NONE ? / · 앤티 없음( · |$)/ : / · BB 앤티 40%( · |$)/, `${name}: ${id}`);
  }
});

test('L3b: a stored tournament without the key switches the ante off, whatever the control held before', () => {
  const lobby = page();
  lobby.fields.ante.value = 'bb'; // (no event: not the user's choice)
  lobby.answer(tournament());
  assert.equal(lobby.fields.ante.value, 'off');
  const sent = lobby.submit();
  assert.ok(sent);
  assert.deepEqual(anteOf(sent), NONE);
});

test('L4: an ante the user switched off stays off through the modes and the training preset', () => {
  const lobby = page().answer(tournament({ ante: 'bb' }));
  assert.deepEqual(lobby.ante(), ['bb', '100']);
  lobby.choose('ante', 'off').pick('cash-training');
  lobby.context.applyTrainingPreset();
  lobby.pick('tournament');
  const sent = lobby.submit();
  assert.ok(sent);
  assert.deepEqual(anteOf(sent), NONE);
  assert.match(lobby.summary(), / · 앤티 없음/);
});

test('L5: the ante is held until the first answer says what a tournament starts with, and is the user\'s from then on', () => {
  const forty = tournament({ ante: 'bb', anteBbPercent: 40 });
  for (const [name, defaults, wanted] of [['the first default', FIRST(), ['bb', 100]], ['a 40% tournament', forty, ['bb', 40]], ['a tournament without the key', tournament(), NONE]]) {
    const lobby = page().pick('tournament');
    // Nothing can be chosen, or started, and nothing is said of an ante yet: no choice is there to be lost.
    for (const held of ['ante', 'anteBbPercent']) assert.equal(lobby.fields[held].disabled, true, `${name}: ${held}`);
    assert.equal(lobby.$('ante-percent-field').hidden, true, name);
    assert.doesNotMatch(lobby.summary(), /앤티/, name);
    lobby.answer(defaults).pick('tournament');
    for (const free of ['ante', 'anteBbPercent']) assert.equal(lobby.fields[free].disabled, false, `${name}: ${free}`);
    const sent = lobby.submit();
    assert.ok(sent, name);
    assert.deepEqual(anteOf(sent), wanted, name);
  }
  // A browser that goes back to the page may put an earlier choice into the select: the size it shows is held as well.
  const restored = page();
  restored.fields.ante.value = 'bb'; // (no event)
  restored.pick('tournament');
  assert.equal(restored.fields.anteBbPercent.disabled, true);
  assert.doesNotMatch(restored.summary(), /앤티/);
  assert.deepEqual(anteOf(restored.answer(forty).choose('anteBbPercent', 70).answer(FIRST()).submit()), ['bb', 70]);
  assert.match(html, /<button id="start"[^>]* disabled /, 'nothing can be started before the first answer');
  // A later answer, with another default besides, changes no choice made since.
  for (const [name, choice, wanted] of [['off', (lobby) => lobby.choose('ante', 'off'), NONE], ['70%', (lobby) => lobby.choose('anteBbPercent', 70), ['bb', 70]]]) {
    const lobby = choice(page().answer(FIRST()).pick('tournament')).choose('hints', 'on').answer(forty);
    const sent = lobby.submit();
    assert.ok(sent, name);
    assert.deepEqual(anteOf(sent), wanted, name);
  }
});

test('L6: cash and the training preset send what they always sent, with nothing of the ante the hidden control holds', () => {
  const cash = page().answer(FIRST());
  assert.equal(JSON.stringify(cash.submit()), PINNED.cash);
  assert.doesNotMatch(cash.summary(), /앤티/);
  cash.context.applyTrainingPreset();
  assert.equal(JSON.stringify(cash.submit()), PINNED.preset);
  assert.equal(cash.context.presetMatches(), true);
  assert.equal(cash.$('training-preset').textContent, '훈련 세션 설정 적용됨');
  const hidden = page().answer(tournament({ ante: 'bb', anteBbPercent: 40 })).pick('cash-training');
  assert.equal(hidden.fields.ante.value, 'bb');
  assert.equal(JSON.stringify(hidden.submit()), PINNED.cash);
});
const PINNED = {
  cash: '{"mode":"cash-training","blinds":"25/50","opponentRuntime":"policy","hints":"off","dealBias":"off","showdownPolicy":"open","replayReveal":"all","pace":"normal","resultHoldSec":4,"aiCount":5,"stackBb":100,"hands":20,"mirrorSelf":false,"exploitSelf":false}',
  preset: '{"mode":"cash-training","blinds":"25/50","opponentRuntime":"policy","hints":"off","dealBias":"off","showdownPolicy":"open","replayReveal":"all","pace":"fast","resultHoldSec":4,"aiCount":5,"stackBb":100,"hands":50,"mirrorSelf":false,"exploitSelf":false}',
};

test('L7: an open room\'s first tournament has the ante too', () => {
  const lobby = page({ room: { status: 'open', totalSeats: 6, aiPreview: 4 } }).answer(FIRST()).pick('tournament');
  const sent = lobby.submit();
  assert.deepEqual([...anteOf(sent), sent.totalSeats, Object.hasOwn(sent, 'aiCount')], ['bb', 100, 6, false]);
});

test('L10: blinds the ante alone rules out say how to keep them, and no other blinds do', () => {
  const advice = /앤티를 '없음'으로 바꾸면 이 블라인드를 쓸 수 있습니다/;
  const odd = page().answer(FIRST()).pick('tournament').choose('blinds', '30/50');
  assert.equal(odd.submit(), null, 'nothing starts');
  assert.match(odd.messages.blinds, advice);
  assert.match(odd.summary(), advice);
  assert.equal(odd.fields.ante.value, 'bb', 'the setting is not changed behind the user\'s back');
  const sent = odd.choose('ante', 'off').submit();
  assert.deepEqual([sent.blinds, ...anteOf(sent)], ['30/50', ...NONE]);
  const others = [
    ['a small blind above the big one', page().answer(FIRST()).pick('tournament').choose('blinds', '60/50')],
    ['no blinds', page().answer(FIRST()).pick('tournament').choose('blinds', '25')],
    ['cash', page().answer(FIRST()).choose('blinds', '60/50')],
    ['payouts six seats cannot pay besides', page().answer(FIRST()).pick('tournament').choose('payouts', 'mtt-ft-9').choose('blinds', '30/50')],
  ];
  for (const [name, lobby] of others) {
    assert.equal(lobby.submit(), null, name);
    assert.ok(lobby.messages.blinds, `${name}: the blinds are what is wrong`);
    assert.doesNotMatch(lobby.messages.blinds, advice, name);
    assert.doesNotMatch(lobby.summary(), advice, name);
  }
});

test('the summary does not promise hints an ante or prize game has none of', () => {
  const line = (over, mode = 'tournament') => {
    const lobby = page().answer(FIRST()).pick(mode).choose('hints', 'on');
    for (const [name, value] of Object.entries(over)) lobby.choose(name, value);
    assert.equal(lobby.submit().hints, 'on', 'the setting stays');
    return lobby.$('setup-assistance').textContent;
  };
  assert.match(line({}), /행동 전 힌트 켬\(이 게임에는 나오지 않음\)/);
  assert.match(line({ ante: 'off', payouts: 'sng-50-30-20' }), /행동 전 힌트 켬\(이 게임에는 나오지 않음\)/);
  assert.match(line({ ante: 'off', payouts: 'custom', payoutShares: '65, 35' }), /행동 전 힌트 켬\(이 게임에는 나오지 않음\)/);
  for (const [over, mode] of [[{ ante: 'off' }, 'tournament'], [{ ante: 'off', payouts: 'custom', payoutShares: '100' }, 'tournament'], [{}, 'cash-training']]) {
    assert.match(line(over, mode), /행동 전 힌트 켬(?!\()/, JSON.stringify([over, mode]));
  }
});

test('L8: a setup without the key is still a game without an ante, on every path that reads one', () => {
  assert.equal(FIRST().mode, 'cash-training', 'the first default is cash: a tournament without the key is always one handed over');
  for (const setup of [FIRST(), tournament(), tournament({ blinds: '30/50' }), cliModeDefaults({ storeDir: '/s', stack: 5000 }), cliModeDefaults({ storeDir: '/s', mode: 'tournament' })]) {
    for (const key of ['ante', 'anteBbPercent']) assert.equal(Object.hasOwn(setup, key), false, JSON.stringify(setup));
  }
  const shared = { aiCount: 5, opponentRuntime: 'policy', hints: 'off', dealBias: 'off', showdownPolicy: 'open', replayReveal: 'all', mirrorSelf: false, exploitSelf: false };
  const budget = { playerSoftMs: 25000, playerHardMs: 300000 };
  assert.deepEqual(tournament({ blinds: '30/50' }), { mode: 'tournament', ...shared, blinds: '30/50', ...budget, stack: 5000, levelMinutes: 2 });
  assert.deepEqual(FIRST(), { mode: 'cash-training', ...shared, ...budget, stackBb: 100, hands: 20, blinds: '25/50' });
  const guest = { playerId: 'h1', name: 'Guest', participantId: 'guest' };
  assert.deepEqual(tournament({ totalSeats: 3, participants: [guest] }), { mode: 'tournament', ...shared, aiCount: 1, totalSeats: 3, participants: [guest], ...budget, stack: 5000, levelMinutes: 2, blinds: '25/50', actionTimeoutSec: 60 });
});

// ---- stored games ----

const LONG = { timeout: process.platform === 'win32' ? 300000 : 60000 };
const resolver = async () => ({ player: null, upper: null, notices: [] });
const command = (manager, kind, over = {}) => {
  const s = manager.snapshot();
  const body = { requestId: randomUUID(), expectedInstanceId: s.instanceId, expectedAppRevision: s.appRevision, expectedGameId: s.gameId, expectedSelectionVersion: s.selectionVersion, kind, ...over };
  manager.command(body);
  return body.requestId;
};
const succeeds = async (manager, id) => {
  const deadline = Date.now() + (process.platform === 'win32' ? 240000 : 30000);
  while (manager.receipt(id).status === 'accepted') {
    if (Date.now() > deadline) throw new Error(`the command did not settle: ${JSON.stringify(manager.snapshot().state)}`);
    await new Promise((resolve) => { setTimeout(resolve, 20); });
  }
  const row = manager.receipt(id);
  assert.equal(row.status, 'succeeded', JSON.stringify([row.kind, row.error]));
};
const engineOf = (root) => JSON.parse(fs.readFileSync(path.join(resolveCurrentSession(root).sessionDir, 'state.json'), 'utf8'));
const storedOf = (root) => JSON.parse(fs.readFileSync(path.join(resolveCurrentSession(root).sessionDir, '.app-setup.json'), 'utf8'));

for (const [name, over, ante, rules] of [
  ['without the key at 30/50', { blinds: '30/50' }, null, 2],
  ['with an ante of 40%', { ante: 'bb', anteBbPercent: 40 }, { format: 'bb', bbPercent: 40 }, 3],
]) {
  test(`L9: a stored tournament ${name} is the same game on resume, on a restart and on both journal recoveries`, LONG, async (t) => {
    const root = createOwnedTempDir('lobby-ante-stored');
    let manager = createSessionManager({ storeDir: root, resolver });
    t.after(() => manager.close());
    await manager.initialize();
    assert.deepEqual([manager.snapshot().defaultSetup.mode, Object.hasOwn(manager.snapshot().defaultSetup, 'ante')], ['cash-training', false], 'what a new manager hands the lobby');
    const setup = tournament({ aiCount: 1, pace: 'instant', ...over });
    const started = command(manager, 'start', { setup });
    await succeeds(manager, started);
    await succeeds(manager, command(manager, 'pause'));
    const first = engineOf(root);
    let written = null;
    const same = (state, label) => {
      assert.deepEqual([state.config.ante ?? null, state.hand?.rulesVersion], [ante, rules], label);
      const stored = storedOf(root);
      assert.deepEqual([stored.ante, stored.anteBbPercent, stored.blinds], [setup.ante, setup.anteBbPercent, setup.blinds], `${label}: the stored setup`);
      written ??= stored;
      assert.deepEqual(stored, written, `${label}: the whole stored setup`);
    };
    same(first, 'the start');
    const game = manager.snapshot().gameId;
    // Resume, by a new app process.
    await manager.close();
    manager = createSessionManager({ storeDir: root, resolver });
    await manager.initialize();
    await succeeds(manager, command(manager, 'resume'));
    await succeeds(manager, command(manager, 'pause'));
    assert.equal(manager.snapshot().gameId, game);
    same(engineOf(root), 'the resume');
    // The start's journal row as a crash after the commit leaves it: its game is found, not made again.
    await manager.close();
    const file = path.join(root, '.app', 'commands', `${started}.json`);
    const row = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(row.reservation?.gameId, game, 'fixture: the row names the game it made');
    const { completedAt, result, error, ...accepted } = row;
    fs.writeFileSync(file, JSON.stringify({ ...accepted, status: 'accepted' }));
    manager = createSessionManager({ storeDir: root, resolver });
    await manager.initialize();
    assert.deepEqual([manager.snapshot().gameId, manager.receipt(started).status], [game, 'succeeded']);
    same(engineOf(root), 'the recovery of a committed start');
    // The same settings again: a new game.
    await succeeds(manager, command(manager, 'restart'));
    await succeeds(manager, command(manager, 'pause'));
    const again = manager.snapshot().gameId;
    assert.notEqual(again, game);
    same(engineOf(root), 'the restart');
    await succeeds(manager, command(manager, 'end'));
    // A start accepted and not made yet, in a store of its own.
    const fresh = createOwnedTempDir('lobby-ante-journal');
    let other = createSessionManager({ storeDir: fresh, resolver });
    await other.initialize();
    const s = other.snapshot();
    const body = { requestId: randomUUID(), expectedInstanceId: s.instanceId, expectedAppRevision: s.appRevision, expectedGameId: s.gameId, expectedSelectionVersion: s.selectionVersion, kind: 'start', setup };
    await other.close();
    const reservation = { gameId: randomUUID(), selectionVersion: 1 };
    fs.writeFileSync(path.join(fresh, '.app', 'commands', `${body.requestId}.json`), JSON.stringify({ ...body, payload: JSON.stringify(body), status: 'accepted', reservation }));
    other = createSessionManager({ storeDir: fresh, resolver });
    t.after(() => other.close());
    await other.initialize();
    assert.deepEqual([other.snapshot().gameId, other.receipt(body.requestId).status], [reservation.gameId, 'succeeded']);
    assert.deepEqual(engineOf(fresh).config.ante ?? null, ante, 'the recovery of a start not made yet');
    await succeeds(other, command(other, 'end'));
  });
}

test('L7b: an ante a room\'s start names is in the stored setup and the engine, beside its guests', LONG, async (t) => {
  const root = createOwnedTempDir('lobby-ante-room');
  const manager = createSessionManager({ storeDir: root, resolver });
  t.after(() => manager.close());
  await manager.initialize();
  manager.room.open({ totalSeats: 4, hostName: 'Host', actionTimeoutSec: 60 });
  manager.room.join({ code: manager.room.load().joinCode, name: 'Guest', addr: '1' });
  await succeeds(manager, command(manager, 'start', { setup: { mode: 'tournament', pace: 'instant', totalSeats: 4, hints: 'off', dealBias: 'off', ante: 'bb', anteBbPercent: 100 } }));
  await succeeds(manager, command(manager, 'pause'));
  assert.deepEqual([storedOf(root).ante, storedOf(root).anteBbPercent, storedOf(root).participants.length], ['bb', 100, 1]);
  assert.deepEqual(engineOf(root).config.ante, { format: 'bb', bbPercent: 100 });
  await succeeds(manager, command(manager, 'end'));
});
