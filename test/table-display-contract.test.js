// #397 item 2: what the table shows the host, through the whole of server/public/app.js on the page's own
// markup (test/helpers/page-dom.mjs). The games are the real engine's, with the lobby's policy seats; every
// frame, snapshot, status and answer the page gets is the real relay's (test/helpers/relay-oracle.mjs); and
// the host plays them with the page's own buttons, so what a button says is held against what it sends and
// what the engine then does with it.
//
// What a view must look like is written out here: the amounts by the arithmetic below, the words as literals.
// No function of server/public computes an expectation.
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';
import { applyAction, createGame, legalFor, startHand } from '../engine/hand.js';
import { generatePersonas } from '../engine/personas.js';
import { viewFor } from '../engine/views.js';
import { gameEpochOf, payloadSha256, proofBearingCoachNote, publicProofId } from '../publish-contract.js';
import { PACE_PRESETS } from '../shared/pace.js';
import { createShellBridge } from '../server/public/shell-bridge.js';
import { paintShellContext } from '../server/public/shell-context.js';
import { HOST_ID } from '../shared/seat-roles.js';
import { dockOf } from './browser/lobby-engine-fault.mjs';
import { mulberry32 } from './helpers/fixtures.js';
import { openPage } from './helpers/page-dom.mjs';
import { LOOP_RUNS, LOOP_SHAPES, POLICY_SHAPES, TABLE_TOKEN, loopChoice, loopDecisions, policyGame, policySeats, tableShape } from './helpers/policy-shapes.mjs';
import { createRelayOracle } from './helpers/relay-oracle.mjs';

const HTML = fs.readFileSync(new URL('../server/public/index.html', import.meta.url), 'utf8');
const TOKEN = TABLE_TOKEN, EPOCH = gameEpochOf(TOKEN), GAME = '39700000-0000-4000-8000-000000000397';
// app-transport.js reads the address once, when it is first loaded: every page of this file has the same one.
const URL_OF_PAGE = `http://127.0.0.1:8877/table.html?appGame=${GAME}&epoch=${EPOCH}`;
const RESULT_HOLD_MS = 4000, LOOP_WAIT_MS = 60000;
// The app server's clock runs this far ahead of the host's device. Its responses are dated by it, to the second
// (Node's http server dates each one), and the loop's times are the server's.
const SERVER_AHEAD_MS = 7_300;
// The table looks at its clock four times a second: a quarter of a second past a time, it has looked once since,
// and half a second past, it has looked again before a street 800 ms later: a street laid out late fails the first
// look, one laid out early the second. Just after a hold is published the page may reckon the server's clock up to
// half a second ahead (the Date gives only the second): there, and at the hold's end, only half a second past.
const LOOK_MS = 250, SETTLE_MS = 500;
let ORACLE = null, pages = 0;
const oracleOf = () => (ORACLE ??= createRelayOracle({ token: TOKEN, label: 'table-display relay' }));
const { setImmediate: nextTurn } = globalThis;
// The data of each event-stream record, as JSON.
const framesOf = (records) => records.flatMap((record) => {
  const data = String(record).split('\n').filter((line) => line.startsWith('data:')).map((line) => line.slice(5).replace(/^ /, '')).join('\n');
  try { return data ? [JSON.parse(data)] : []; } catch { return []; }
});
const settle = async (turns = 12) => { for (let i = 0; i < turns; i += 1) await new Promise((resolve) => nextTurn(resolve)); };

// --- The words and the arithmetic of the table --------------------------------------------------------------

const won = (value) => value.toLocaleString('ko-KR');
// Big blinds to two decimals, half up; "≈" when that is not the amount itself, and never a 0 for some chips.
const inBb = (chips, bb) => (chips > 0 && chips * 100 < bb ? '<0.01 BB' : `${(chips * 100) % bb ? '≈' : ''}${(Math.round((chips * 100) / bb) / 100).toLocaleString('ko-KR', { maximumFractionDigits: 2 })} BB`);
const inChips = (chips) => `${won(chips)} 칩`;
// An amount as the table writes it: the unit the host chose, then the other.
const both = (chips, bb, unit) => (unit === 'bb' ? [inBb(chips, bb), inChips(chips)] : [inChips(chips), inBb(chips, bb)]);
const line = (chips, bb, unit) => both(chips, bb, unit).join(' / ');
// The unit's control by the words the host reads on it, not by the values behind them.
const UNIT_NAME = { bb: 'BB 중심', chips: '칩 중심' };
const UNIT_WORD = { bb: 'BB', chips: '칩' };
// An option says its label attribute where it has one, and its text otherwise.
const optionName = (option) => option.getAttribute('label') || textOf(option);
const chosenUnit = (select) => named(select, 'option').filter((option) => option.value === select.value).map(optionName);
const label = (word, chips, bb, unit) => `${word} ${both(chips, bb, unit).join('')}`;
const RANK = (code) => (code[0] === 'T' ? '10' : code[0]);
const SUIT = { s: '스페이드', h: '하트', d: '다이아몬드', c: '클럽' };
const cardName = (code) => `${RANK(code)} ${SUIT[code[1]]}`;
const clamp = (value, { minRaiseTo, maxRaiseTo }) => Math.min(Math.max(Math.round(value), Math.min(minRaiseTo, maxRaiseTo)), maxRaiseTo);

// What the host may wager at `view`, and how the dock offers it.
function wagerOf(view) {
  const { legal, seats, street, blinds: [, bb] } = view;
  const bets = seats.map(({ bet }) => bet), most = Math.max(...bets), mine = seats.find(({ playerId }) => playerId === HOST_ID).bet;
  // "팟 x": call first, then that share of the pot with the call in it.
  const pot = (share) => clamp(mine + legal.callAmount + share * (legal.potTotal + legal.callAmount), legal);
  const inRange = (value) => legal.canRaise && value >= legal.minRaiseTo && value <= legal.maxRaiseTo && Number.isInteger(value);
  return {
    // The word on the button for a street total of `amount`.
    word: (amount) => (amount >= legal.maxRaiseTo ? '올인' : street === 'preflop' || most > 0 ? '레이즈' : '벳'),
    // What a new decision proposes: an open of 2.5 BB, three times a raise faced, half the pot for a first bet;
    // where the host cannot raise, the least.
    opening: !legal.canRaise ? clamp(legal.minRaiseTo, legal) : street === 'preflop' ? clamp(most <= bb ? 2.5 * bb : 3 * most, legal) : most === 0 ? pot(0.5) : clamp(3 * most, legal),
    presets: {
      min: legal.minRaiseTo, half: pot(0.5), pot: pot(1), allin: legal.maxRaiseTo,
      ...(street === 'preflop'
        ? { ...(inRange(2.5 * bb) ? { rfi: 2.5 * bb } : {}), ...(inRange(8.5 * bb) ? { threebet: 8.5 * bb } : {}) }
        : { third: pot(1 / 3), twothird: pot(2 / 3), threequarter: pot(0.75) }),
    },
  };
}
// The words of the seats' last actions on this street, from the public events since the street began.
function lastActionsOf(log) {
  let rows = {}, chipsIn = false;
  for (const event of log) {
    if (event.type === 'hand_start') { rows = {}; chipsIn = true; }
    else if (event.type === 'street') { rows = {}; chipsIn = false; }
    else if (event.type === 'action') {
      const word = { fold: '폴드', check: '체크', call: '콜', raise: chipsIn ? '레이즈' : '벳' }[event.action];
      rows[event.playerId] = { word: event.allIn ? '올인' : word, amount: event.action === 'raise' ? event.amount : null };
      if (event.action === 'raise') chipsIn = true;
    }
  }
  return rows;
}

// --- A game played through the page ----------------------------------------------------------------------

// The lobby's solo game: policy seats, the button on `button`; a cash game of 100 BB, or a tournament whose
// level rises every other hand. `stream` names the game's policy seed and the draws of `choose`.
function newGame({ seed, button, stream = `display:${seed}:${button}`, mode = 'cash-training', startStack = 5000, aiCount = 5 }) {
  const rng = mulberry32(seed), { draw, archetypes } = policySeats({ seed, stream, aiCount });
  const names = generatePersonas(aiCount, { excludeNames: ['나'] }).map(({ name }) => name);
  // A fresh lobby game asks for no favourable deals (shared/game-setup.js normalizeSetup); a cash game here asks
  // for the strong ones the lobby's detail settings offer.
  const dealBias = mode === 'tournament' ? 'off' : 'strong';
  // Init saves the new policy game once, with the session's token, and writes its roster (`policyGame`;
  // engine/state.js saveState moves the version).
  let { state, players } = policyGame(createGame({ aiCount, startStack, blinds0: [25, 50], names, mode, showdownPolicy: 'open', replayReveal: 'all', hints: 'off', hostName: '나', button,
    dealBias, ...(mode === 'tournament' ? { levelEvery: 2 } : { levelEvery: null, startStackBb: startStack / 50, handLimit: 20 }) }), { stream, sessionToken: TOKEN, archetypes });
  state = { ...state, stateVersion: state.stateVersion + 1 };
  // Each step the loop saves moves the state's version by one; the public events go out with the view.
  const keep = (result) => { state = { ...result.state, stateVersion: result.state.stateVersion + 1 }; return result.events.filter(({ visibility }) => visibility === 'public'); };
  return {
    get state() { return state; },
    players, dealBias,
    draw,
    deal: () => keep(startHand(state, { rng })),
    act: (playerId, action, amount) => keep(applyAction(state, playerId, action, amount)),
    // The AI seat to act plays what the loop plays for it (`loopChoice`).
    policy() { const { action, amount, policyMeta } = loopChoice(state, players); return keep(applyAction(state, legalFor(state).toAct, action, amount, { policyMeta })); },
    // Every card the host must not see yet: the other seats' hands, less what a showdown has shown.
    hidden(log) {
      const holes = (state.hand ?? state.lastHand)?.holes ?? {}, shown = new Set(log.filter(({ type }) => type === 'showdown').flatMap(({ reveals }) => reveals.map(({ playerId }) => playerId)));
      return Object.entries(holes).filter(([playerId]) => playerId !== HOST_ID && !shown.has(playerId)).flatMap(([, cards]) => cards);
    },
  };
}

// The relay (recorded) and the page attached to it.
async function openTable({ game, unit = 'bb', parent = null }) {
  const oracle = oracleOf();
  let node = oracle.root, publishId = 0, revision = 0, lastHandNo = null, settled = new Map(), stream = null, view = null, waiting = null, held = null, late = null, ended = false;
  // What the page reckons the server's clock is ahead of its own, from the Date of the last snapshot it read: the
  // middle of that second, with no time between the request and its answer (the page's clock stands meanwhile).
  let reckoned = null;
  const serverNow = () => page.now() + SERVER_AHEAD_MS;
  const posts = [], log = [], unknown = new Set();
  const enqueue = (record) => stream?.enqueue(new TextEncoder().encode(`${record}\n\n`));
  const write = (records) => { for (const record of records) if (late && stream) late.push(record); else enqueue(record); };
  const step = (op) => { node = oracle.child(node, op); const output = oracle.output(node); write(output.records); return output; };
  const respond = (body, status, contentType = 'application/json') => new Response(body, { status, headers: { 'content-type': contentType, date: new Date(serverNow()).toUTCString() } });
  const reply = ({ status, contentType, text }) => respond(text, status, contentType);
  const errors = [], { error: realError } = console;
  console.error = (...args) => { errors.push(args.map(String).join(' ')); };
  const page = openPage({ html: HTML, url: URL_OF_PAGE, parent, session: { 'holdem-app-token': 'app-token' }, local: { 'holdem.display-unit.v1': unit },
    fetch: async (path, options = {}) => {
      const url = new URL(path, URL_OF_PAGE), endpoint = url.pathname.replace(`/api/game/${GAME}/`, '');
      // A game the host has ended: the app server has its last snapshot and nothing else (tools/app-server.js:726-748).
      if (ended && endpoint !== 'snapshot') return respond(JSON.stringify({ code: 'SESSION_INACTIVE' }), 409);
      if (endpoint === 'snapshot') {
        const response = reply(oracle.read(node, { type: 'snapshot' }));
        if (response.ok) reckoned = Date.parse(response.headers.get('date')) + 500 - page.now();
        return response;
      }
      if (endpoint === 'action-status') return reply(oracle.read(node, { type: 'status' }));
      if (endpoint === 'events') {
        const { status, contentType, records } = oracle.read(node, { type: 'attach', after: Number(url.searchParams.get('after')) });
        const body = new ReadableStream({ start(controller) { stream = controller; } });
        write(records);
        return respond(body, status, contentType);
      }
      if (endpoint === 'action') {
        // The app server takes an action only with the game's epoch (tools/app-server.js:704).
        assert.equal(options.headers.get('x-game-epoch'), EPOCH);
        posts.push(JSON.parse(options.body));
        if (held) await held.promise;
        const { seat, ...forwarded } = posts.at(-1);
        assert.equal(seat, undefined, 'the host\'s page names no seat');
        const { answer, waitAnswer } = step({ type: 'action', seat: HOST_ID, decisionId: forwarded.decisionId, body: JSON.stringify(forwarded) });
        if (waitAnswer) waiting = JSON.parse(waitAnswer.text);
        return reply(answer);
      }
      // The host-only routes beside the table (the HUD and the like) are not part of this contract.
      unknown.add(endpoint);
      return respond(JSON.stringify({ code: 'NOT_FOUND' }), 404);
    } });
  const table = {
    page, posts, log, errors, unknown, unit,
    // The host picks the other unit in the table's own control.
    async showIn(next) {
      const option = named(page.$('display-unit'), 'option').find((node) => optionName(node) === UNIT_NAME[next]);
      page.set(page.$('display-unit'), option.value); table.unit = next; await settle();
    },
    // Or in another tab of the same origin: this page hears of it wherever its focus is.
    async showInFromAnotherTab(next) { page.store('holdem.display-unit.v1', next); table.unit = next; await settle(); },
    get view() { return view; },
    get revision() { return revision; },
    // The loop publishes `next` with the events of the step that made it, after the host's action it took if
    // there is one (tools/publish.js buildBody), and waits for the host where the view opens a decision.
    // It saves the step first (engine/state.js saveState), as the relay reads the engine's state from the store;
    // a step that settled a hand brings its replay trigger (engine/cli.js:184-188, tools/publish.js buildBody), and
    // one that raised the level its narration (tools/game-loop.js:10145-10150, tools/publish.js:270-274).
    async publish(next, events) {
      const { state } = game;
      step({ type: 'save', players: game.players, state });
      const body = { publishId: publishId + 1, view: next, views: { [HOST_ID]: next } };
      if (state.lastHand && state.lastHand.handNo !== lastHandNo) {
        lastHandNo = state.lastHand.handNo; body.handReplay = { handNos: [lastHandNo] };
        settled.set(lastHandNo, { cards: state.lastHand.holes[HOST_ID], board: state.lastHand.board });
      }
      const raised = events.find(({ type }) => type === 'level_up');
      if (raised) body.messages = [{ type: 'narration', code: 'LEVEL_UP', params: { sb: raised.sb, bb: raised.bb } }];
      if (!next.handInProgress && events.some(({ type }) => type === 'pot_award')) {
        const { runoutStepMs } = PACE_PRESETS.normal, startAt = new Date(serverNow()).toISOString();
        const runoutStreets = runoutOf(events);
        body.resultHold = { handNo: next.handNo, startAt, until: new Date(serverNow() + RESULT_HOLD_MS + runoutStreets * runoutStepMs).toISOString(), runoutStepMs, runoutStreets };
      }
      if (waiting) {
        const { gameEpoch, decisionId, requestId, digest } = waiting;
        body.actionAck = { gameEpoch, decisionId, requestId, digest, phase: 'consumed', reason: 'ACTION_APPLIED' };
        waiting = null;
      }
      if (events.length) body.events = events;
      publishId += 1; revision += 1; view = next; log.push(...events);
      const { answer, records } = step({ type: 'publish', body: JSON.stringify(body) });
      assert.deepEqual([answer.status, JSON.parse(answer.text).applied, JSON.parse(answer.text).revision], [200, true, revision], 'the relay commits the publication');
      // The replay the relay sends of the hand just settled: each AI action as the policy's, and the deal's
      // selection as the game asked for it.
      if (body.handReplay) {
        const replay = framesOf(records).flatMap(({ handReplays = [] }) => handReplays).find(({ handNo }) => handNo === lastHandNo);
        assert.deepEqual(replay && [replay.actions.filter(({ playerId }) => playerId !== HOST_ID).map(({ reasonKind }) => reasonKind), replay.dealSelectionContractVersion, replay.dealSelection?.mode],
          [state.lastHand.actions.filter(({ playerId }) => playerId !== HOST_ID).map(() => 'policy'), 1, game.dealBias], `the replay of hand ${lastHandNo}`);
      }
      if (next.legal) step({ type: 'wait', decisionId: next.legal.decisionId, timeoutMs: LOOP_WAIT_MS });
      await settle();
      return body.resultHold ?? null;
    },
    // A publication with no view, as the coach's note of a finished hand comes while the next is played.
    async coach(handNo) {
      const note = { handNo, text: `핸드 ${handNo} 코치 노트` }, digest = payloadSha256(note);
      const coach = [proofBearingCoachNote(note, { id: publicProofId(`${EPOCH}:${handNo}:1:${digest}`), payloadSha256: digest })];
      publishId += 1; revision += 1;
      const { answer } = step({ type: 'publish', body: JSON.stringify({ publishId, coach }) });
      assert.deepEqual([answer.status, JSON.parse(answer.text).revision], [200, revision], 'the relay commits the note');
      await settle();
      // The note names its hand by the host's own cards and that hand's board, from the hand's replay.
      const { cards, board } = settled.get(handNo), box = named(page.$('coach-list'), '.coach-note').find((node) => textOf(node.querySelector('.coach-hand')) === `핸드 ${handNo}`);
      const group = box?.querySelector('.coach-cards');
      assert.deepEqual(group && [group.getAttribute('aria-label'), named(group, '.mini-card').map((card) => `${card.getAttribute('aria-label')} ${textOf(card)}`)],
        [[`내 카드 ${cards.map(cardName).join(', ')}`, ...(board.length ? [`보드 ${board.map(cardName).join(', ')}`] : [])].join(' · '), [...cards, ...board].map((code) => `${cardName(code)} ${RANK(code)}`)],
        `the coach's note of hand ${handNo}`);
    },
    // Another page of the host's plays the open decision.
    async playElsewhere(action, amount) {
      const { decisionId } = view.legal;
      const { answer, waitAnswer } = step({ type: 'action', seat: HOST_ID, decisionId, body: JSON.stringify({ decisionId, requestId: `another-page-${revision}`, action, ...(amount === undefined ? {} : { amount }) }) });
      assert.equal(answer.status, 200);
      waiting = JSON.parse(waitAnswer.text);
      await settle();
    },
    // The stream falls behind: what the relay writes waits for `catchUp`, a record at a time in its order.
    lag() { late = []; },
    async catchUp() { const record = late.shift(); if (record === undefined) { late = null; return null; } enqueue(record); await settle(); return record; },
    // The stream ends, and the page opens another after its delay (app-transport.js: 1.2 to 1.8 s the first time).
    async drop() { stream.close(); stream = null; await settle(); },
    async reconnect() { page.advance(1800); await settle(40); },
    // The page's clock runs until the page reckons the server's at `at`.
    async until(at) {
      const by = at - (page.now() + reckoned);
      assert.ok(by >= 0, `the page reckons the server's clock past ${new Date(at).toISOString()} already`);
      page.advance(by); await settle();
    },
    end() { ended = true; },
    // The action the loop's wait brought it, once the page has sent one.
    taken: () => waiting,
    // Holds the page's next request back until `let go`.
    hold() { let open; const promise = new Promise((resolve) => { open = resolve; }); held = { promise }; return async () => { held = null; open(); await settle(); }; },
    close() { page.close(); console.error = realError; assert.deepEqual(errors, [], 'the page logs no error'); },
  };
  return Object.assign(table, {
    async load() {
      pages += 1;
      // The page's controller imports uuid.js once the page has its snapshot (app.js:2430), and the page is connected
      // only after that (app.js:2521-2526). Imported here first, the module is in the cache and the page's import
      // reads nothing from disk, so the page has connected in its turns however long a first read takes.
      await import('../server/public/uuid.js');
      await import(`../server/public/app.js?case=${pages}`);
      await settle(40);
      assert.equal(page.$('conn-text').textContent, '연결됨');
    },
  });
}
// The streets a step dealt after its last action: the board the table lays out street by street.
const runoutOf = (events) => (events.some(({ type }) => type === 'showdown') ? events.slice(events.findLastIndex(({ type }) => type === 'action') + 1).filter(({ type }) => type === 'street').length : 0);

// --- What the table must show at a view --------------------------------------------------------------------

const textOf = (node) => node.textContent;
const named = (root, selector) => [...root.querySelectorAll(selector)];
// A face-up card by what it shows (its rank, its suit's colour class and its two suit glyphs) and by its name to a
// screen reader; written the same way for the cards a view should show (`faceOf`).
// The suit a glyph draws, told by its whole outline in a 24-unit box: an outline that starts as a suit's and then
// draws less (or nothing) is none of them. A glyph is drawn only as an SVG element with an SVG path in
// it; an element of another kind, or another box, draws nothing or something else.
const OUTLINE = {
  s: 'M12 2C9.2 6.6 4.5 9.3 4.5 13.2 4.5 15.6 6.3 17.2 8.4 17.2 9.6 17.2 10.6 16.7 11.3 15.9 11.1 17.8 10.3 19.3 8.9 20.3L8.9 21.5 15.1 21.5 15.1 20.3C13.7 19.3 12.9 17.8 12.7 15.9 13.4 16.7 14.4 17.2 15.6 17.2 17.7 17.2 19.5 15.6 19.5 13.2 19.5 9.3 14.8 6.6 12 2Z',
  h: 'M12 21.1 10.55 19.78C5.4 15.11 2 12.03 2 8.25 2 5.17 4.42 2.75 7.5 2.75 9.24 2.75 10.91 3.56 12 4.84 13.09 3.56 14.76 2.75 16.5 2.75 19.58 2.75 22 5.17 22 8.25 22 12.03 18.6 15.11 13.45 19.78L12 21.1Z',
  d: 'M12 2.2 19.2 12 12 21.8 4.8 12Z',
  c: 'M12 2.5C10 2.5 8.4 4.1 8.4 6.1 8.4 6.9 8.7 7.7 9.2 8.3 8.8 8.2 8.5 8.1 8.1 8.1 6.1 8.1 4.5 9.7 4.5 11.7 4.5 13.7 6.1 15.3 8.1 15.3 9.4 15.3 10.5 14.7 11.2 13.7 11 16 10.2 18.9 8.9 20.3L8.9 21.5 15.1 21.5 15.1 20.3C13.8 18.9 13 16 12.8 13.7 13.5 14.7 14.6 15.3 15.9 15.3 17.9 15.3 19.5 13.7 19.5 11.7 19.5 9.7 17.9 8.1 15.9 8.1 15.5 8.1 15.2 8.2 14.8 8.3 15.3 7.7 15.6 6.9 15.6 6.1 15.6 4.1 14 2.5 12 2.5Z',
};
const SVG = 'http://www.w3.org/2000/svg', BOX = '0 0 24 24';
const glyphOf = (svg) => {
  const path = [...svg.children].find(({ localName }) => localName === 'path'), d = String(path?.getAttribute('d'));
  if (svg.namespaceURI !== SVG || path?.namespaceURI !== SVG || svg.getAttribute('viewBox') !== BOX) {
    return `not drawn (${svg.namespaceURI} ${path?.namespaceURI} ${svg.getAttribute('viewBox')})`;
  }
  return Object.keys(OUTLINE).find((suit) => d === OUTLINE[suit]) ?? `unknown ${d}`;
};
const cardsIn = (root) => named(root, '.card').map((node) => {
  if (node.classList.contains('card--slot')) return 'slot';
  if (node.classList.contains('card--back')) return 'back';
  const suit = ['s', 'h', 'd', 'c'].filter((key) => node.classList.contains(`suit-${key}`)).join('');
  const glyphs = [...node.children].filter((child) => child.localName === 'svg')
    .map((child) => `${child.getAttribute('class')}:${glyphOf(child)}`).join(',');
  return `${node.getAttribute('aria-label')} | ${textOf(node.querySelector('.card-rank') ?? { textContent: '' })} ${suit}${node.classList.contains('is-red') ? ' red' : ''} ${glyphs}`;
});
const faceOf = (code) => `${cardName(code)} | ${RANK(code)} ${code[1]}${'hd'.includes(code[1]) ? ' red' : ''} card-suit:${code[1]},card-pip:${code[1]}`;

function assertBoard(page, board, where) {
  assert.deepEqual(cardsIn(page.$('board')), [...board.map(faceOf), ...Array(5 - board.length).fill('slot')], `${where}: the board`);
}
function assertPots({ page, unit }, view, where) {
  const box = page.$('pots'), [, bb] = view.blinds, total = view.pots.reduce((sum, { amount }) => sum + amount, 0);
  assert.equal(box.hidden, false);
  assert.deepEqual([textOf(box.querySelector('.pot-label')), textOf(box.querySelector('.pot-amount'))], [view.handInProgress ? '팟' : '팟 합계', both(total, bb, unit).join('')], `${where}: the pot`);
  const rows = box.querySelector('.pot-detail');
  const expected = !view.handInProgress && view.pots.length > 1 ? view.pots.map(({ amount }, i) => `${i ? `사이드 ${i}` : '메인'} · ${line(amount, bb, unit)}`) : null;
  assert.deepEqual(rows && named(rows, 'div').map(textOf), expected, `${where}: the side pots`);
  if (!expected) return;
  // A disclosure the host opens: its summary says what it holds, and the rows show only while it is open.
  const summary = [...rows.children].find(({ localName }) => localName === 'summary'), shown = () => named(rows, 'div').map(({ rendered }) => rendered);
  assert.deepEqual([rows.localName, summary && textOf(summary), rows.open, shown()], ['details', '정산 팟 상세', false, expected.map(() => false)], `${where}: the side pots, shut`);
  page.press(summary);
  assert.deepEqual([rows.open, shown()], [true, expected.map(() => true)], `${where}: the side pots, open`);
  // Open, it stays open, its summary in focus, when another tab shows the table in the other unit and back.
  for (const shownIn of [unit === 'bb' ? 'chips' : 'bb', unit]) {
    page.store('holdem.display-unit.v1', shownIn);
    const now = box.querySelector('.pot-detail'), focus = now && [...now.children].find(({ localName }) => localName === 'summary');
    assert.deepEqual([now?.open, named(now, 'div').map((row) => [row.rendered, textOf(row)]), page.focused() === focus],
      [true, view.pots.map(({ amount }, i) => [true, `${i ? `사이드 ${i}` : '메인'} · ${line(amount, bb, shownIn)}`]), true], `${where}: the side pots, open, in ${shownIn}`);
  }
  const again = [...box.querySelector('.pot-detail').children].find(({ localName }) => localName === 'summary');
  page.press(again); again.blur();
  assert.deepEqual([box.querySelector('.pot-detail').open, named(box.querySelector('.pot-detail'), 'div').map(({ rendered }) => rendered)], [false, expected.map(() => false)], `${where}: the side pots, shut again`);
}
// Each seat from the host's on, clockwise: who, what is left, the one status line, the position, the chips in
// front and the cards.
function seatsExpected({ unit }, view, log) {
  const [, bb] = view.blinds, { seats } = view, from = seats.findIndex(({ playerId }) => playerId === HOST_ID);
  const live = seats.filter(({ out }) => !out), dealer = live.findIndex(({ isButton }) => isButton), acted = lastActionsOf(log);
  // The button, then the two blinds, among the seats still in; heads-up the button posts the small blind.
  const positions = !view.handInProgress ? {} : Object.fromEntries((live.length === 2 ? ['D/SB', 'BB'] : ['D', 'SB', 'BB']).map((word, i) => [live[(dealer + i) % live.length].playerId, word]));
  const showdown = log.slice(log.findLastIndex(({ type }) => type === 'hand_start')).find(({ type }) => type === 'showdown');
  return seats.map((_, i) => {
    const at = (from + i) % seats.length, seat = seats[at], host = seat.playerId === HOST_ID, playing = view.handInProgress;
    const allIn = playing && seat.allIn, turn = playing && view.toAct === seat.playerId, action = acted[seat.playerId];
    const reveal = showdown?.reveals.find(({ playerId }) => playerId === seat.playerId);
    const did = action ? `, 마지막 액션 ${action.word}${action.amount === null ? '' : ` ${line(action.amount, bb, unit)}`}` : '';
    const word = seat.out ? '탈락' : allIn ? '올인' : seat.folded ? '폴드' : turn ? (host ? '내 차례' : '행동 중') : '플레이 중';
    return {
      // What a screen reader says of the seat's button: the same facts as the plate, with the chips in both units.
      said: `${seat.name}, ${positions[seat.playerId] ?? ''}, ${word}, 스택 ${line(seat.stack, bb, unit)}, 이번 스트리트 베팅 ${line(seat.bet, bb, unit)}. 좌석 상세${did}`,
      name: host ? '나' : seat.name,
      // A seat that is out keeps its place, its name and the word for it.
      stack: seat.out ? '' : both(seat.stack, bb, unit).join(''),
      status: seat.out ? '탈락' : allIn ? '올인' : seat.folded ? '폴드' : turn ? (host ? '내 차례' : '생각 중 · 0초')
        : action ? `${action.word}${action.amount === null ? '' : ` ${both(action.amount, bb, unit)[0]}`}` : '',
      kind: seat.out ? 'is-out' : allIn ? 'is-allin' : seat.folded ? 'is-fold' : turn ? 'is-turn' : action ? 'plate-action' : '',
      position: positions[seat.playerId] ?? '',
      // The chips in front, twice: the plate's line and the marker by the seat (the page's width shows one of them).
      bet: playing && seat.bet > 0 ? both(seat.bet, bb, unit)[0] : '', plateBet: playing && seat.bet > 0 ? `베팅 ${both(seat.bet, bb, unit)[0]}` : '',
      turn, folded: seat.folded && !seat.out, allIn: allIn && !seat.out, out: Boolean(seat.out),
      cards: host ? view.myCards.map(faceOf) : reveal ? reveal.cards.map(faceOf) : playing && !seat.folded && !seat.out ? ['back', 'back'] : [],
      muck: !host && !reveal && Boolean(showdown?.mucks?.includes(seat.playerId)),
    };
  });
}
// What names a control to a screen reader, as far as the page says it: another element it is labelled by comes first.
const spokenName = (node) => node.getAttribute('aria-labelledby') ?? node.getAttribute('aria-label');
function seatsShown(page) {
  return [...page.$('seats').children].map((node) => {
    const of = (selector) => { const found = node.querySelector(selector); return found ? textOf(found) : ''; };
    return {
      said: spokenName(node.querySelector('.plate')),
      name: of('.plate-name'), stack: of('.plate-stack'), status: of('.plate-status'), kind: ['is-out', 'is-allin', 'is-fold', 'is-turn', 'plate-action'].find((name) => node.querySelector(`.plate-status .${name}`)) ?? '', position: of('.dealer-btn'), bet: of('.bet-amount'), plateBet: of('.seat-bet'),
      turn: node.classList.contains('is-to-act'), folded: node.classList.contains('is-folded'), allIn: node.classList.contains('is-allin'), out: node.classList.contains('is-out'),
      cards: cardsIn(node), muck: named(node, '.seat-cards .plate-tag').some((tag) => textOf(tag) === '머크'),
    };
  });
}
// No card the host must not see is face up anywhere in the page. The event log and the coach's notes are left
// out: they name earlier hands' cards (the log its public events, a note the host's own cards and the board of its
// hand, which `coach` holds to that), and an earlier hand's card may be another seat's again in this one.
function assertNoSecret({ page }, hidden, where) {
  const seen = new Map(named(page.document, '[aria-label]').filter((node) => !node.closest('#log-list') && !node.closest('#coach-list')).map((node) => [node.getAttribute('aria-label'), node]));
  const place = (node) => { const rows = []; for (let at = node; at?.nodeType === 1; at = at.parentNode) rows.push(at.id ? `#${at.id}` : `${at.localName}.${at.className}`); return rows.join(' < '); };
  for (const code of hidden) assert.equal(seen.has(cardName(code)), false, `${where}: the table shows ${code}, another seat's hidden card, at ${seen.has(cardName(code)) && place(seen.get(cardName(code)))}`);
}
// The dock at the host's decision: what it offers, at what amounts, and whether it takes a press.
function assertDock({ page, unit }, view, { open = true, raiseTo = wagerOf(view).opening, armed = false } = {}, where = '') {
  const { $ } = page, { legal, blinds: [, bb] } = view, wager = wagerOf(view), short = legal.minRaiseTo > legal.maxRaiseTo;
  const shown = (id) => $(id).rendered && { text: textOf($(id)), disabled: $(id).disabled };
  const hero = view.seats.find(({ playerId }) => playerId === HOST_ID), pot = view.pots.reduce((sum, { amount }) => sum + amount, 0);
  assert.equal($('action-bar').hidden, false, `${where}: the dock is there`);
  // The unit's control says the unit the amounts are in, wherever it was chosen.
  assert.deepEqual([$('display-unit').value, ...chosenUnit($('display-unit'))], [unit, UNIT_NAME[unit]], `${where}: the unit's control`);
  assert.deepEqual({ fold: shown('btn-fold'), check: shown('btn-check'), call: shown('btn-call'), raise: shown('btn-raise'), allIn: shown('btn-allin-only') }, {
    fold: { text: armed ? '체크 가능 — 다시 누르면 폴드' : '폴드', disabled: !open },
    check: legal.canCheck && { text: '체크', disabled: !open },
    call: !legal.canCheck && { text: label('콜', legal.callAmount, bb, unit), disabled: !open },
    raise: !short && { text: label(wager.word(raiseTo), raiseTo, bb, unit), disabled: !open || !legal.canRaise },
    allIn: short && { text: label('올인', legal.maxRaiseTo, bb, unit), disabled: !open || !legal.canRaise },
  }, `${where}: the dock's buttons`);
  assert.equal(textOf($('action-summary')), `내 스택 ${line(hero.stack, bb, unit)} · 팟 ${line(pot, bb, unit)} · 내 카드 ${view.myCards.map(cardName).join(', ')}`, `${where}: the dock's summary`);
  if (short) { assert.equal($('raise-panel').hidden, true, `${where}: no amount to choose`); return; }
  // A slider the host can drag, a chip a step (the arrows step half a big blind in big blinds by themselves).
  assert.deepEqual([$('raise-slider').localName, $('raise-slider').type, $('raise-slider').step], ['input', 'range', '1'], `${where}: a slider`);
  // And a field that holds what is typed in it as written: an amount in chips is written with commas.
  assert.deepEqual([$('raise-amount').localName, $('raise-amount').type], ['input', 'text'], `${where}: a text field`);
  assert.equal(textOf($('raise-range')), `이번 스트리트 총액 · 최소 ${line(legal.minRaiseTo, bb, unit)} · 최대 ${line(legal.maxRaiseTo, bb, unit)}`, `${where}: the range`);
  assert.deepEqual(['min', 'max', 'value', 'disabled'].map((key) => $('raise-slider')[key]), [String(legal.minRaiseTo), String(legal.maxRaiseTo), String(raiseTo), !open || !legal.canRaise], `${where}: the slider`);
  assert.deepEqual([$('raise-amount').value, $('raise-amount').disabled, textOf($('raise-amount-label')), spokenName($('raise-amount'))],
    [unit === 'bb' ? String(Math.round((raiseTo * 100) / bb) / 100) : won(raiseTo), !open || !legal.canRaise, `총액 (${UNIT_WORD[unit]})`,
      `이번 스트리트 레이즈 총액 직접 입력 (${UNIT_WORD[unit]})`], `${where}: the amount's field`);
  assert.deepEqual([stepButton($('raise-panel'), false).disabled, stepButton($('raise-panel'), true).disabled],
    [!open || !legal.canRaise || raiseTo <= legal.minRaiseTo, !open || !legal.canRaise || raiseTo >= legal.maxRaiseTo], `${where}: the steps`);
  assert.deepEqual(Object.fromEntries(named($('raise-panel'), '[data-preset]').filter((node) => !node.hidden).map((node) => [textOf(node), node.disabled])),
    Object.fromEntries(Object.keys(wager.presets).map((name) => [CAPTION[name], !open || !legal.canRaise])), `${where}: the presets`);
}
// The steps beside the slider, by their signs and their names to a screen reader: the host presses ＋ for more.
const stepButton = (panel, up) => {
  const [sign, name] = up ? ['＋', '금액 늘리기'] : ['−', '금액 줄이기'], shown = named(panel, 'button').filter((node) => !node.hidden && textOf(node) === sign);
  assert.deepEqual(shown.map((node) => node.getAttribute('aria-label')), [name], `one button says ${sign}`);
  return shown[0];
};
// What each preset says on its button. The host presses the button with the words of the size wanted.
const CAPTION = { min: '최소', third: '⅓ 팟', half: '½ 팟', twothird: '⅔ 팟', threequarter: '¾ 팟', pot: '팟', allin: '올인', rfi: '2.5BB', threebet: '8.5BB' };
const presetButton = (panel, name) => {
  const shown = named(panel, '[data-preset]').filter((node) => !node.hidden && textOf(node) === CAPTION[name]);
  assert.equal(shown.length, 1, `one button says ${CAPTION[name]}`);
  return shown[0];
};
// "내 차례 · 콜 1 BB 또는 레이즈"
function promptOf(view, unit) {
  const { legal, blinds: [, bb] } = view, raise = legal.canRaise ? wagerOf(view).word(legal.minRaiseTo) : null;
  if (legal.canCheck) return raise ? `내 차례 · 체크 또는 ${raise}` : '내 차례 · 체크할 수 있습니다';
  return `내 차례 · 콜 ${line(legal.callAmount, bb, unit)}${raise ? ` 또는 ${raise}` : ''}`;
}
function assertTable(table, game, where, { board = table.view.board } = {}) {
  const { page, view, log, unit } = table;
  assertBoard(page, board, where);
  assertPots(table, view, where);
  assert.deepEqual(seatsShown(page), seatsExpected(table, view, log), `${where}: the seats`);
  assertNoSecret(table, game.hidden(log.slice(log.findLastIndex(({ type }) => type === 'hand_start'))), where);
  assert.equal(textOf(page.$('hand-no')), view.handLimit ? `${view.handNo} / ${view.handLimit}` : String(view.handNo));
  if (!view.legal) { assert.equal(page.$('action-bar').hidden, true, `${where}: no dock without a decision of the host's`); return; }
  assertDock(table, view, {}, where);
  // The lobby's browser journey asks for this dock on the decision it resumes to: it must be the table's own.
  assert.deepEqual(Object.fromEntries(Object.keys(dockOf(view.legal)).map((id) => [id, !page.$(id).rendered ? 'hidden' : page.$(id).disabled ? 'disabled' : 'enabled'])), dockOf(view.legal), `${where}: the journey's dock`);
  assert.deepEqual([textOf(page.$('amount-error')), page.$('raise-amount').getAttribute('aria-invalid') === 'true'], ['', false], `${where}: no complaint about an amount`);
  assert.equal(textOf(page.$('action-status')), promptOf(view, unit), `${where}: the status`);
  assert.equal(page.$('action-notice').hidden, true, `${where}: no notice`);
}

// --- The cases ------------------------------------------------------------------------------------------------

// The seats after the button up to the big blind, in the table's order, with one that is out among them: the table's
// position badges count only the seats in play (server/public/seat-format.js blindPositions), so such a view is the
// one where counting the seats that are out would move a badge.
function outBetweenButtonAndBigBlind(seats) {
  const at = seats.findIndex(({ isButton, out }) => isButton && !out), live = seats.filter(({ out }) => !out).length;
  if (at < 0 || live < 2) return false;
  for (let k = 1, blinds = live === 2 ? 1 : 2; blinds > 0; k += 1) {
    const seat = seats[(at + k) % seats.length];
    if (seat.out) return true;
    blinds -= 1;
  }
  return false;
}

// What the games of a run met, so that a change that thins them out is seen.
const met = new Set();
function note(view, events) {
  if (view.legal) met.add(view.legal.canCheck ? 'a check' : 'a call').add(`a decision on the ${view.street}`);
  if (view.legal && !view.legal.canRaise) met.add(view.legal.minRaiseTo > view.legal.maxRaiseTo ? 'an all-in the host cannot raise over' : 'no raise to make though the host has the chips for one');
  if (view.legal && view.legal.minRaiseTo > view.legal.maxRaiseTo && view.legal.canRaise) met.add('a raise answered all-in only');
  if (!view.handInProgress && view.pots.length > 1) met.add('a side pot');
  if (runoutOf(events)) met.add('a board run out');
  if (events.some(({ type }) => type === 'showdown')) met.add('a showdown');
  if (view.seats.some(({ stack }) => (stack * 100) % view.blinds[1])) met.add('an amount of big blinds that two decimals do not hold');
  if (view.seats.some(({ out }) => out)) met.add('a seat that is out');
  if (view.handInProgress && view.street && outBetweenButtonAndBigBlind(view.seats)) met.add('a seat that is out between the button and the big blind');
  if (view.handInProgress && view.seats.filter(({ out }) => !out).length === 2) met.add('two seats in play');
}
// The host's choice at a decision, and the buttons that make it.
function choose(table, game) {
  const { page: { $ }, view } = table, { legal } = view, at = game.draw();
  if (legal.canRaise && at > 0.6) {
    if (legal.minRaiseTo > legal.maxRaiseTo) return { action: 'raise', amount: legal.maxRaiseTo, press: ['btn-allin-only'] };
    const names = Object.keys(wagerOf(view).presets), name = at > 0.96 ? 'allin' : names[Math.floor(game.draw() * names.length)];
    return { action: 'raise', amount: wagerOf(view).presets[name], press: [presetButton($('raise-panel'), name), 'btn-raise'] };
  }
  if (legal.canCheck) return { action: 'check', press: ['btn-check'] };
  return at > 0.08 ? { action: 'call', press: ['btn-call'] } : { action: 'fold', press: ['btn-fold'] };
}
// Plays `hands` hands through the page, or until `done`; `look` sees the table at each view before the host acts.
async function play({ seed, button, stream, hands = Infinity, unit, mode, startStack, aiCount, look = () => {}, pick = choose, done = () => false, coached = false }) {
  const game = newGame({ seed, button, stream, mode, startStack, aiCount }), table = await openTable({ game, unit });
  try {
    const view = () => viewFor(game.state, HOST_ID);
    let events = game.deal(), loaded = false;
    for (let hand = 1; hand <= hands;) {
      const hold = await table.publish(view(), events);
      if (!loaded) { await table.load(); loaded = true; }
      const where = `seed ${seed}, button ${button}, revision ${table.revision}`;
      note(table.view, events);
      // A hand that ran out is laid out street by street, by the server's clock, then the whole table stands.
      for (let street = 0, streets = hold?.runoutStreets ?? 0; streets && street <= streets; street += 1) {
        for (const after of street === streets ? [LOOK_MS] : street ? [LOOK_MS, SETTLE_MS] : [SETTLE_MS]) {
          await table.until(Date.parse(hold.startAt) + street * hold.runoutStepMs + after);
          if (street === streets) break;
          const shown = table.view.board.length - (streets - street === 3 ? 5 : streets - street);
          assertBoard(table.page, table.view.board.slice(0, shown), `${where}, the board before street ${street + 1} of ${streets} run out, ${after} ms after its time`);
        }
      }
      assertTable(table, game, where);
      await look(table, game, where);
      if (done()) break;
      if (table.view.legal) {
        const { action, amount, press } = pick(table, game), { decisionId } = table.view.legal;
        for (const target of press) table.page.press(typeof target === 'string' ? table.page.$(target) : target);
        await settle();
        const { requestId, note: memo, ...sent } = table.posts.at(-1);
        assert.deepEqual(sent, { decisionId, action, ...(amount === undefined ? {} : { amount }) }, `${where}: the page sends what its button says, in chips`);
        assert.deepEqual([typeof requestId, memo], ['string', '']);
        const taken = table.taken();
        assert.deepEqual([taken?.decisionId, taken?.action, taken?.amount], [decisionId, action, amount], `${where}: the loop gets the host's action`);
        events = game.act(HOST_ID, taken.action, taken.amount);
      } else if (table.view.handInProgress) events = game.policy();
      else {
        // The coach's note of the hand just settled, before anything of the host's has made the page read a
        // snapshot again: the hand's replay is what the settling frame brought.
        if (coached) await table.coach(table.view.handNo);
        if (hold) await table.until(Date.parse(hold.until) + SETTLE_MS);
        hand += 1;
        if (game.state.gameOver) break;
        if (hand <= hands) events = game.deal();
      }
    }
  } finally { table.close(); }
}

const GAMES = [
  { seed: 5, button: 3, unit: 'bb', hands: 8 }, { seed: 9, button: 1, unit: 'chips', hands: 8 },
  { seed: 14, button: 0, unit: 'bb', hands: 8, startStack: 1500 }, { seed: 23, button: 5, unit: 'chips', hands: 8, startStack: 2000 },
  { seed: 31, button: 2, unit: 'bb', hands: 14, mode: 'tournament', startStack: 1000 }, { seed: 4, button: 4, unit: 'chips', hands: 14, mode: 'tournament', startStack: 1000 },
  { seed: 1, button: 0, unit: 'bb', hands: 14, mode: 'tournament', startStack: 1000 },
  { seed: 33, button: 0, unit: 'bb', hands: 8, startStack: 3000, aiCount: 1 }];
for (const game of GAMES) {
  const { seed, button, unit, mode = 'cash-training', startStack = 5000, aiCount = 5 } = game;
  test(`#397 the table shows each view of a game played through it: ${mode}, ${aiCount + 1} seats, ${startStack} chips, seed ${seed}, the button on seat ${button}, in ${unit === 'bb' ? 'big blinds' : 'chips'}`,
    { timeout: 240_000 }, () => play({ ...game, coached: true }));
}
test('#397 the games above meet each kind of view', () => {
  assert.deepEqual([...met].sort(), ['a board run out', 'a call', 'a check', 'a decision on the flop', 'a decision on the preflop', 'a decision on the river', 'a decision on the turn',
    'a raise answered all-in only', 'a seat that is out', 'a seat that is out between the button and the big blind', 'a showdown', 'a side pot', 'an all-in the host cannot raise over', 'an amount of big blinds that two decimals do not hold', 'no raise to make though the host has the chips for one', 'two seats in play'].sort());
});

// The decisions the lobby's policy brings the host to, whatever the games above met. The table is held to the
// loop's sweep, the decisions of the lobby's cash game as the loop plays it (`loopDecisions`, with this file's
// session token); test/table-display-sweeps.test.js plays both sweeps and holds their lists
// (test/helpers/policy-shapes.mjs) to what they find.
// The sampler's shapes the loop's sweep does not meet: the loop meets each with another policy seed.
const MORE_RUNS = [[2, 113, 'catalogue:113:2:1'], [4, 163, 'catalogue:163:4:1']];
// The table shows each shape on both lists: each run of the sweep and those above, in the page.
const shapesShown = new Set();
[...LOOP_RUNS.map(([button, seed]) => [button, seed, `catalogue:${seed}:${button}`]), ...MORE_RUNS].forEach(([button, seed, stream], index) => {
  const shapes = loopDecisions(button, seed, TOKEN, stream).map(tableShape), unit = index % 2 ? 'chips' : 'bb';
  test(`#397 the table shows the decisions ${[...new Set(shapes)].map((shape) => `"${shape}"`).join(' and ')} (seed ${seed}, the button on seat ${button}, stream ${stream}, in ${unit === 'bb' ? 'big blinds' : 'chips'})`, { timeout: 60_000 }, async () => {
    const seen = [];
    await play({ seed, button, stream, unit,
      look: ({ view }) => { if (view.legal) seen.push(tableShape(view)); }, done: () => seen.length === 2, pick: ({ view }) => ({ action: 'fold', press: view.legal.canCheck ? ['btn-fold', 'btn-fold'] : ['btn-fold'] }) });
    assert.deepEqual(seen, shapes);
    for (const shape of seen) shapesShown.add(shape);
  });
});
test('#397 the cases above show each shape on both lists', () => {
  assert.deepEqual([...shapesShown].sort(), [...new Set([...LOOP_SHAPES, ...POLICY_SHAPES.map(([, shape]) => shape)])].sort());
});

// The raise panel at every decision of a game that lets the host raise: each way to choose an amount, what the
// panel then shows, and (with the press that ends the decision) what is sent.
const HALF = (value, bb, { minRaiseTo, maxRaiseTo }) => (value <= minRaiseTo ? minRaiseTo : value >= maxRaiseTo ? maxRaiseTo : clamp(Math.round(value / (bb / 2)) * (bb / 2), { minRaiseTo, maxRaiseTo }));
for (const unit of ['bb', 'chips']) {
  test(`#397 the raise panel: each way to choose an amount, in ${unit === 'bb' ? 'big blinds' : 'chips'}`, { timeout: 240_000 }, async () => {
    let decisions = 0, typed = null, left = false, leftOver = 0;
    const coached = new Set();
    await play({ seed: 41, button: 3, unit, hands: 8,
      async look(table, game, where) {
        typed = null; left = false;
        const { page, view } = table, { $ } = page, { legal } = view ?? {};
        if (!legal?.canRaise || legal.minRaiseTo > legal.maxRaiseTo) return;
        decisions += 1;
        const [, bb] = view.blinds, half = bb / 2, { presets } = wagerOf(view), step = unit === 'bb' ? half : bb;
        const shows = (raiseTo, how) => {
          assertDock(table, view, { raiseTo }, `${where}, ${how}`);
          assert.equal(textOf($('amount-error')), '', `${where}, ${how}: no complaint`);
        };
        const button = (name) => presetButton($('raise-panel'), name);
        for (const [name, amount] of Object.entries(presets)) { page.press(button(name)); shows(amount, `the preset ${name}`); }
        // The slider, dragged: on half big blinds in big blinds, on the chip in chips, its ends exact.
        const { minRaiseTo: least, maxRaiseTo: most } = legal, middle = Math.floor((least + most) / 2) + 7;
        for (const at of [least, least + 7, middle, most - 3, most]) {
          page.set($('raise-slider'), String(at));
          shows(unit === 'bb' ? HALF(Math.min(at, most), bb, legal) : Math.min(at, most), `the slider at ${at}`);
        }
        // The buttons beside it: the next half big blind, or one big blind more or less in chips.
        page.press(button('half'));
        let at = presets.half;
        for (const up of [true, true, false, false, false]) {
          if (stepButton($('raise-panel'), up).disabled) continue;
          page.press(stepButton($('raise-panel'), up));
          at = clamp(unit === 'bb' ? (up ? Math.floor(at / half) + 1 : Math.ceil(at / half) - 1) * half : at + (up ? step : -step), legal);
          shows(at, `${up ? 'one step up' : 'one step down'}`);
        }
        // The arrows on the slider: the same half steps in big blinds, the page taking the key from the slider; in
        // chips the slider moves a chip by itself, the page letting the key through.
        for (const [key, up] of [['ArrowRight', true], ['ArrowLeft', false]]) {
          const through = page.key($('raise-slider'), key);
          at = unit === 'bb' ? clamp((up ? Math.floor(at / half) + 1 : Math.ceil(at / half) - 1) * half, legal) : clamp(at + (up ? 1 : -1), legal);
          assert.equal(through, unit !== 'bb', `${where}, ${key} on the slider: the page ${unit === 'bb' ? 'takes' : 'lets through'} the key`);
          shows(at, `${key} on the slider`);
        }
        // A number typed in the unit shown: taken as it is typed, and one big blind up or down with the arrows.
        const write = (chips) => (unit === 'bb' ? String(chips / bb) : won(chips));
        const whole = clamp(least + bb, legal);
        page.keys($('raise-amount'), write(whole), { each: (value, so) => assert.equal(value, so, `${where}: the field keeps what has been typed`) });
        shows(whole, 'a typed amount');
        page.key($('raise-amount'), 'ArrowUp'); at = clamp(whole + bb, legal);
        $('raise-amount').blur(); shows(at, 'ArrowUp in the field');
        // Text that is no amount: the panel says so, keeps the last amount, and the button sends nothing.
        const sent = table.posts.length, complaint = unit === 'bb' ? 'BB 숫자(소수 둘째 자리까지)와 합법 범위를 확인해 주세요.' : '칩 정수와 합법 범위를 확인해 주세요.';
        page.type($('raise-amount'), '12x');
        assert.deepEqual([textOf($('amount-error')), $('raise-amount').getAttribute('aria-invalid')], [complaint, 'true'], `${where}: text that is no amount`);
        page.press($('btn-raise')); await settle();
        assert.deepEqual([table.posts.length, textOf($('amount-error')), $('raise-amount').value], [sent, complaint, '12x'], `${where}: and it is not sent`);
        // An amount past the stack: brought to the most there is, and sent only after the host has seen that. The
        // text that was no amount is not selected for the host when the field takes the focus: the host selects it.
        page.type($('raise-amount'), write(most + 10 * bb), { all: true });
        assert.equal(textOf($('amount-error')), complaint);
        $('raise-amount').blur();
        assertDock(table, view, { raiseTo: most }, `${where}, an amount past the stack`);
        assert.equal(textOf($('amount-error')), '합법 범위로 보정했습니다. 레이즈를 눌러 금액을 확인해 주세요.', `${where}: corrected`);
        page.press($('btn-raise')); await settle();
        assert.deepEqual([table.posts.length, textOf($('amount-error'))], [sent, `보정된 금액(${line(most, bb, unit)})을 확인했습니다. 레이즈를 다시 눌러 제출하세요.`], `${where}: the first press only confirms it`);
        // Another choice drops the correction. A note of the coach's repaints the table on the same decision: the
        // amount chosen stays.
        page.press(button('pot')); shows(presets.pot, 'the pot after a correction');
        if (view.handNo > 1 && !coached.has(view.handNo - 1)) {
          coached.add(view.handNo - 1);
          await table.coach(view.handNo - 1);
          shows(presets.pot, 'a coach note on the same decision');
        }
        if (game.draw() < 0.5) { page.press(button('min')); shows(least, 'the least again'); }
        // What this decision ends with: an amount typed, the preset `choose` presses, or a check or call with text
        // that is no amount left in the field, which the next decision must not keep.
        const end = game.draw();
        if (end < 0.3) { typed = clamp(least + bb, legal); page.keys($('raise-amount'), write(typed)); }
        else if (end < 0.6) { left = true; page.type($('raise-amount'), '12x'); }
      },
      pick(table, game) {
        if (typed !== null) return { action: 'raise', amount: typed, press: ['btn-raise'] };
        if (!left) return choose(table, game);
        leftOver += 1;
        return table.view.legal.canCheck ? { action: 'check', press: ['btn-check'] } : { action: 'call', press: ['btn-call'] };
      },
    });
    assert.ok(decisions >= 8 && leftOver >= 2, `the panel was tried at ${decisions} decisions, ${leftOver} of them left with no amount in the field`);
  });
}

// A host types an amount a key at a time, and each key is an input event of its own: the field is not rewritten
// between two of them, or the last digit of 2.06 lands after the "2" the rewrite left and reads as 26.
for (const how of ['keys', 'type']) {
  test(`#479 an amount of big blinds with two decimals is sent as ${how === 'keys' ? 'typed a key at a time' : 'pasted whole'}`, { timeout: 240_000 }, async () => {
    const game = newGame({ seed: 71, button: 2 }), table = await openTable({ game, unit: 'bb' }), { page } = table, { $ } = page;
    try {
      await toNextDecision(table, game, game.deal());
      await table.load();
      const { legal, blinds: [, bb] } = table.view, chips = 103;
      assert.ok(bb === 50 && legal.canRaise && legal.minRaiseTo <= chips && chips <= legal.maxRaiseTo, `2.06 BB is a legal raise here: ${JSON.stringify(legal)}`);
      if (how === 'keys') page.keys($('raise-amount'), '2.06', { all: true, each: (value, so) => assert.equal(value, so, 'the field keeps what has been typed') });
      else page.type($('raise-amount'), '2.06', { all: true });
      assertDock(table, table.view, { raiseTo: chips });
      const sent = table.posts.length;
      page.press($('btn-raise')); await settle();
      assert.deepEqual([table.posts.length, table.posts.at(-1).action, table.posts.at(-1).amount], [sent + 1, 'raise', chips]);
    } finally { table.close(); }
  });
}

// A host types chips without the separators the table writes: past a thousand, a field written back between two keys
// would put the next digit after a separator. The same amount pasted as the table writes it has one.
for (const [how, entered] of [['typed a key at a time with no separators', '1250'], ['pasted whole with its separator', '1,250']]) {
  test(`#479 an amount of chips past a thousand, ${how}, is kept and sent`, { timeout: 240_000 }, async () => {
    const game = newGame({ seed: 71, button: 2 }), table = await openTable({ game, unit: 'chips' }), { page } = table, { $ } = page;
    try {
      await toNextDecision(table, game, game.deal());
      await table.load();
      const { legal } = table.view, chips = 1250;
      assert.ok(legal.canRaise && legal.minRaiseTo <= chips && chips <= legal.maxRaiseTo, `${chips} chips is a legal raise here: ${JSON.stringify(legal)}`);
      if (entered.includes(',')) page.type($('raise-amount'), entered, { all: true });
      else page.keys($('raise-amount'), entered, { all: true, each: (value, so) => assert.equal(value, so, 'the field keeps what has been typed') });
      // Left, the field is written as the table writes amounts.
      $('raise-amount').blur();
      assertDock(table, table.view, { raiseTo: chips });
      const sent = table.posts.length;
      page.press($('btn-raise')); await settle();
      assert.deepEqual([table.posts.length, table.posts.at(-1).action, table.posts.at(-1).amount], [sent + 1, 'raise', chips]);
    } finally { table.close(); }
  });
}

test('#397 while an action is on its way and until the next decision, the dock keeps its words and takes no press', { timeout: 240_000 }, async () => {
  const seen = new Set();
  let turns = 0;
  await play({ seed: 14, button: 3, unit: 'bb', hands: 8,
    async look(table, game, where) {
      const { page, view } = table, { $ } = page;
      if (!view.legal) return;
      const { legal, legal: { decisionId } } = view, before = table.posts.length;
      // Every fourth decision is folded, whatever it is; the others as in the games above.
      turns += 1;
      const { action, amount, press } = turns % 4 === 0 ? { action: 'fold', press: ['btn-fold'] } : choose(table, game);
      // The first press of fold where a check is free only arms it: the second folds, and a check leaves it armed.
      const armed = legal.canCheck && ['check', 'fold'].includes(action);
      if (armed) {
        page.press($('btn-fold')); await settle();
        assert.equal(table.posts.length, before, `${where}: nothing is sent`);
        assertDock(table, view, { armed: true }, `${where}, an armed fold`);
      }
      const go = table.hold();
      for (const target of press) page.press(typeof target === 'string' ? $(target) : target);
      await settle();
      const raiseTo = amount ?? wagerOf(view).opening;
      const locked = (status, reconcile) => {
        // The fold that went out is an ordinary one again; one left armed keeps its words.
        assertDock(table, view, { open: false, raiseTo, armed: armed && action !== 'fold' }, `${where}, ${status}`);
        assert.deepEqual([textOf($('action-status')), $('action-reconcile').hidden, $('action-retry').hidden, $('action-notice').hidden], [status, reconcile, true, true], `${where}: the status`);
        for (const id of ['btn-fold', 'btn-check', 'btn-call', 'btn-raise', 'btn-allin-only']) $(id).click();
        assert.equal(table.posts.length, before + 1, `${where}: a press sends nothing more`);
      };
      locked('액션을 보내는 중…', true);
      await go();
      // The loop's wait takes it as the relay accepts it, and the page's read finds it delivered.
      locked('접수된 액션을 처리하는 중입니다. 다시 누르지 않아도 됩니다.', false);
      assert.equal(table.posts.at(-1).decisionId, decisionId);
      seen.add(`${action}${armed ? ' with the fold armed' : ''}`);
      if (legal.minRaiseTo > legal.maxRaiseTo) seen.add('an all-in the host cannot raise over');
    },
    // The decision is made: `play` goes on from the action the loop took.
    pick: (table) => { const { action, amount } = table.posts.at(-1); return { action, amount, press: [] }; },
  });
  assert.deepEqual([...seen].sort(), ['an all-in the host cannot raise over', 'call', 'check with the fold armed', 'fold', 'fold with the fold armed', 'raise'].sort());
});

test('#397 the table shows the same decision in the other unit when the host picks it, the amount kept', { timeout: 240_000 }, async () => {
  let switched = 0;
  await play({ seed: 47, button: 1, unit: 'bb', hands: 6,
    async look(table, game, where) {
      const { page, view } = table;
      const raise = view.legal?.canRaise && view.legal.minRaiseTo <= view.legal.maxRaiseTo, raiseTo = raise ? wagerOf(view).presets.pot : undefined;
      if (raise) page.press(named(page.$('raise-panel'), '[data-preset]').find((node) => node.dataset.preset === 'pot'));
      for (const next of [table.unit === 'bb' ? 'chips' : 'bb', table.unit]) {
        await table.showIn(next);
        assertPots(table, view, where);
        assert.deepEqual(seatsShown(page), seatsExpected(table, view, table.log), `${where}: the seats in ${next}`);
        if (view.legal) assertDock(table, view, raise ? { raiseTo } : {}, `${where}, in ${next}`);
        switched += 1;
      }
      if (!raise) return;
      // The same choice made in another tab, the field in use here: the amount and its text follow the unit.
      page.$('raise-amount').focus();
      for (const next of [table.unit === 'bb' ? 'chips' : 'bb', table.unit]) {
        await table.showInFromAnotherTab(next);
        assert.equal(page.focused(), page.$('raise-amount'), `${where}: the field keeps the focus`);
        assertDock(table, view, { raiseTo }, `${where}, in ${next}, picked in another tab`);
      }
      page.$('raise-amount').blur();
    } });
  assert.ok(switched > 20);
});

test("#479 the relay oracle waits by its own clock while a page's stands in for the global one", () => {
  const held = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  // The stand-in moves on at every read, so a wait that does read it still ends. Only the oracle's own reads are counted:
  // its fixtures time what they make too.
  let ticks = 0, read = 0;
  const now = () => { if (new Error().stack.split('\n')[2].includes('relay-oracle.mjs')) read += 1; return ticks++; };
  Object.defineProperty(globalThis, 'performance', { value: { now }, configurable: true, writable: true });
  try {
    const oracle = createRelayOracle({ token: 'session-token-479', label: 'table start', startTimeoutMs: 50, fault: { stall: 'start' } });
    assert.throws(() => oracle.output(oracle.root), /did not start/);
    assert.equal(read, 0, "no wait of the oracle's reads the page's clock");
  } finally { Object.defineProperty(globalThis, 'performance', held); }
});

test('#479 a change of unit repaints the turn notice in the new unit, and no other status', { timeout: 240_000 }, async () => {
  const game = newGame({ seed: 71, button: 2 }), table = await openTable({ game, unit: 'bb' }), { page } = table, { $ } = page;
  const status = () => textOf($('action-status')), field = () => $('raise-amount');
  try {
    await toNextDecision(table, game, game.deal());
    await table.load();
    const { legal } = table.view;
    assert.ok(legal.callAmount > 0 && legal.canRaise, 'a notice with an amount in it, and a field to type in');
    assert.equal(status(), promptOf(table.view, 'bb'));
    await table.showIn('chips');
    assert.equal(status(), promptOf(table.view, 'chips'));
    await table.showInFromAnotherTab('bb');
    assert.equal(status(), promptOf(table.view, 'bb'));
    // Text the host has left in the raise field, which is no amount, stays; the notice follows the unit all the same.
    page.type(field(), 'abc'); await settle();
    await table.showIn('chips');
    assert.deepEqual([field().value, status()], ['abc', promptOf(table.view, 'chips')]);
    // While an action is on its way, and once it is taken, the line says that and keeps saying it.
    const go = table.hold();
    page.press($('btn-call')); await settle();
    const sending = status();
    assert.equal(sending, '액션을 보내는 중…');
    await table.showIn('bb');
    assert.equal(status(), sending);
    await go();
    const taken = status();
    assert.notEqual(taken, promptOf(table.view, 'chips'));
    await table.showIn('chips');
    assert.equal(status(), taken);
    // Nor once the turn has gone to another seat.
    const events = game.act(HOST_ID, 'call');
    await table.publish(viewFor(game.state, HOST_ID), events);
    assert.ok(!table.view.legal, 'another seat is to act');
    const waiting = status();
    assert.equal(waiting, '다른 플레이어의 차례를 기다리고 있습니다.');
    await table.showInFromAnotherTab('bb');
    assert.equal(status(), waiting);
  } finally { table.close(); }
});

// The phone's raise sheet covers the dock and repeats the status and the notice at its top: a turn notice repeated
// there with a notice beside it is written again with the status line. The function alone, in a VM.
test('#479 a change of unit rewrites the turn notice where the raise sheet repeats it, and leaves the notice beside it', () => {
  const app = fs.readFileSync(new URL('../server/public/app.js', import.meta.url), 'utf8');
  const from = app.indexOf('function changeUnit(unit){'), to = app.indexOf('\n}\n', from);
  assert.ok(from > 0 && to > from);
  const status = { textContent: '내 차례 · bb' };
  const sheet = vm.runInNewContext(`let displayUnit='bb', sheetStatusText='내 차례 · bb · 알림', painted=0;
    const ui={view:{}}, turnPrompt=()=>'내 차례 · '+displayUnit, $=()=>status, paintSheetStatus=()=>{painted+=1;};
    ${app.slice(from, to + 2)}
    changeUnit('chips'); JSON.stringify([sheetStatusText, painted])`, { status });
  assert.deepEqual([status.textContent, ...JSON.parse(sheet)], ['내 차례 · chips', '내 차례 · chips · 알림', 1]);
  // A notice with no amount in it, or the unit already chosen: the live region is not written again.
  let writes = 0;
  const silent = { get textContent() { return '내 차례 · 체크'; }, set textContent(value) { writes += 1; } };
  vm.runInNewContext(`let displayUnit='bb', sheetStatusText='';
    const ui={view:{}}, turnPrompt=()=>'내 차례 · 체크', $=()=>status, paintSheetStatus=()=>{};
    ${app.slice(from, to + 2)}
    changeUnit('chips'); changeUnit('chips');`, { status: silent });
  assert.equal(writes, 0);
});

// --- A decision that closed elsewhere ----------------------------------------------------------------------

// The host's next open decision, with nothing on the way shown to the page but what `publish` does.
async function toNextDecision(table, game, events) {
  for (;;) {
    await table.publish(viewFor(game.state, HOST_ID), events);
    if (table.view.legal) return;
    events = table.view.handInProgress ? game.policy() : game.deal();
  }
}
test('#397 a decision another page has played takes no press here, whichever button was pressed first, until the next one opens', { timeout: 240_000 }, async () => {
  const first = new Set(), game = newGame({ seed: 61, button: 2 }), table = await openTable({ game, unit: 'bb' }), { page } = table, { $ } = page;
  try {
    await toNextDecision(table, game, game.deal());
    await table.load();
    const buttons = () => ['btn-fold', 'btn-check', 'btn-call', 'btn-raise', 'btn-allin-only'].filter((id) => $(id).rendered && !$(id).disabled);
    for (let turn = 0; turn < 24 && first.size < 4; turn += 1) {
      const closed = table.view, where = `revision ${table.revision}`, sent = table.posts.length;
      assertDock(table, closed, {}, where);
      table.lag();
      const played = closed.legal.canCheck ? 'check' : 'call';
      await table.playElsewhere(played);
      const next = game.act(HOST_ID, played);
      await toNextDecision(table, game, next);
      const opened = table.view;
      // The page still shows the old decision. What it sends of it meets a relay on the next one.
      const id = buttons().find((name) => !first.has(name)) ?? 'btn-fold', armed = id === 'btn-fold' && closed.legal.canCheck;
      first.add(id);
      page.press($(id)); if (armed) page.press($(id));
      await settle();
      const closedDock = (words) => {
        assert.deepEqual([$('action-notice').hidden, textOf($('action-notice'))], [false, '차례가 바뀌었습니다. 현재 화면을 확인하세요.'], `${where}, ${words}: the notice`);
        assertDock(table, closed, {}, `${where}, ${words}`);
        assert.equal(table.posts.length, sent + 1, `${where}, ${words}: one request in all`);
      };
      closedDock(`refused on ${id}`);
      // Every button it has, pressed again: nothing goes out, and the notice stays.
      for (const name of buttons()) {
        page.press($(name)); await settle();
        if (name === 'btn-fold' && closed.legal.canCheck) { page.press($(name)); await settle(); }
        closedDock(`then ${name}`);
      }
      // Then the relay's records, one at a time. The first is the 'hint-clear' it wrote when it took the other
      // page's action: the page reads again, and is on the next decision at once, without the notice. The frames
      // between the two come after that read and take nothing back.
      for (let record = await table.catchUp(), n = 0; record !== null; record = await table.catchUp(), n += 1) {
        assert.equal(/^event: hint-clear\n/.test(record), n === 0, `${where}: record ${n}`);
        assertDock(table, opened, {}, `${where}, the next decision after record ${n}`);
        assertBoard(page, opened.board, `${where}, after record ${n}`);
        assert.deepEqual([$('action-notice').hidden, textOf($('action-status'))], [true, promptOf(opened, 'bb')], `${where}, after record ${n}: the notice and the status`);
      }
    }
    assert.deepEqual([...first].sort(), ['btn-call', 'btn-check', 'btn-fold', 'btn-raise']);
    // And that one takes a press.
    const sent = table.posts.length;
    page.press($(table.view.legal.canCheck ? 'btn-check' : 'btn-call')); await settle();
    assert.deepEqual([table.posts.length, table.posts.at(-1).decisionId], [sent + 1, table.view.legal.decisionId]);
  } finally { table.close(); }
});

// --- The lobby's header ------------------------------------------------------------------------------------

// The lobby around the table's frame: its own bridge and header painter (server/public/lobby.js :42-46,
// paintContext), and the messages between the two windows, each in a later task as a browser's are.
function lobbyAround() {
  const origin = new URL(URL_OF_PAGE).origin, heard = new Set(), header = { node: null };
  let child = null;
  const lobby = { location: { origin }, addEventListener: (type, fn) => { if (type === 'message') heard.add(fn); }, removeEventListener: (type, fn) => heard.delete(fn),
    postMessage(data, to) { assert.equal(to, origin); const message = structuredClone(data); nextTurn(() => { for (const fn of heard) fn({ origin, source: frame.contentWindow, data: message }); }); } };
  const frame = { contentWindow: { postMessage(data, to) { assert.equal(to, origin); const message = structuredClone(data); nextTurn(() => child.emit('message', { origin, source: lobby, data: message })); } }, addEventListener() {}, removeEventListener() {} };
  return {
    lobby,
    attach(page) {
      child = page; header.node = page.document.createElement('div');
      createShellBridge({ win: lobby, frame, identity: () => ({ gameId: GAME, gameEpoch: EPOCH }), onContext: (context) => paintShellContext(header.node, context) });
    },
    words: () => [...header.node.children].map(textOf),
  };
}
test('#397 the lobby\'s header says when the table has lost its connection, and no longer once it is back', { timeout: 240_000 }, async () => {
  const { lobby, attach, words } = lobbyAround(), game = newGame({ seed: 71, button: 2 }), table = await openTable({ game, unit: 'bb', parent: lobby }), { page } = table;
  // The table tells the lobby at most four times a second.
  const told = async () => { page.advance(250); await settle(); };
  try {
    // The spacing of those is counted on the page's own clock, not on the machine's.
    const from = performance.now();
    page.advance(100);
    assert.equal(performance.now() - from, 100);
    attach(page);
    await toNextDecision(table, game, game.deal());
    await table.load(); await told();
    const header = (view, ...rest) => {
      const net = view.sessionNet[HOST_ID], [, bb] = view.blinds;
      return [`핸드 ${view.handNo}/20`, '블라인드 25/50', `손익 ${net > 0 ? '+' : net < 0 ? '−' : ''}${inBb(Math.abs(net), bb)}`, ...rest];
    };
    const before = table.view;
    assert.equal(page.document.body.classList.contains('embedded'), true, 'the table leaves its own bar to the lobby');
    assert.deepEqual(words(), header(before));
    await table.drop(); await told();
    assert.deepEqual([textOf(page.$('conn-text')), words()], ['재접속 중… (1번째)', header(before, '연결 재연결 중')]);
    // Meanwhile the game goes on to the next hand: the lobby hears of it from the table, once that is back.
    await table.playElsewhere('fold');
    await toNextDecision(table, game, game.act(HOST_ID, 'fold'));
    assert.notEqual(table.view.handNo, before.handNo);
    await told();
    assert.deepEqual(words(), header(before, '연결 재연결 중'));
    await table.reconnect(); await told();
    assert.deepEqual([textOf(page.$('conn-text')), words()], ['연결됨', header(table.view)]);
    // Connected, the lobby follows the table from hand to hand.
    const { handNo } = table.view;
    while (table.view.handNo === handNo) {
      await table.playElsewhere('fold');
      await toNextDecision(table, game, game.act(HOST_ID, 'fold'));
    }
    await told();
    assert.deepEqual(words(), header(table.view));
    // The host ends the game: the stream ends, and the next one is refused for good.
    table.end(); await table.drop(); await table.reconnect(); await told();
    assert.deepEqual([textOf(page.$('conn-text')), words()], ['게임 종료', header(table.view, '연결 종료')]);
  } finally { table.close(); }
});
