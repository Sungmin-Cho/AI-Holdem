// #445 PR-D: the lab's views, the flop's trainer and a played hand's flop decisions on the lab page, as the user sees them,
// against a scripted study service (test/helpers/lab-page-harness.mjs). A service that says `labViews: 1` is asked for them;
// one that does not (an older study service) is asked for nothing new, and the page is what it was.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ICM_UNIT_KO, LAB_RARE_VIEWS_KO, LAB_VIEWS_MISSED_KO, LAB_VIEWS_READING_KO, LAB_VIEWS_UNREAD_KO, categoryLabel, LAB_EQUITY_NOTE_KO, LAB_EV_NOTE_KO, LAB_FILTER_NOTE_KO, LAB_FLOP_NO_TRAINER_KO, LAB_FLOP_ROW_WAIT_KO, LAB_HISTORY_PRIZE_SHARE_KO, LAB_MINE_CHIP_ONLY_KO, LAB_MINE_CHIP_UNKNOWN_KO, LAB_RANGE_CAVEAT_KO, LAB_READ_AGAIN_KO, PRIZE_UNIT_KO, gradeView, labError } from '../server/drill-public/lab-format.js';
import { ESTIMATE, GAME, PRESETS, open, service, stoppedFlop } from './helpers/lab-page-harness.mjs';
import { treePreset } from '../training/solver/presets.js';

const VIEWS = { ...PRESETS, labViews: 1 };
const EXTRA = { classes: [{ cls: 'AA', value: 1.5 }], categories: { made: [{ id: 'overpair', combos: 6, share: 1, classes: ['AA'] }], draws: [{ id: 'gutshot', combos: 2, share: 0.25, classes: ['AA'] }] },
  detail: [{ value: 1.5, made: 'overpair', draws: [] }] };
const EQUITY = { classes: [{ cls: 'AA', value: 0.8276 }], detail: [0.8276] };
const HAND_EQUITY = 0.7514;
const FLOP_QUESTION = (n) => ({ questionId: `flop-${String(n).repeat(24)}`, side: 0, hand: ['As', 'Ad'], path: [], history: [],
  node: { kind: 'decision', street: 'flop', player: 0, pot: 5.5, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c'], actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 2.75 }] } });
const GRADED = (action) => ({ node: { ...FLOP_QUESTION(1).node, actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 2.75, supported: true }], overall: [0.5, 0.5], classes: [], opponent: [],
  hand: { cards: ['As', 'Ad'], reached: true, reach: 1, freq: [0.25, 0.75], ev: [1, 2] } }, action, comparable: true, reason: null, outside: false, best: 2, bestAction: 1, alternatives: 2,
  gap: action === 1 ? 0 : 1, gapShare: action === 1 ? 0 : 0.18, band: 'clear', frequency: [0.25, 0.75][action] });

/** The scripted service, its node answering the views asked for, its questions a flop's when its solve is. */
function viewsService({ presets = VIEWS, answers = {} } = {}) {
  let dealt = 0;
  return service({ presets, answers: {
    '/api/lab/node': (body, query, svc, base) => {
      const said = base(body, query);
      if (!said.ok) return said;
      // (As the service does: the combos of a class only when one is asked for, the hand's only when one is.)
      const { detail: rows, ...extra } = EXTRA;
      const { detail: equities, ...equity } = EQUITY;
      return { ...said, ...(body.extra ? { extra: { ...extra, ...(body.detail ? { detail: rows } : {}) } } : {}),
        ...(body.equity ? { equity: { ...equity, ...(body.detail ? { detail: equities } : {}), ...(body.hand ? { hand: HAND_EQUITY } : {}) } } : {}) };
    },
    '/api/lab/deal': (body, query, svc) => {
      if (svc.locked) return { ok: false, code: svc.locked };
      if (body.revision !== svc.solve.revision) return { ok: false, code: 'LAB_STALE' };
      dealt += 1;
      return { ok: true, question: FLOP_QUESTION(dealt), solve: svc.solve };
    },
    '/api/lab/answer': (body, query, svc) => ({ ok: true, grade: GRADED(body.action), recorded: true, solve: svc.solve }),
    ...answers } });
}
const segments = (page) => [...page.$('lab-view').querySelectorAll('.ui-segmented')].flatMap((box) => [...box.querySelectorAll('button')]).map((node) => node.textContent);
async function riverSolved(page) {
  page.pick('f-street', 'river');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.svc.at(40, 'done');
  await page.poll();
  assert.match(page.view(), /팟 40001BB/);
}

test('the views of a node: what its hands are worth is read with it, the equities when that view asks for them, and the view says what each is', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const nodes = () => page.svc.sent('/api/lab/node');
  assert.deepEqual(nodes().map((request) => request.body), [{ solveId: 'solve-1', revision: 40, path: [], extra: true }]);
  assert.deepEqual(segments(page), ['전략', 'EV', '에퀴티', '상대 레인지']);
  assert.ok(page.view().includes(LAB_FILTER_NOTE_KO), 'the categories of the acting range');
  page.press('EV');
  await page.settled();
  assert.equal(nodes().length, 1, 'what the hands are worth came with the node');
  assert.ok(page.view().includes(LAB_EV_NOTE_KO));
  page.press('에퀴티');
  await page.settled();
  assert.deepEqual(nodes().map((request) => request.body).at(-1), { solveId: 'solve-1', revision: 40, path: [], extra: true, equity: true });
  assert.ok(page.view().includes(LAB_EQUITY_NOTE_KO));
  // The equities of the node, once read, are not asked for again on that node.
  page.press('전략');
  await page.settled();
  page.press('에퀴티');
  await page.settled();
  assert.equal(nodes().length, 2);
  // The opponent's view has no categories to filter by.
  page.press('상대 레인지');
  await page.settled();
  assert.equal(page.view().includes(LAB_FILTER_NOTE_KO), false);
});

test('an equity refused for what it would take is said in its place, the node read without it, and not asked for again at that node', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 3000, limit: 2000 };
  page.press('에퀴티');
  await page.settled();
  const bodies = page.svc.sent('/api/lab/node').map((request) => request.body);
  assert.deepEqual(bodies.slice(1), [{ solveId: 'solve-1', revision: 40, path: [], extra: true, equity: true }, { solveId: 'solve-1', revision: 40, path: [], extra: true }]);
  const said = labError('LAB_SPEC_INVALID', { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 3000, limit: 2000 });
  assert.ok(page.view().includes(said), page.view());
  assert.match(page.view(), /팟 40\d{3}BB/, 'the node is on screen');
  assert.equal(page.$('lab-status').textContent.includes(said), false, 'not a failure of the page');
  page.press('전략');
  await page.settled();
  page.press('에퀴티');
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/node').length, 3, 'not asked for again at that node');
  assert.ok(page.view().includes(said));
});

test('a category picked filters the range on screen; on a turn or river nothing is read again', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const before = page.svc.sent('/api/lab/node').length;
  page.press('오버페어 100.0%');
  await page.settled();
  assert.deepEqual(page.controller.state.filter, { group: 'made', id: 'overpair' });
  const pressed = [...page.$('lab-view').querySelectorAll('.lab-filter')].filter((node) => node.getAttribute('aria-pressed') === 'true').map((node) => node.textContent);
  assert.deepEqual(pressed, ['오버페어 100.0%']);
  assert.equal(page.svc.sent('/api/lab/node').length, before);
  page.press('전체');
  await page.settled();
  assert.equal(page.controller.state.filter, null);
});

test('an older study service (no labViews) is asked for nothing new: no views, no flop question, no flop decisions of a played hand', async (t) => {
  const page = await open(t, { svc: viewsService({ presets: PRESETS }) });
  await riverSolved(page);
  assert.deepEqual(page.svc.sent('/api/lab/node').map((request) => request.body), [{ solveId: 'solve-1', revision: 40, path: [] }]);
  assert.deepEqual(segments(page), ['전략', '상대 레인지']);
  assert.equal(page.view().includes(LAB_FILTER_NOTE_KO), false);
  // A river question is asked for as before (no `apart`), and its answer reads nothing of the views.
  page.$('tab-trainer').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/deal').map((request) => request.body), [{ solveId: 'solve-1', revision: 40 }]);
  page.$('tab-spot').click();
  await page.settled();
  // A flop solve on the trainer tab: as before, nothing is asked of it.
  page.pick('f-street', 'flop');
  await stoppedFlopAfterRiver(page);
  page.$('tab-trainer').click();
  await page.settled();
  assert.ok(page.view().includes(LAB_FLOP_NO_TRAINER_KO));
  assert.equal(page.svc.sent('/api/lab/deal').length, 1, 'the river question only');
  const played = await open(t, { svc: viewsService({ presets: PRESETS }), search: `?game=${GAME}&hand=3` });
  await played.settled();
  assert.deepEqual(played.svc.requests.filter((request) => request.route === '/api/lab/hand').map((request) => request.search.includes('street=')), [false]);
  assert.equal(played.$('flop-hand-panel').hidden, true);
  // Nothing of the views, of a flop question or of a played hand's flop decisions was asked for, anywhere.
  for (const request of [...page.svc.requests, ...played.svc.requests]) {
    const what = JSON.stringify(request);
    assert.equal(Object.hasOwn(request.body ?? {}, 'extra') || Object.hasOwn(request.body ?? {}, 'equity') || Object.hasOwn(request.body ?? {}, 'apart'), false, what);
    assert.equal(request.route === '/api/lab/hand-spot' && Object.hasOwn(request.body ?? {}, 'street'), false, what);
    assert.equal(request.search.includes('street='), false, what);
  }
});
// The flop solve of the harness, after a river solve (the flop form picked already).
async function stoppedFlopAfterRiver(page) {
  page.$('f-depth').value = '100';
  page.pick('f-tree', 'light');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  page.$('flop-solve').click();
  await page.settled();
  page.svc.at(40, 'running');
  await page.poll();
  page.svc.at(40, 'done');
  await page.poll();
}

test('a flop solve\'s trainer: a question asked for at the revision on screen, answered by its id, and one that is gone goes off the screen with why', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await stoppedFlop(page);
  page.$('tab-trainer').click();
  await page.settled();
  assert.equal(page.view().includes(LAB_FLOP_NO_TRAINER_KO), false);
  // (A page of the lab's views asks for the question's id whatever the spot: `apart`.)
  assert.deepEqual(page.svc.sent('/api/lab/deal').map((request) => request.body), [{ solveId: 'solve-1', revision: 40, apart: true }]);
  assert.match(page.view(), /내 패 AA/);
  page.press('벳 2.75');
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/answer').map((request) => request.body), [{ questionId: `flop-${'1'.repeat(24)}`, action: 1 }]);
  assert.equal(page.svc.sent('/api/lab/grade').length, 0, 'answered by its id');
  assert.match(page.view(), /값이 가장 높은 행동을 골랐습니다/);
  // The next one, gone before it is answered (the solve went on elsewhere): off the screen, with why and the way to the next.
  page.press('다음 문제');
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/deal').length, 2);
  page.svc.refusals['/api/lab/answer'] = { ok: false, code: 'LAB_QUESTION_GONE' };
  page.press('체크');
  await page.settled();
  assert.equal(page.controller.state.question, null);
  assert.ok(page.view().includes(labError('LAB_QUESTION_GONE')));
  assert.ok([...page.$('lab-view').querySelectorAll('button')].some((node) => node.textContent === '다음 문제'));
});

test('a played hand\'s flop decisions: listed once the lab may show content, picked with the flop\'s street, and a tournament hand\'s said to be in chips', async (t) => {
  const list = { ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament: true, decisions: [{ decisionId: 'd-3-flop-7', street: 'flop', action: 'bet', amount: 90, eligible: true, reason: null },
    { decisionId: 'd-3-flop-9', street: 'flop', action: 'call', amount: 200, eligible: false, reason: 'no-preflop-range' }] };
  let picks = 0;
  const made = { ok: true, eligible: true, spotId: 'spot-h1', spec: { street: 'flop', board: ['Ks', '9d', '4c'], pot: 5.5, stack: 37.5, tree: treePreset('light', 'flop'), line: [{ player: 0, kind: 'check' }], observed: { player: 1, kind: 'bet', to: 1.8 } },
    context: { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: 'light', gameId: GAME, handNo: 3, decisionId: 'd-3-flop-7', depthBb: 40 },
    hero: { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 1.8 }, path: [0], action: 2 }, estimate: ESTIMATE };
  const svc = viewsService({ answers: {
    '/api/lab/hand': (body, query) => (query.get('street') === 'flop' ? list : { ok: true, bigBlind: 100, decisions: [{ decisionId: 'd1', street: 'turn', action: 'check', amount: 0, eligible: true, reason: null }] }),
    '/api/lab/hand-spot': (body) => {
      if (body.street !== 'flop') return { ok: true, eligible: false, reason: 'evidence' };
      picks += 1;
      return picks === 1 ? { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: 4_000_000, maxActions: 3_583_512, depth: 40 } : made;
    } } });
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await page.settled();
  const asked = page.svc.requests.filter((request) => request.route === '/api/lab/hand');
  assert.deepEqual(asked.map((request) => request.search), [`game=${GAME}&hand=3`, `game=${GAME}&hand=3&street=flop`]);
  const panel = page.$('flop-hand-panel');
  assert.equal(panel.hidden, false);
  assert.equal(panel.textContent.includes(LAB_FLOP_ROW_WAIT_KO), false, 'the list is on screen');
  const buttons = [...panel.querySelectorAll('button')];
  assert.ok(buttons.length >= 1);
  buttons[0].click();
  await page.settled();
  const picked = page.svc.sent('/api/lab/hand-spot').map((request) => request.body);
  // (With the form on a turn, a flop decision is solved with the light tree: the form's own tree is a turn's.)
  assert.deepEqual(picked.at(-1), { gameId: GAME, handNo: 3, decisionId: 'd-3-flop-7', tree: 'light', street: 'flop' });
  const said = labError('LAB_TOO_LARGE', { code: 'LAB_TOO_LARGE', reason: 'shape', actions: 4_000_000, maxActions: 3_583_512, depth: 40 });
  assert.ok(`${page.view()}${panel.textContent}${page.status()}`.includes(said), 'the reason, with its numbers');
  assert.equal(page.view().includes(LAB_MINE_CHIP_ONLY_KO), false);
  // Picked again with a smaller flop tree on the form, it is made: a tournament hand's spot says it is solved in chips, above all else.
  page.pick('f-street', 'flop');
  page.pick('f-tree', 'minimal');
  [...page.$('flop-hand-panel').querySelectorAll('button')][0].click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/hand-spot').filter((request) => request.body.street === 'flop').map((request) => request.body.tree), ['light', 'minimal']);
  assert.ok(page.view().includes(LAB_MINE_CHIP_ONLY_KO), page.view());
});

test('a played hand\'s flop list during a measurement run is not shown: GRID_LOCKED covers the lab as any content does', async (t) => {
  const svc = viewsService({ answers: { '/api/lab/hand': (body, query, s) => (query.get('street') === 'flop' ? { ok: false, code: 'GRID_LOCKED' } : { ok: true, bigBlind: 100, decisions: [] }) } });
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await page.settled();
  assert.equal(page.controller.state.flopHand, null);
  assert.equal(page.$('flop-hand-panel').textContent.includes('d-3-flop'), false);
  assert.ok(page.controller.state.locked || page.controller.state.veiled, 'the lab is covered');
});

test('a played hand\'s flop list on screen with nothing else of the lab: a measurement run that opens takes it off at the next gate check', async (t) => {
  const list = { ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament: false, decisions: [{ decisionId: 'd-3-flop-7', street: 'flop', action: 'bet', amount: 90, eligible: true, reason: null }] };
  const svc = viewsService({ answers: { '/api/lab/hand': (body, query) => (query.get('street') === 'flop' ? list : { ok: true, bigBlind: 100, decisions: [] }) } });
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await page.settled();
  assert.equal(page.controller.state.spot, null, 'no spot: the list is the only content');
  assert.ok(page.$('flop-hand-panel').textContent.includes('핸드 3의 플랍 결정'));
  const gates = page.svc.sent('/api/lab/gate').length;
  svc.locked = 'GRID_LOCKED';
  await page.controller.checkGate();
  await page.settled();
  assert.ok(page.svc.sent('/api/lab/gate').length > gates, 'the gate was asked: the list is content');
  assert.equal(page.controller.state.flopHand, null);
  assert.equal(page.$('flop-hand-panel').textContent.includes('d-3-flop'), false);
  assert.equal([...page.$('flop-hand-panel').querySelectorAll('button')].length, 0);
  assert.ok(page.controller.state.locked, 'the lab is covered');
});

// A service whose spot is a tournament's when the form asks for one (its spec carries the utility), and whose node read with
// the views says what the pot is worth to the player who acts there.
const POT_VALUE = 5.25;
function tournamentService() {
  return viewsService({ answers: {
    '/api/lab/spot': (body, query, svc, base) => {
      const made = base(body, query);
      return body.icm ? { ...made, spec: { ...made.spec, utility: { kind: 'icm', stacks: body.icm.stacks, payouts: [5000, 3000, 2000], seats: [0, 1] } } } : made;
    },
    '/api/lab/node': (body, query, svc, base) => {
      const said = base(body, query);
      if (!said.ok) return said;
      return { ...said, ...(body.extra ? { extra: { ...EXTRA, ...(svc.spot && svc.icm ? { potValue: POT_VALUE } : {}) } } : {}), ...(body.equity ? { equity: EQUITY } : {}) };
    } } });
}
const spotBodies = (page) => page.svc.sent('/api/lab/spot').map((request) => request.body);

test('the $EV form: a tournament spot is asked for with every seat\'s stack, the payouts, the depth and the ante; chip EV with none of them', async (t) => {
  const page = await open(t, { svc: tournamentService() });
  assert.equal(page.$('f-utility-field').hidden, false, 'offered by a service with the views');
  page.pick('f-street', 'river');
  assert.equal(page.$('f-icm').hidden, true, 'chip EV first');
  const stacks = () => [...page.$('f-icm-stacks').querySelectorAll('input')];
  // Under chip EV the $EV controls are off (a hidden control that is on is still checked on submit); any positive stack is one.
  const controls = () => [...stacks(), page.$('f-icm-payouts'), page.$('f-icm-custom')].map((control) => control.disabled);
  assert.ok(stacks().length > 0 && controls().every(Boolean), 'off under chip EV');
  assert.ok(stacks().every((input) => input.step === 'any' && !input.min), 'any positive stack');
  page.pick('f-utility', 'icm');
  assert.deepEqual([page.$('f-icm').hidden, page.$('f-icm-note').textContent], [false, LAB_RANGE_CAVEAT_KO]);
  assert.ok(controls().every((off) => !off), 'on under $EV');
  page.pick('f-seated', '9');
  assert.ok(stacks().length === 9 && controls().every((off) => !off), 'a seat count picked: its stacks are on too');
  page.pick('f-seated', '6');
  assert.deepEqual(stacks().map((input) => [input.dataset.seat, input.value]), PRESETS.positions[6].map((seat) => [seat, '100']));
  page.pick('f-street-depth', '40');
  page.$('f-icm-equal').click();
  stacks()[0].value = '25';
  page.$('f-ante').checked = true;
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const river = { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'river', flopLine: 'xx', turnLine: 'xx', tree: 'light' };
  assert.deepEqual(spotBodies(page).at(-1), { ...river, depth: 40, icm: { stacks: [25, 40, 40, 40, 40, 40], payouts: 'sng-50-30-20' }, ante: 'bb' });
  // Shares given by hand; a stack that is not one is said, and nothing is asked for.
  page.pick('f-icm-payouts', 'custom');
  assert.equal(page.$('f-icm-custom-field').hidden, false);
  page.$('f-icm-custom').value = '5000, 3000, 2000';
  page.$('f-ante').checked = false;
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual(spotBodies(page).at(-1), { ...river, depth: 40, icm: { stacks: [25, 40, 40, 40, 40, 40], payouts: [5000, 3000, 2000] } });
  const asked = spotBodies(page).length;
  stacks()[1].value = '0';
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.equal(spotBodies(page).length, asked, 'nothing is asked for');
  assert.equal(page.$('f-icm-error').textContent, '좌석마다 0보다 큰 스택(BB)을 적어 주세요.');
  // Stacks to the service's precision (r3 of #445 PR-D): sent as typed.
  stacks()[1].value = '10.1';
  stacks()[2].value = '0.75';
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual(spotBodies(page).at(-1).icm.stacks, [25, 10.1, 0.75, 40, 40, 40]);
  // Chip EV again: none of them, and they are off.
  page.pick('f-utility', 'chip');
  assert.ok(controls().every(Boolean));
  page.pick('f-seated', '9');
  assert.ok(stacks().length === 9 && controls().every(Boolean), 'a seat count picked under chip EV: its stacks are off too');
  page.pick('f-seated', '6');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  assert.deepEqual(spotBodies(page).at(-1), river);
  // A flop's depth is the flop form's own, sent once.
  page.pick('f-street', 'flop');
  page.$('f-depth').value = '20';
  page.pick('f-tree', 'minimal');
  page.pick('f-utility', 'icm');
  stacks()[1].value = '20';
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const flop = spotBodies(page).at(-1);
  assert.deepEqual([flop.street, flop.depth, Object.hasOwn(flop.icm, 'stacks'), flop.ante], ['flop', 20, true, undefined]);
});

test('the $EV form is not offered by an older service, and nothing of it is sent', async (t) => {
  const page = await open(t, { svc: viewsService({ presets: PRESETS }) });
  assert.equal(page.$('f-utility-field').hidden, true);
  page.pick('f-street', 'river');
  page.$('f-utility').value = 'icm';
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const [body] = spotBodies(page);
  assert.deepEqual([Object.hasOwn(body, 'icm'), Object.hasOwn(body, 'depth'), Object.hasOwn(body, 'ante')], [false, false, false]);
});

test('a tournament spot refused for an input says which one', async (t) => {
  const page = await open(t, { svc: tournamentService() });
  page.pick('f-street', 'river');
  page.pick('f-utility', 'icm');
  page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'icm-stacks' };
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const said = labError('LAB_SPEC_INVALID', { code: 'LAB_SPEC_INVALID', reason: 'icm-stacks' });
  assert.notEqual(said, labError('LAB_SPEC_INVALID'), 'the reason has words of its own');
  assert.ok(page.status().includes(said), page.status());
});

test('a tournament spot\'s values are in prize-equivalent big blinds, and an answer\'s gap is put against what the pot is worth at its node', async (t) => {
  const svc = tournamentService();
  const page = await open(t, { svc });
  page.pick('f-street', 'river');
  page.pick('f-utility', 'icm');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  svc.icm = true;
  svc.at(40, 'done');
  await page.poll();
  await page.controller.select('AA');
  await page.settled();
  assert.ok(page.view().includes(`AA 콤보별 전략과 값(${ICM_UNIT_KO.trim()})`), page.view());
  page.$('tab-trainer').click();
  await page.settled();
  const reads = page.svc.sent('/api/lab/node').length;
  page.press('체크');
  await page.settled();
  // After the grade, the node of the question is read with the views, at the question's revision, for what the pot is worth
  // there and the answered hand's equity.
  const asked = page.controller.state.question;
  assert.deepEqual(page.svc.sent('/api/lab/node').slice(reads).map((request) => request.body),
    [{ solveId: 'solve-1', revision: 40, path: asked.path, side: asked.side, hand: asked.hand, extra: true, equity: true }]);
  const expected = gradeView(GRADED(0), { icm: true, potValue: POT_VALUE });
  for (const line of expected.lines) assert.ok(page.view().includes(line), `${line}\n${page.view()}`);
  assert.match(expected.lines.join(' '), /그 사람 몫의 팟 값/);
});

// ---------------------------------------------------------------- r1 of the implementation review
test('a turn or river solve that fails once its equities are shown: what the views read goes at once, and is read again before it is shown again', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  page.press('에퀴티');
  await page.settled();
  assert.ok(page.controller.state.more?.equity && page.controller.state.more?.extra);
  const nodes = () => page.svc.sent('/api/lab/node').length;
  const before = nodes();
  // The solve is lost: a read of another node is refused LAB_FAILED.
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
  await page.controller.descend(0);
  await page.settled();
  assert.equal(nodes(), before + 1);
  assert.equal(page.controller.state.more, null, 'the views went with the failure');
  assert.equal(page.controller.state.node === null, false, 'the node without them stays, as before');
  // Back to the values: they are read again (not drawn from what was read before the failure).
  page.press('EV');
  await page.settled();
  assert.equal(nodes(), before + 2);
  assert.deepEqual(page.svc.sent('/api/lab/node').at(-1).body.extra, true);
  assert.ok(page.controller.state.more?.extra);
});

test('a flop trainer answer and a played flop decision\'s comparison go with another view, and are read anew (a question dealt again)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await stoppedFlop(page);
  page.$('tab-trainer').click();
  await page.settled();
  page.press('벳 2.75');
  await page.settled();
  assert.ok(page.controller.state.feedback);
  // The answered hand's equity at its node is read after the grade (design 3.2), and said.
  assert.deepEqual(page.svc.sent('/api/lab/node').at(-1).body, { solveId: 'solve-1', revision: 40, path: [], side: 0, hand: ['As', 'Ad'], extra: true, equity: true });
  assert.ok(page.view().includes('내 패의 에퀴티: 75.1%'), page.view());
  const deals = page.svc.sent('/api/lab/deal').length;
  // Another view: the grade and its question are off the page in that same step, and a question is dealt anew.
  const step = page.controller.setView('opponent');
  assert.deepEqual([page.controller.state.question, page.controller.state.feedback, page.controller.state.feedbackMore], [null, null, null]);
  await step;
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/deal').length, deals + 1);
  assert.equal(page.view().includes('내 패의 에퀴티'), false);
});

// A played decision of `street`, made into a spot by the service, its comparison graded and its node read with the views.
function playedService(street, { presets = VIEWS } = {}) {
  const flop = street === 'flop';
  const decision = { decisionId: `d-3-${street}-7`, street, action: 'bet', amount: 90, eligible: true, reason: null };
  const hero = { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 1.8 }, path: [0], action: 1 };
  return viewsService({ presets, answers: {
    '/api/lab/hand': (body, query) => ({ ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament: false,
      decisions: (query.get('street') === 'flop') === flop ? [decision] : [] }),
    '/api/lab/hand-spot': (body, query, svc) => {
      svc.spot = { spotId: 'spot-h1', street };
      svc.streets['spot-h1'] = street;
      return { ok: true, eligible: true, spotId: 'spot-h1', spec: { street, board: ['Ks', '9d', '4c', '7h'].slice(0, flop ? 3 : 4), pot: 5.5, stack: 37.5, tree: treePreset(flop ? 'minimal' : 'light', street),
        line: [{ player: 0, kind: 'check' }], observed: { player: 1, kind: 'bet', to: 1.8 } },
      context: { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: flop ? 'minimal' : 'light', gameId: GAME, handNo: 3, decisionId: decision.decisionId, depthBb: 40 },
      hero, ...(flop ? { estimate: ESTIMATE } : {}) };
    },
    '/api/lab/grade': (body, query, svc) => (body.revision !== svc.solve.revision ? { ok: false, code: 'LAB_STALE' }
      : { ok: true, grade: { ...GRADED(body.action), node: { ...GRADED(body.action).node, reached: true, lineShare: 1 } }, solve: svc.solve }),
  } });
}
async function comparedPlayed(t, street, svc = playedService(street)) {
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await page.settled();
  if (street === 'flop') { page.pick('f-street', 'flop'); page.pick('f-tree', 'minimal'); }
  await page.controller.pick(`d-3-${street}-7`, street === 'flop' ? 'minimal' : 'light', street === 'flop' ? 'flop' : null);
  await page.settled();
  if (street === 'flop') { page.$('flop-solve').click(); await page.settled(); }
  page.svc.at(40, 'done');
  await page.poll();
  await page.settled();
  return page;
}

test('a played decision\'s comparison comes with the views of its node, a turn decision\'s as well; on a flop another view compares it again', async (t) => {
  for (const street of ['turn', 'flop']) {
    const page = await comparedPlayed(t, street);
    const grades = () => page.svc.sent('/api/lab/grade').length;
    const viewReads = () => page.svc.sent('/api/lab/node').filter((request) => request.body.extra === true);
    assert.equal(grades(), 1, street);
    assert.ok(page.controller.state.mine, street);
    assert.deepEqual(viewReads().map((request) => request.body), [{ solveId: 'solve-1', revision: 40, path: [0], extra: true }], street);
    assert.ok(page.controller.state.more?.extra, `${street}: the values of the compared node are on the page`);
    page.press('EV');
    await page.settled();
    if (street === 'turn') {
      // Read with the comparison: nothing to read again for its values.
      assert.deepEqual([grades(), viewReads().length], [1, 1]);
    } else {
      // A flop's comparison goes with the view, and is made again with its node's views.
      assert.deepEqual([grades(), viewReads().length], [2, 2]);
      assert.ok(page.controller.state.mine && page.controller.state.more?.extra);
    }
    page.press('에퀴티');
    await page.settled();
    assert.deepEqual(viewReads().at(-1).body, { solveId: 'solve-1', revision: 40, path: [0], extra: true, equity: true }, street);
    assert.ok(page.controller.state.more?.equity, street);
  }
});

// ---------------------------------------------------------------- r2 of the implementation review
// The rows of the class's combo table on screen (its header and the class's own row aside), or -1 without one.
const detailRows = (page) => {
  const table = [...page.$('lab-view').querySelectorAll('table')].find((node) => node.textContent.includes('콤보별 전략과 값'));
  return table ? [...table.querySelectorAll('tr')].filter((tr) => !String(tr.className ?? '').includes('lab-detail-class')).length - 1 : -1;
};

test('a played decision\'s class open with a filter: another view reads the views with that class, and a combo whose categories are not there is not shown', async (t) => {
  const page = await comparedPlayed(t, 'turn');
  await page.controller.select('AA');
  await page.settled();
  assert.equal(page.controller.state.detail, 'AA');
  assert.equal(detailRows(page), 1, 'its combo');
  // A draw the combo does not hold: the combo goes from the table.
  await page.controller.setFilter({ group: 'draws', id: 'gutshot' });
  await page.settled();
  assert.equal(detailRows(page), 0);
  page.press('에퀴티');
  await page.settled();
  const last = page.svc.sent('/api/lab/node').at(-1).body;
  assert.deepEqual([last.detail, last.extra, last.equity], ['AA', true, true], JSON.stringify(last));
  assert.ok(page.controller.state.more?.extra?.detail && page.controller.state.more?.equity?.detail);
  assert.equal(detailRows(page), 0, 'still filtered out, with its categories read');
  // Views without the class's combos (they went with a failure): with a filter, its combos are not shown until they come.
  page.controller.state.more = { extra: { ...page.controller.state.more.extra, detail: undefined }, equity: null };
  await page.controller.setFilter({ group: 'made', id: 'overpair' });
  await page.controller.setFilter({ group: 'draws', id: 'gutshot' });
  await page.settled();
  assert.equal(detailRows(page), 0);
});

test('a played decision\'s views read that was refused busy: "retry" reads them again, and so does coming back to the tab', async (t) => {
  for (const how of ['retry', 'tab']) {
    const svc = playedService('turn');
    const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
    await page.settled();
    await page.controller.pick('d-3-turn-7', 'light', null);
    await page.settled();
    // The comparison is answered; the views read after it is refused busy.
    const original = svc.answers['/api/lab/node'];
    let busy = true;
    svc.answers['/api/lab/node'] = (body, query) => (busy && body.extra ? { ok: false, code: 'LAB_BUSY' } : original(body, query));
    svc.at(40, 'done');
    await page.poll();
    await page.settled();
    assert.ok(page.controller.state.mine, how);
    assert.equal(page.controller.state.more, null, how);
    assert.equal(page.controller.state.readError, 'LAB_BUSY', how);
    busy = false;
    const reads = svc.sent('/api/lab/node').length;
    if (how === 'retry') await page.controller.retryRead();
    else { page.$('tab-spot').click(); await page.settled(); page.$('tab-mine').click(); }
    await page.settled();
    assert.equal(svc.sent('/api/lab/node').length, reads + 1, how);
    assert.deepEqual(svc.sent('/api/lab/node').at(-1).body, { solveId: 'solve-1', revision: 40, path: [0], extra: true }, how);
    assert.ok(page.controller.state.more?.extra, how);
    assert.equal(svc.sent('/api/lab/grade').length, 1, `${how}: the comparison is not made again`);
  }
});

test('a played flop decision compared again for another view or filter goes back to where the user was on its tree, the class open', async (t) => {
  for (const change of ['view', 'filter']) {
    const page = await comparedPlayed(t, 'flop');
    assert.deepEqual(page.controller.state.path, [0]);
    // To the root, and a class there.
    await page.controller.back(0);
    await page.settled();
    await page.controller.select('AA');
    await page.settled();
    assert.deepEqual([page.controller.state.path, page.controller.state.detail], [[], 'AA']);
    const grades = page.svc.sent('/api/lab/grade').length;
    if (change === 'view') page.press('EV'); else await page.controller.setFilter({ group: 'made', id: 'overpair' });
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/grade').length, grades + 1, `${change}: compared again`);
    assert.ok(page.controller.state.mine, change);
    assert.deepEqual([page.controller.state.path, page.controller.state.detail], [[], 'AA'], change);
    const last = page.svc.sent('/api/lab/node').at(-1).body;
    assert.deepEqual([last.path, last.detail, last.extra], [[], 'AA', true], change);
  }
});

test('a push/fold start answered LAB_OCCUPIED by another solve than the one on screen: what the views read of it goes', async (t) => {
  for (const [named, goes] of [['solve-9', true], ['solve-1', false]]) {
    const page = await open(t, { svc: viewsService() });
    await riverSolved(page);
    page.press('에퀴티');
    await page.settled();
    assert.ok(page.controller.state.more?.equity);
    page.svc.refusals['/api/lab/pushfold-solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: named, spotId: 'spot-9', street: 'river' } };
    await page.controller.setMode('pushfold');
    await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
    await page.settled();
    assert.equal(page.controller.state.pf.occupied?.id, named);
    // (The start named the solve on screen, to be replaced: its views went as it was sent — r6.) Of another solve in the place, the
    // page says so (why, in the views' place); of the one on screen, still there, the spot tab reads them again as it shows it.
    assert.equal(page.controller.state.more, null, named);
    assert.equal(page.controller.viewWait(`solve-1|40|${JSON.stringify(page.controller.state.path)}|`).missed?.code ?? null, goes ? 'LAB_OCCUPIED' : null, named);
    if (goes) continue;
    page.$('tab-spot').click();
    await page.settled();
    assert.ok(page.controller.state.more?.equity?.classes, named);
  }
});

test('a played hand\'s flop list refused for now: whether the hand is a tournament\'s is not known, and it can be asked for again', async (t) => {
  let refused = true;
  const list = { ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament: true, decisions: [] };
  const svc = viewsService({ answers: { '/api/lab/hand': (body, query) => (query.get('street') === 'flop' ? (refused ? { ok: false, code: 'LOCKED' } : list) : { ok: true, bigBlind: 100, decisions: [] }) } });
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await page.settled();
  assert.deepEqual([page.controller.state.flopHand?.error, page.controller.state.flopHand?.tournament], ['LOCKED', null]);
  const again = [...page.$('flop-hand-panel').querySelectorAll('button')].find((node) => node.textContent === '다시 읽기');
  assert.ok(again);
  refused = false;
  again.click();
  await page.settled();
  assert.equal(svc.sent('/api/lab/hand').filter((request) => request.search.includes('street=flop')).length, 2);
  assert.deepEqual([page.controller.state.flopHand?.error, page.controller.state.flopHand?.tournament], [null, true]);
});

test('an older study service through an answer and a played decision\'s comparison: nothing new is asked for after either', async (t) => {
  const fresh = (request) => ['extra', 'equity', 'apart', 'hand'].filter((key) => Object.hasOwn(request.body ?? {}, key) && !(request.route !== '/api/lab/node' && key === 'hand'));
  const page = await open(t, { svc: viewsService({ presets: PRESETS }) });
  await riverSolved(page);
  page.$('tab-trainer').click();
  await page.settled();
  page.press('벳 2.75');
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/answer').length, 1);
  assert.match(page.view(), /값이 가장 높은 행동을 골랐습니다/);
  assert.equal(page.view().includes('내 패의 에퀴티'), false);
  const svc = playedService('turn', { presets: PRESETS });
  const played = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await played.settled();
  await played.controller.pick('d-3-turn-7', 'light', null);
  await played.settled();
  svc.at(40, 'done');
  await played.poll();
  await played.settled();
  assert.ok(played.controller.state.mine, 'compared');
  assert.deepEqual(segments(played), ['전략', '상대 레인지']);
  for (const request of [...page.svc.requests, ...svc.requests]) assert.deepEqual(fresh(request), [], JSON.stringify(request));
  assert.equal(played.controller.state.more, null);
});

test('a views read held while the lab moves on (the tab left or hidden; a lock, a failure or the solve going on said in its answer) is not shown', async (t) => {
  // (A finished solve is not polled: what moves while a read is out is the page itself, or what the service says in its answer.)
  const said = (code) => async (page) => { page.svc.answerWith = { ok: false, code }; };
  const moves = {
    'tab left': async (page) => { page.$('tab-spot').click(); },
    hidden: async (page) => { page.controller.hide(); },
    locked: said('GRID_LOCKED'),
    failed: said('LAB_FAILED'),
    'went on': async (page) => { page.svc.at(41, 'done'); await said('LAB_STALE')(page); },
  };
  for (const [move, act] of Object.entries(moves)) {
    for (const read of ['comparison', 'answer']) {
      const label = `${read}, ${move}`;
      let page;
      let held;
      if (read === 'comparison') {
        page = await comparedPlayed(t, 'turn');
        held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.equity === true);
        page.press('에퀴티');
      } else {
        page = await open(t, { svc: viewsService() });
        await riverSolved(page);
        page.$('tab-trainer').click();
        await page.settled();
        held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.hand !== undefined);
        page.press('벳 2.75');
      }
      await held.reached;
      await act(page);
      held.go();
      await page.settled();
      const { state } = page.controller;
      // Nothing of the held read (of revision 40) is on the page; what the views show after the solve went on was read of it as it is.
      const shown = read === 'comparison' ? state.more?.equity ?? null : state.feedbackMore ?? null;
      if (move === 'went on' && read === 'comparison') {
        // (The comparison is made again at the revision the solve went on to, and its views read with it: required, r3.)
        assert.ok(shown, label);
        assert.equal(state.solve.revision, 41, label);
        assert.equal(page.svc.sent('/api/lab/node').at(-1).body.revision, 41, label);
      } else assert.equal(shown, null, label);
      assert.equal(read === 'answer' && state.feedbackMore !== null, false, label);
    }
  }
});

// ---------------------------------------------------------------- r3 of the implementation review
test('a line too rare for the strategy display: its categories and equities are shown, a class picked from them with its combos\' (r3 of #445 PR-D)', async (t) => {
  // Every decision is of a line too rare to show: no strategy, no classes, no opponent range; the views have its categories
  // and equities (AA's, one combo the board leaves, the other blocked).
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  svc.answers['/api/lab/node'] = (body, query) => {
    const said = base(body, query);
    if (!said.ok || said.node.kind !== 'decision') return said;
    const node = { ...said.node, reached: false, lineShare: 0.0004, overall: null, classes: [], opponent: [],
      actions: said.node.actions.map((action) => ({ ...action, supported: false })),
      ...(body.detail ? { detail: [{ cards: ['As', 'Ad'], reached: false }, { cards: ['Ks', 'Kd'], reached: false }] } : {}) };
    return { ...said, node,
      ...(said.extra ? { extra: { classes: [], categories: EXTRA.categories, ...(body.detail ? { detail: [{ value: null, made: 'overpair', draws: ['gutshot'] }, { value: null, made: null, draws: [] }] } : {}) } } : {}),
      ...(said.equity ? { equity: { classes: [{ cls: 'AA', value: 0.91 }, { cls: 'QQ', value: null }], ...(body.detail ? { detail: [0.875, null] } : {}) } } : {}) };
  };
  const page = await open(t, { svc });
  await riverSolved(page);
  assert.match(page.view(), /보여 줄 전략이 없습니다/);
  assert.equal(page.controller.state.node.reached, false);
  // The categories, as filters; the views' note says what the line has.
  assert.ok(page.view().includes(LAB_FILTER_NOTE_KO) && page.view().includes(LAB_RARE_VIEWS_KO), page.view());
  page.press('에퀴티');
  await page.settled();
  const cell = (cls) => page.$('lab-view').querySelector(`[data-lab-cell="node:equity:${cls}"]`);
  assert.ok(cell('AA') && !cell('AA').classList.contains('is-absent'), 'AA is on the grid, from the equities');
  assert.equal(cell('AA').getAttribute('aria-label'), 'AA: 승률 91%');
  assert.equal(cell('QQ').getAttribute('aria-label'), 'QQ: 값 없음');
  assert.ok(cell('KK').classList.contains('is-absent'));
  cell('AA').click();
  await page.settled();
  assert.equal(page.controller.state.detail, 'AA');
  const table = [...page.$('lab-view').querySelectorAll('table')].find((node) => node.textContent.includes('콤보별 전략과 값'));
  assert.ok(table, page.view());
  const rows = [...table.querySelectorAll('tr')].slice(1).map((tr) => tr.textContent);
  assert.equal(rows.length, 2);
  assert.match(rows[0], /드문 라인 · 전략 없음/);
  assert.match(rows[0], /오버페어/);
  assert.match(rows[0], /87\.5%/);
  assert.match(rows[1], /이 자리에서 가질 수 없음/);
  // EV and the opponent's range have nothing of the line.
  page.press('EV');
  await page.settled();
  assert.ok(page.view().includes(LAB_RARE_VIEWS_KO));
  assert.equal(page.$('lab-view').querySelector('[data-lab-cell^="node:ev:"]'), null);
});

test('a played flop decision whose hand is outside the range: another view or filter goes back to where the user was on its tree, the class open (r3 of #445 PR-D)', async (t) => {
  for (const change of ['view', 'filter']) {
    const svc = playedService('flop');
    svc.answers['/api/lab/grade'] = () => ({ ok: false, code: 'LAB_SPEC_INVALID', reason: 'flop-hand' });
    const page = await comparedPlayed(t, 'flop', svc);
    const { state } = page.controller;
    assert.equal(state.mineRefused?.reason, 'flop-hand');
    assert.deepEqual([state.path, Boolean(state.node)], [[0], true]);
    await page.controller.back(0);
    await page.settled();
    await page.controller.select('AA');
    await page.settled();
    assert.deepEqual([state.path, state.detail], [[], 'AA']);
    const reads = page.svc.sent('/api/lab/node').length;
    const grades = page.svc.sent('/api/lab/grade').length;
    if (change === 'view') page.press('EV'); else await page.controller.setFilter({ group: 'made', id: 'overpair' });
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/grade').length, grades + 1, `${change}: compared again`);
    assert.equal(state.mineRefused?.reason, 'flop-hand', change);
    assert.deepEqual([state.path, state.detail], [[], 'AA'], change);
    // Only where the user was is read: the decision's node is not read on the way.
    assert.deepEqual(page.svc.sent('/api/lab/node').slice(reads).map((request) => [request.body.path, request.body.detail]), [[[], 'AA']], change);
    // That read refused busy, and the tab left and come back to: it is where the user was that is read again.
    page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' };
    page.press('에퀴티');
    await page.settled();
    assert.deepEqual([state.mineRefused?.reason, state.node, state.readError], ['flop-hand', null, 'LAB_BUSY'], change);
    const again = page.svc.sent('/api/lab/node').length;
    page.$('tab-spot').click();
    await page.settled();
    page.$('tab-mine').click();
    await page.settled();
    assert.deepEqual(page.svc.sent('/api/lab/node').slice(again).map((request) => [request.body.path, request.body.detail]).at(-1), [[], 'AA'], change);
    assert.deepEqual([state.path, state.detail, Boolean(state.node)], [[], 'AA', true], change);
    // On the decision's own node, a refusal reads that node as before.
    await page.controller.descend(0);
    await page.settled();
    assert.deepEqual(state.path, [0]);
    const before = page.svc.sent('/api/lab/node').length;
    page.press(change === 'view' ? '전략' : 'EV');
    await page.settled();
    assert.deepEqual(page.svc.sent('/api/lab/node').slice(before).map((request) => request.body.path), [[0]], change);
  }
});

test('a played decision compared while its hand\'s flop list is refused: that it may be a tournament\'s, solved in chips, is said until the list says (r3 of #445 PR-D)', async (t) => {
  for (const tournament of [true, false]) {
    const svc = playedService('turn');
    const base = svc.answers['/api/lab/hand'];
    let refused = true;
    svc.answers['/api/lab/hand'] = (body, query) => (query.get('street') === 'flop' ? (refused ? { ok: false, code: 'LOCKED' } : { ...base(body, query), tournament }) : base(body, query));
    const page = await comparedPlayed(t, 'turn', svc);
    assert.ok(page.controller.state.mine);
    assert.equal(page.controller.state.flopHand?.tournament, null);
    assert.ok(page.view().includes(LAB_MINE_CHIP_UNKNOWN_KO), page.view());
    assert.equal(page.view().includes(LAB_MINE_CHIP_ONLY_KO), false);
    refused = false;
    // While the list is asked for again, it is not known either: the notice stays (r4).
    const held = page.svc.hold('/api/lab/hand');
    const again = page.controller.relistFlop();
    await held.reached;
    assert.equal(page.controller.state.flopHand, null);
    assert.ok(page.view().includes(LAB_MINE_CHIP_UNKNOWN_KO), `${tournament}: ${page.view()}`);
    held.go();
    await again;
    await page.settled();
    assert.equal(page.controller.state.flopHand?.tournament, tournament);
    assert.equal(page.view().includes(LAB_MINE_CHIP_UNKNOWN_KO), false, String(tournament));
    assert.equal(page.view().includes(LAB_MINE_CHIP_ONLY_KO), tournament);
  }
  // An older study service (no labViews) is asked for no flop list, and the comparison says neither, as on main (r5).
  const old = await comparedPlayed(t, 'turn', playedService('turn', { presets: PRESETS }));
  assert.ok(old.controller.state.mine);
  assert.equal(old.svc.sent('/api/lab/hand').some((request) => request.search.includes('street=flop')), false);
  assert.equal(old.view().includes(LAB_MINE_CHIP_UNKNOWN_KO) || old.view().includes(LAB_MINE_CHIP_ONLY_KO), false, old.view());
});

// ---------------------------------------------------------------- r4 of the implementation review
test('a hand without a strategy at a node that is shown (it meets too little of the opponent\'s range): its category and equity are shown, the class\'s own row first, and a class of explicit none is on the grid (r4 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  svc.answers['/api/lab/node'] = (body, query) => {
    const said = base(body, query);
    if (!said.ok || said.node.kind !== 'decision') return said;
    // AsAd has no strategy here (reached false at a node that is shown); AhAc has one and meets no hand of the opponent's.
    const node = { ...said.node, ...(body.detail ? { detail: [{ cards: ['As', 'Ad'], reached: false }, { cards: ['Ah', 'Ac'], reached: true, share: 0.1, freq: [0.5, 0.5], ev: [3, 4] }] } : {}) };
    return { ...said, node,
      ...(said.extra ? { extra: { ...said.extra, ...(body.detail ? { detail: [{ value: null, made: 'full-house', draws: [] }, { value: 1.75, made: 'overpair', draws: [] }] } : {}) } } : {}),
      ...(said.equity ? { equity: { classes: [{ cls: 'AA', value: 0.8276 }, { cls: 'AKs', value: null }], ...(body.detail ? { detail: [1, null] } : {}) } } : {}) };
  };
  const page = await open(t, { svc });
  await riverSolved(page);
  page.press('에퀴티');
  await page.settled();
  const cell = (cls) => page.$('lab-view').querySelector(`[data-lab-cell="node:equity:${cls}"]`);
  assert.equal(cell('AA').getAttribute('aria-label'), 'AA: 승률 83%');
  // AKs has no strategy row; the equities name it, with none: it is on the grid and says so.
  assert.ok(cell('AKs') && !cell('AKs').classList.contains('is-absent'), page.view());
  assert.equal(cell('AKs').getAttribute('aria-label'), 'AKs: 값 없음');
  assert.ok(cell('KK').classList.contains('is-absent'));
  cell('AA').click();
  await page.settled();
  const table = [...page.$('lab-view').querySelectorAll('table')].find((node) => node.textContent.includes('콤보별 전략과 값'));
  const rows = [...table.querySelectorAll('tr')].slice(1).map((tr) => tr.textContent);
  assert.equal(rows.length, 3, JSON.stringify(rows));
  // The class's own row: each action's share and average value, the mix's value and the class's equity.
  assert.match(rows[0], /^클래스 평균25% · 1\.0075% · 2\.00\+1\.5082\.8%$/);
  assert.match(rows[1], /전략 없음/);
  assert.equal(rows[1].includes('이 자리에서 가질 수 없음'), false, rows[1]);
  assert.ok(rows[1].includes(categoryLabel('made', 'full-house')) && rows[1].includes('100.0%'), rows[1]);
  assert.ok(rows[2].includes('+1.75') && rows[2].endsWith('값 없음'), rows[2]);
  // (The class's row is the class's: its combo with a strategy plays otherwise, r5.)
  assert.ok(rows[2].includes('50% · 3.00') && rows[2].includes('50% · 4.00'), rows[2]);
});

test('the equity view picked while a node read without them is out: the node read then has its equities read, and none is said of a value not read (r4 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  // (As the service answers them: a deal or the hand's end has no views — what they read of it is empty, and no equities.)
  svc.answers['/api/lab/node'] = (body, query) => {
    const said = base(body, query);
    return said.ok && said.node.kind !== 'decision' ? { ...said, ...(body.extra ? { extra: {} } : {}), ...(body.equity ? { equity: null } : {}) } : said;
  };
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.ok(state.more?.equity);
  page.press('전략');
  await page.settled();
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && JSON.stringify(body?.path) === '[0]' && body?.equity === undefined);
  const going = page.controller.descend(0);
  await held.reached;
  // The node on screen still has its equities: picking the view asks for nothing yet.
  const asked = page.svc.sent('/api/lab/node').length;
  page.press('에퀴티');
  await Promise.resolve();
  assert.equal(page.svc.sent('/api/lab/node').length, asked);
  const again = page.svc.hold((route, body) => route === '/api/lab/node' && JSON.stringify(body?.path) === '[0]' && body?.equity === true);
  held.go();
  await again.reached;
  // The node came without them: until they do, the view says they are on their way — not "none" for every class.
  assert.deepEqual([state.path, state.more?.equity ?? null], [[0], null]);
  assert.ok(page.view().includes(LAB_VIEWS_READING_KO), page.view());
  assert.equal(page.$('lab-view').querySelector('[data-lab-cell^="node:equity:"]'), null);
  again.go();
  await going;
  await page.settled();
  assert.deepEqual(state.path, [0]);
  const last = page.svc.sent('/api/lab/node').at(-1).body;
  assert.deepEqual([last.path, last.extra, last.equity], [[0], true, true], JSON.stringify(last));
  assert.ok(state.more?.equity?.classes, 'the equities of the node on screen');
  assert.equal(page.$('lab-view').querySelector('[data-lab-cell="node:equity:AA"]').getAttribute('aria-label'), 'AA: 승률 83%');
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false);
  // (A deal or the hand's end has no views to read: the equity view asks nothing of it, and reads it once.)
  const reads = page.svc.sent('/api/lab/node').length;
  await page.controller.descend(1);
  await page.settled();
  assert.equal(state.node.kind, 'chance');
  assert.equal(page.svc.sent('/api/lab/node').length, reads + 1, 'one read of the deal');
});

test('the trainer record\'s trends unreadable: the answers kept apart, read from their own file, are said all the same (r4 of #445 PR-D)', async (t) => {
  const svc = viewsService({ answers: { '/api/lab/trainer-history': () => ({ ok: true, available: false, reason: 'corrupt', flopIcm: { answers: 3 } }) } });
  const page = await open(t, { svc });
  page.$('tab-trainer').click();
  await page.settled();
  if (!page.svc.sent('/api/lab/trainer-history').length) { await page.controller.loadHistory(); await page.settled(); }
  assert.ok(page.view().includes('기록을 읽을 수 없습니다.'), page.view());
  assert.ok(page.view().includes('플랍·토너먼트($EV) 스팟의 답 3개는 따로 남겼고 위 추세에 넣지 않았습니다.'), page.view());
});

test('the trainer record\'s card has the flop\'s and the tournament\'s answers each in a section of its own, under the trends of the rest (#543)', async (t) => {
  const part = (gapShare) => ({ available: true, period: '7d', totals: { answers: 1, comparable: 1, excluded: { otherVersion: 0, edited: 0, incomparable: 0, unconverged: 0 } },
    metrics: { answers: 1, meanGapShare: gapShare, closeShare: 0, bands: { close: 0, clear: 1, wide: 0 } }, byDay: [{ date: '2026-12-01', answers: 1, comparable: 1, meanGapShare: gapShare, closeShare: 0 }],
    byKind: [{ street: 'flop', potType: 'srp', seat: 'ip', answers: 1, comparable: 1, meanGapShare: gapShare, closeShare: 0 }], byTree: [{ tree: 'minimal', answers: 1, comparable: 1, meanGapShare: gapShare, closeShare: 0 }],
    retention: { kept: 1, dropped: 0, lastDroppedAt: null, oldestKeptAt: null, oldestKeptDate: '2026-12-01', skippedRows: 0 } });
  const svc = viewsService({ answers: { '/api/lab/trainer-history': () => ({ ok: true, ...part(0.01), flopIcm: { answers: 2, flop: part(0.02), tournament: part(1.5), retention: { dropped: 5, lastDroppedAt: '2026-12-01T00:00:00.000Z', skippedRows: 0 } } }) } });
  const page = await open(t, { svc });
  page.$('tab-trainer').click();
  await page.settled();
  if (!page.svc.sent('/api/lab/trainer-history').length) { await page.controller.loadHistory(); await page.settled(); }
  const card = page.$('lab-view').querySelectorAll('.lab-history')[0];
  const titles = card.querySelectorAll('.lab-history-section');
  assert.deepEqual([...titles].map((title) => title.textContent), ['플랍 스팟(칩 EV) 답', '토너먼트($EV) 스팟 답']);
  assert.deepEqual(card.querySelectorAll('.lab-history-section-headline').length, 2);
  const text = card.textContent;
  assert.ok(text.indexOf('평균 차이 팟의 1.0%') < text.indexOf('위 추세와 섞지 않고') && text.indexOf('위 추세와 섞지 않고') < text.indexOf('플랍 스팟(칩 EV) 답'), 'the first record\'s trends, then what is kept apart');
  assert.ok(text.indexOf('평균 차이 팟의 2.0%') > text.indexOf('플랍 스팟(칩 EV) 답') && text.indexOf('평균 차이 팟의 2.0%') < text.indexOf('토너먼트($EV) 스팟 답'));
  assert.ok(text.indexOf('평균 차이 각자 몫의 팟 값의 150.0%') > text.indexOf('토너먼트($EV) 스팟 답'));
  assert.equal(text.split(LAB_HISTORY_PRIZE_SHARE_KO).length, 2, 'once, of the tournament\'s');
  assert.ok(text.includes('따로 남긴 기록에서 오래되어 지운 행 5개'));
});

test('an equity refused for its cost on screen goes with the views when the solve is heard to have failed (r4 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  const COST = { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 3000, limit: 2000 };
  svc.answers['/api/lab/node'] = (body, query) => (body.equity && !svc.failed ? { ok: false, ...COST } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  page.press('에퀴티');
  await page.settled();
  const said = labError(COST.code, COST);
  assert.ok(page.view().includes(said), page.view());
  assert.ok(page.controller.state.equityRefused);
  // The solve failed, heard in a read's answer: how long its equities would take goes with the rest of what the views said.
  page.svc.failed = true;
  await page.controller.descend(0);
  await page.settled();
  assert.equal(page.controller.state.equityRefused, null);
  assert.equal(page.view().includes(said), false, page.view());
});

test('the equities re-read for a node that came without them, left with the tab and come back to: read again, and shown (r5 of #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  page.press('전략');
  await page.settled();
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && JSON.stringify(body?.path) === '[0]' && body?.equity === undefined);
  const going = page.controller.descend(0);
  await held.reached;
  page.press('에퀴티');
  const again = page.svc.hold((route, body) => route === '/api/lab/node' && JSON.stringify(body?.path) === '[0]' && body?.equity === true);
  held.go();
  await again.reached;
  // The re-read is out, and the tab is left: its answer is not shown.
  page.$('tab-trainer').click();
  again.go();
  await going;
  await page.settled();
  const reads = page.svc.sent('/api/lab/node').length;
  page.$('tab-spot').click();
  await page.settled();
  // Back on the tab, the node kept on screen without its equities: they are read now, once, and shown.
  const fresh = page.svc.sent('/api/lab/node').slice(reads).map((request) => request.body);
  assert.deepEqual(fresh.map((body) => [body.path, body.extra, body.equity]), [[[0], true, true]], JSON.stringify(fresh));
  assert.deepEqual(state.path, [0]);
  assert.ok(state.more?.equity?.classes, 'the equities of the node on screen');
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
  assert.equal(page.$('lab-view').querySelector('[data-lab-cell="node:equity:AA"]').getAttribute('aria-label'), 'AA: 승률 83%');
});

test('an equity refused for its cost is of the class it was asked with: another class, or none, asks for its own (r5 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  const COST = { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 2101, limit: 2000 };
  // The equities of AA's combos one by one are what tips the work over: AA is refused, the node and KQs are not.
  svc.answers['/api/lab/node'] = (body, query) => (body.equity && body.detail === 'AA' ? { ok: false, ...COST } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  const said = labError(COST.code, COST);
  page.press('에퀴티');
  await page.settled();
  assert.ok(state.more?.equity?.classes);
  await page.controller.select('AA');
  await page.settled();
  assert.equal(state.detail, 'AA');
  assert.ok(page.view().includes(said), page.view());
  // The class closed: the node with no class open asks for its equities again, and the refusal of AA's is not said.
  let reads = page.svc.sent('/api/lab/node').length;
  await page.controller.select('AA');
  await page.settled();
  assert.equal(state.detail, null);
  let fresh = page.svc.sent('/api/lab/node').slice(reads).map((request) => request.body);
  assert.deepEqual(fresh.map((body) => [body.detail ?? null, body.equity ?? false]), [[null, true]], JSON.stringify(fresh));
  assert.equal(page.view().includes(said), false, page.view());
  assert.ok(state.more?.equity?.classes);
  // AA refused again, its read without equities held, and KQs picked meanwhile: KQs asks for its own equities.
  await page.controller.select('AA');
  await page.settled();
  assert.ok(page.view().includes(said));
  await page.controller.select('AA');
  await page.settled();
  const fallback = page.svc.hold((route, body) => route === '/api/lab/node' && body?.detail === 'AA' && body?.equity === undefined);
  const refused = page.controller.select('AA');
  await fallback.reached;
  reads = page.svc.sent('/api/lab/node').length;
  const other = page.controller.select('KQs');
  fallback.go();
  await refused;
  await other;
  await page.settled();
  assert.equal(state.detail, 'KQs');
  fresh = page.svc.sent('/api/lab/node').slice(reads).map((request) => request.body);
  assert.deepEqual(fresh.map((body) => [body.detail ?? null, body.equity ?? false]), [['KQs', true]], JSON.stringify(fresh));
  assert.equal(page.view().includes(said), false, page.view());
});

test('a turn or river solve heard to be gone through the range editor (its spot unknown): what the views read goes at once, and is not shown again without a read (r5 of #445 PR-D)', async (t) => {
  for (const route of ['/api/lab/spot-ranges', '/api/lab/spot-edit']) {
    const svc = viewsService();
    const base = svc.answers['/api/lab/node'];
    let gone = false;
    // (As the service answers once the solve is replaced: it knows neither the solve nor, 16 spots later, its spot.)
    svc.answers['/api/lab/node'] = (body, query) => (gone ? { ok: false, code: 'LAB_NOT_FOUND' } : base(body, query));
    const page = await open(t, { svc });
    await riverSolved(page);
    const { state } = page.controller;
    page.press('에퀴티');
    await page.settled();
    assert.ok(state.more?.equity?.classes, route);
    if (route === '/api/lab/spot-edit') {
      page.controller.openEditor();
      await page.settled();
      page.controller.resetAll();
    }
    gone = true;
    page.svc.refusals[route] = { ok: false, code: 'LAB_NOT_FOUND' };
    const reads = page.svc.sent('/api/lab/node').length;
    await (route === '/api/lab/spot-ranges' ? page.controller.openEditor() : page.controller.submitEdit());
    assert.equal(page.svc.sent(route).at(-1)?.body?.spotId, 'spot-1', route);
    // Heard in the editor's answer, before anything else is read: the values are off the page, the node is not (as on main).
    assert.equal(page.svc.sent('/api/lab/node').length, reads, route);
    assert.deepEqual([state.more, state.equityRefused], [null, null], route);
    assert.equal(page.$('lab-view').querySelector('[data-lab-cell="node:equity:AA"]')?.getAttribute('aria-label') ?? null, null, `${route}: ${page.view()}`);
    assert.match(page.view(), /팟 40\d{3}BB/, route);
    // Another view shows none of them either: what it asks for is read, and that read hears the solve gone.
    page.press('EV');
    await page.settled();
    assert.equal(page.$('lab-view').querySelector('[data-lab-cell="node:ev:AA"]')?.getAttribute('aria-label') ?? null, null, `${route}: ${page.view()}`);
    assert.equal(state.more, null, route);
  }
});

test('a trainer answer that hears the solve failed (it names its question, not the solve): what the views read of that solve goes, the spot tab\'s too (r5 of #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  page.$('tab-trainer').click();
  await page.settled();
  assert.ok(state.question, page.view());
  assert.ok(state.more?.equity?.classes, 'the spot tab\'s views are kept while the trainer is on screen');
  page.svc.refusals['/api/lab/answer'] = { ok: false, code: 'LAB_FAILED' };
  await page.controller.answer(0);
  const sent = page.svc.sent('/api/lab/answer').at(-1).body;
  assert.equal('solveId' in sent, false, JSON.stringify(sent));
  assert.deepEqual([state.more, state.equityRefused], [null, null]);
});

// ---------------------------------------------------------------- r6 of the implementation review
const equityCell = (page, cls = 'AA') => page.$('lab-view').querySelector(`[data-lab-cell="node:equity:${cls}"]`)?.getAttribute('aria-label') ?? null;
const viewsAgain = (page) => page.$('lab-view').querySelector('[data-lab="views-again"]');
const handAgain = (page) => page.$('lab-view').querySelector('[data-lab="hand-again"]');

test('a push/fold start that names the turn or river solve on screen, failing after the service let that solve go: the spot tab shows none of its views without a read (r6 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  let retired = false;
  // (As the service does: the solve named in `replace` is let go before the push/fold worker starts, and that worker dies
  // starting. The service knows the river solve no more.)
  svc.answers['/api/lab/node'] = (body, query) => (retired ? { ok: false, code: 'LAB_NOT_FOUND' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.equal(equityCell(page), 'AA: 승률 83%');
  svc.answers['/api/lab/pushfold-solve'] = () => { retired = true; return { ok: false, code: 'LAB_FAILED' }; };
  await page.controller.setMode('pushfold');
  await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/pushfold-solve').at(-1).body.replace, 'solve-1');
  page.$('tab-spot').click();
  await page.settled();
  assert.equal(state.more, null);
  assert.equal(equityCell(page), null, page.view());
});

test('a push/fold start that names the turn or river solve on screen, refused before anything was let go: back on the spot tab its views are read again, and shown (r6 of #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  page.svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: false, code: 'PFLAB_INVALID' });
  await page.controller.setMode('pushfold');
  await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await page.settled();
  page.$('tab-spot').click();
  await page.settled();
  assert.ok(state.more?.equity?.classes, 'the equities of the solve that is still live');
  assert.equal(equityCell(page), 'AA: 승률 83%', page.view());
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
});

test('a view whose values went with the solve heard gone (the range editor): it does not say they are on their way, it says why, with its own way to read them again (r6 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  let gone = false;
  svc.answers['/api/lab/node'] = (body, query) => (gone ? { ok: false, code: 'LAB_NOT_FOUND' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  gone = true;
  page.svc.refusals['/api/lab/spot-ranges'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await page.controller.openEditor();
  await page.settled();
  assert.equal(state.more, null);
  assert.match(page.view(), /팟 40\d{3}BB/, 'the node stays, as on main');
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
  assert.ok(page.view().includes(labError('LAB_NOT_FOUND')), page.view());
  assert.ok(viewsAgain(page), page.view());
  // Read again: the read hears the solve gone, and the node goes as on main.
  const reads = page.svc.sent('/api/lab/node').length;
  viewsAgain(page).click();
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/node').length, reads + 1);
  assert.equal(state.node, null);
});

test('a views read that failed (busy, or the connection lost and back): the view does not say it is on its way, it says why, and reads again by its own button (r6 of #445 PR-D)', async (t) => {
  for (const how of ['LAB_BUSY', 'CONNECTION']) {
    const svc = viewsService();
    const base = svc.answers['/api/lab/node'];
    let failing = false;
    svc.answers['/api/lab/node'] = (body, query) => {
      if (failing && body.equity) { if (how === 'CONNECTION') throw new Error('the connection dropped'); return { ok: false, code: how }; }
      return base(body, query);
    };
    const page = await open(t, { svc });
    await riverSolved(page);
    const { state } = page.controller;
    failing = true;
    page.press('에퀴티');
    await page.settled();
    assert.equal(state.more?.equity ?? null, null, how);
    // (Of a lost connection: a gate check that the service answers takes the notice that said so off the page.)
    if (how === 'CONNECTION') { page.checkGate(); await page.settled(); assert.equal(state.readError, null, how); }
    assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, `${how}: ${page.view()}`);
    assert.ok(page.view().includes(labError(how)), `${how}: ${page.view()}`);
    assert.ok(viewsAgain(page), how);
    failing = false;
    viewsAgain(page).click();
    await page.settled();
    assert.equal(equityCell(page), 'AA: 승률 83%', `${how}: ${page.view()}`);
    assert.equal(viewsAgain(page), null, how);
  }
});

test('a view says its values are on their way only for a read of that very view: a class read out for a node whose equities failed does not make the node\'s view say so (r6 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  let busy = false;
  svc.answers['/api/lab/node'] = (body, query) => (busy && body.equity && !body.detail ? { ok: false, code: 'LAB_BUSY' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  busy = true;
  page.press('에퀴티');
  await page.settled();
  assert.ok(page.view().includes(labError('LAB_BUSY')), page.view());
  // AA picked, its read held: the node on screen is still the one without a class, and its equities are not being read.
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.detail === 'AA');
  const picked = page.controller.select('AA');
  await held.reached;
  assert.equal(state.detail, null);
  // (Whatever paints the page meanwhile.)
  page.controller.repaint();
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
  assert.ok(page.view().includes(labError('LAB_BUSY')), page.view());
  held.go();
  await picked;
  await page.settled();
  assert.equal(state.detail, 'AA');
  assert.ok(state.more?.equity?.classes);
});

test('a tournament answer\'s own read refused busy, a class opened in its feedback since: why stays said, with its own way to read it again (r6 of #445 PR-D)', async (t) => {
  const svc = tournamentService();
  const base = svc.answers['/api/lab/node'];
  let busy = false;
  svc.answers['/api/lab/node'] = (body, query) => (busy && body.hand ? { ok: false, code: 'LAB_BUSY' } : base(body, query));
  const page = await open(t, { svc });
  page.pick('f-street', 'river');
  page.pick('f-utility', 'icm');
  page.$('spot-form').dispatch('submit');
  await page.settled();
  svc.icm = true;
  svc.at(40, 'done');
  await page.poll();
  page.$('tab-trainer').click();
  await page.settled();
  const { state } = page.controller;
  busy = true;
  page.press('체크');
  await page.settled();
  assert.ok(state.feedback);
  assert.equal(state.feedbackMore, null);
  await page.controller.selectFeedback('AA');
  await page.settled();
  assert.equal(state.feedbackDetail, 'AA');
  assert.ok(page.view().includes(labError('LAB_BUSY')), page.view());
  assert.ok(handAgain(page), page.view());
  busy = false;
  handAgain(page).click();
  await page.settled();
  assert.equal(state.feedbackMore?.potValue, POT_VALUE);
  for (const line of gradeView(GRADED(0), { icm: true, potValue: POT_VALUE }).lines) assert.ok(page.view().includes(line), `${line}\n${page.view()}`);
  assert.equal(handAgain(page), null);
});

test('a views read waiting its turn in the queue (behind a gate check on its way) is on its way: the view says so until its values come (r6 of #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  const gate = page.svc.hold((route) => route === '/api/lab/gate');
  const checked = page.controller.checkGate();
  await gate.reached;
  const reads = page.svc.sent('/api/lab/node').length;
  page.press('에퀴티');
  await Promise.resolve();
  // Not sent yet (the gate check holds the queue), and said to be on its way.
  assert.equal(page.svc.sent('/api/lab/node').length, reads);
  assert.equal(state.more?.equity ?? null, null);
  assert.ok(page.view().includes(LAB_VIEWS_READING_KO), page.view());
  assert.equal(viewsAgain(page), null);
  gate.go();
  await checked;
  await page.settled();
  assert.equal(equityCell(page), 'AA: 승률 83%', page.view());
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
});

test('the tab come back to with a node whose equities were left with it: their re-read, waiting its turn, is said to be on its way (r6 of #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  page.press('전략');
  await page.settled();
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && JSON.stringify(body?.path) === '[0]' && body?.equity === undefined);
  const going = page.controller.descend(0);
  await held.reached;
  page.press('에퀴티');
  const again = page.svc.hold((route, body) => route === '/api/lab/node' && JSON.stringify(body?.path) === '[0]' && body?.equity === true);
  held.go();
  await again.reached;
  page.$('tab-trainer').click();
  again.go();
  await going;
  await page.settled();
  assert.equal(state.more?.equity ?? null, null);
  // Back on the tab while a gate check holds the queue: the re-read waits its turn, and the view says it is on its way.
  const gate = page.svc.hold((route) => route === '/api/lab/gate');
  const checked = page.controller.checkGate();
  await gate.reached;
  page.$('tab-spot').click();
  await Promise.resolve();
  assert.ok(page.view().includes(LAB_VIEWS_READING_KO), page.view());
  assert.equal(viewsAgain(page), null);
  gate.go();
  await checked;
  await page.settled();
  assert.equal(equityCell(page), 'AA: 승률 83%', page.view());
});

// Round 7: what a view says while its values are not on the page, through supersessions, losses and refusals one after another.
const missedSay = (code, answer) => `${LAB_VIEWS_MISSED_KO} ${labError(code, answer)}`;

test('a views read made again and superseded by a click while it waits its turn: the view does not say it is on its way, it says why, with its own button (r7 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  let busy = true;
  svc.answers['/api/lab/node'] = (body, query) => (busy && body.equity && JSON.stringify(body.path) === '[]' ? { ok: false, code: 'LAB_BUSY' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.ok(viewsAgain(page), page.view());
  const gate = page.svc.hold((route) => route === '/api/lab/gate');
  const checked = page.controller.checkGate();
  await gate.reached;
  viewsAgain(page).click();
  await Promise.resolve();
  assert.ok(page.view().includes(LAB_VIEWS_READING_KO), page.view());
  const reads = page.svc.sent('/api/lab/node').length;
  // "After this action", clicked while the read again waits: that read will be skipped, and the node on screen says so.
  const going = page.controller.descend(0);
  // (Painted at the click, before anything else paints the page.)
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
  page.controller.repaint();
  assert.deepEqual(state.path, []);
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
  assert.ok(page.view().includes(missedSay('LAB_BUSY')), page.view());
  assert.ok(viewsAgain(page), page.view());
  busy = false;
  gate.go();
  await checked;
  await going;
  await page.settled();
  const fresh = page.svc.sent('/api/lab/node').slice(reads).map((request) => request.body);
  assert.deepEqual(fresh.map((body) => JSON.stringify(body.path)), ['[0]'], JSON.stringify(fresh));
  assert.deepEqual(state.path, [0]);
});

test('a view whose read failed and waits for the user: the page come back reads what it shows behind a gate check, and that view does not say it is on its way (r7 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  svc.answers['/api/lab/node'] = (body, query) => (body.equity ? { ok: false, code: 'LAB_BUSY' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.ok(page.view().includes(missedSay('LAB_BUSY')), page.view());
  page.controller.hide();
  const first = page.svc.hold((route) => route === '/api/lab/gate');
  const second = page.svc.hold((route) => route === '/api/lab/gate');
  const back = page.controller.resume();
  await first.reached;
  const again = page.controller.checkGate();
  first.go();
  await second.reached;
  // The cover is lifted; the tab's read waits behind the second check, and will not read the equities (their retry waits for the user).
  assert.equal(state.veiled, false);
  page.controller.repaint();
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
  assert.ok(page.view().includes(missedSay('LAB_BUSY')), page.view());
  assert.ok(viewsAgain(page), page.view());
  const reads = page.svc.sent('/api/lab/node').length;
  second.go();
  await back;
  await again;
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/node').length, reads, 'nothing read behind the user\'s back');
});

test('a view whose read failed busy, its solve heard gone since (the range editor): it says the solve is gone, not that the service was busy (r7 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  let gone = false;
  svc.answers['/api/lab/node'] = (body, query) => (gone ? { ok: false, code: 'LAB_NOT_FOUND' } : body.equity ? { ok: false, code: 'LAB_BUSY' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.ok(page.view().includes(missedSay('LAB_BUSY')), page.view());
  gone = true;
  page.svc.refusals['/api/lab/spot-ranges'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await page.controller.openEditor();
  await page.settled();
  assert.equal(state.more, null);
  assert.ok(page.view().includes(missedSay('LAB_NOT_FOUND')), page.view());
  assert.equal(page.view().includes(missedSay('LAB_BUSY')), false, page.view());
});

test('the solve heard to have failed through a click on another node: the node on screen keeps saying why its values went, whatever that click\'s retry meets (r7 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  let child = 0;
  svc.answers['/api/lab/node'] = (body, query) => {
    if (JSON.stringify(body.path) !== '[0]') return base(body, query);
    child += 1;
    if (child === 1) return { ok: false, code: 'LAB_FAILED' };
    throw new Error('the connection dropped');
  };
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.equal(equityCell(page), 'AA: 승률 83%');
  await page.controller.descend(0);
  await page.settled();
  assert.deepEqual(state.path, []);
  assert.equal(state.more, null);
  assert.ok(page.view().includes(missedSay('LAB_FAILED')), page.view());
  // The click's own retry goes out, and meets a lost connection: of the node on screen, what was heard of its solve still holds.
  await page.controller.retryRead();
  await page.settled();
  assert.equal(child, 2);
  assert.deepEqual(state.path, []);
  page.controller.repaint();
  assert.ok(page.view().includes(missedSay('LAB_FAILED')), page.view());
  assert.equal(page.view().includes(LAB_VIEWS_UNREAD_KO), false, page.view());
});

test('a views read superseded by a click while on its way, both it and the click\'s read failing: the node that stays on screen says why its values are not there (r7 of #445 PR-D)', async (t) => {
  for (const how of ['LAB_BUSY', 'CONNECTION']) {
    const svc = viewsService();
    const base = svc.answers['/api/lab/node'];
    let failing = false;
    svc.answers['/api/lab/node'] = (body, query) => {
      if (!failing) return base(body, query);
      if (JSON.stringify(body.path) === '[]') return { ok: false, code: 'LAB_BUSY' };
      if (how === 'CONNECTION') throw new Error('the connection dropped');
      return { ok: false, code: how };
    };
    const page = await open(t, { svc });
    await riverSolved(page);
    const { state } = page.controller;
    failing = true;
    const held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.equity === true && JSON.stringify(body?.path) === '[]');
    page.press('에퀴티');
    await held.reached;
    const going = page.controller.descend(0);
    held.go();
    await going;
    await page.settled();
    assert.deepEqual(state.path, [], how);
    assert.equal(state.more?.equity ?? null, null, how);
    page.controller.repaint();
    assert.ok(page.view().includes(missedSay('LAB_BUSY')), `${how}: ${page.view()}`);
    assert.equal(page.view().includes(LAB_VIEWS_UNREAD_KO), false, `${how}: ${page.view()}`);
    assert.ok(viewsAgain(page), how);
  }
});

test('an equity refused for its cost at the node a click goes to, whose read without them then fails: the class on screen keeps its own refusal said (r7 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  const OWN = { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 2500, limit: 2000 };
  const OTHER = { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 2600, limit: 2000 };
  let away = false;
  svc.answers['/api/lab/node'] = (body, query) => {
    if (body.equity && body.detail === 'AA') return { ok: false, ...OWN };
    if (away && body.detail !== 'AA') return body.equity ? { ok: false, ...OTHER } : { ok: false, code: 'LAB_BUSY' };
    return base(body, query);
  };
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  await page.controller.select('AA');
  await page.settled();
  assert.equal(state.detail, 'AA');
  assert.ok(page.view().includes(labError(OWN.code, OWN)), page.view());
  // KK opened: its node is refused its equities for what they would take, and its read without them fails.
  away = true;
  await page.controller.select('KK');
  await page.settled();
  assert.equal(state.detail, 'AA', 'the node of KK did not come');
  assert.ok(page.view().includes(labError(OWN.code, OWN)), page.view());
  assert.equal(page.view().includes(labError(OTHER.code, OTHER)), false, page.view());
  // AA closed, and the same comes of that read: closed all the same (#619). What AA would take goes with it, and the page says that
  // the node's values were not read, with a way to read them again.
  await page.controller.select('AA');
  await page.settled();
  assert.deepEqual([state.detail, state.readError, page.view().includes(labError(OWN.code, OWN))], [null, 'LAB_BUSY', false]);
  assert.ok(page.view().includes(`이 노드의 값을 읽지 못했습니다. ${labError('LAB_BUSY')}`), page.view());
  away = false;
  page.$('lab-retry').click();
  await page.settled();
  assert.deepEqual([state.detail, state.readError, Boolean(state.more?.equity)], [null, null, true]);
  assert.equal(page.view().includes('이 노드의 값을 읽지 못했습니다'), false, page.view());
});

test('the strategy view of a class whose views went (a push/fold start that names the solve): said to be on their way while read, why when that fails, and read again by their own button (r7 of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  let busy = false;
  svc.answers['/api/lab/node'] = (body, query) => (busy ? { ok: false, code: 'LAB_BUSY' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  await page.controller.select('AA');
  await page.settled();
  assert.equal(state.view, 'strategy');
  assert.ok(state.more?.extra?.detail);
  assert.ok(page.view().includes('전략의 값'), page.view());
  page.svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: false, code: 'PFLAB_INVALID' });
  await page.controller.setMode('pushfold');
  await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await page.settled();
  assert.equal(state.more, null);
  // (The read back on the tab is answered busy, once it is let go.)
  busy = true;
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.detail === 'AA');
  page.$('tab-spot').click();
  await held.reached;
  page.controller.repaint();
  assert.equal(state.detail, 'AA');
  assert.ok(page.view().includes(LAB_VIEWS_READING_KO), page.view());
  held.go();
  await page.settled();
  assert.ok(page.view().includes(missedSay('LAB_BUSY')), page.view());
  assert.ok(viewsAgain(page), page.view());
  busy = false;
  viewsAgain(page).click();
  await page.settled();
  assert.ok(page.view().includes('전략의 값'), page.view());
  assert.equal(viewsAgain(page), null);
});

test('a push/fold start that names the turn or river solve on screen: its views go as the start is sent, before its answer (r7 of #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.ok(state.more?.equity?.classes);
  page.svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: false, code: 'PFLAB_INVALID' });
  await page.controller.setMode('pushfold');
  const held = page.svc.hold('/api/lab/pushfold-solve');
  const started = page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await held.reached;
  // (Looked at while the start is held, and said once it is let go: a held request is never left behind.)
  const early = state.more;
  held.go();
  await started;
  await page.settled();
  assert.equal(early, null);
});

// Round 8: a cost refusal's numbers come of the solve's reach, as its values do. When the page itself asks to replace that solve
// (a push/fold start that names it), what its reads met goes with what they read, and is not shown again without a new read.
const COST = { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 3100, limit: 2000 };
/**
 * A played turn decision's comparison with the equity view, whose read "after this action" superseded and which met a refusal
 * for its cost (the click's own read refused busy, so the node stays): the page says that refusal, with its numbers. Then a
 * push/fold start that names the solve, answered as `pushfold(at)` says, and the tab come back to while the hand's flop list is
 * held (the tab's read has begun, and nothing of the solve has been asked for yet). `at.retired`: the service knows the solve no
 * more; `at.failing`: the node reads fail as above.
 */
async function costAfterReplace(t, pushfold) {
  const svc = playedService('turn');
  const base = svc.answers['/api/lab/node'];
  const at = { failing: false, retired: false };
  svc.answers['/api/lab/node'] = (body, query) => {
    if (at.retired) return { ok: false, code: 'LAB_NOT_FOUND' };
    if (!at.failing) return base(body, query);
    if (JSON.stringify(body.path) === '[0]' && body.equity) return { ok: false, ...COST };
    return { ok: false, code: 'LAB_BUSY' };
  };
  svc.answers['/api/lab/pushfold-solve'] = () => pushfold(at);
  const page = await comparedPlayed(t, 'turn', svc);
  const { state } = page.controller;
  assert.deepEqual(state.path, [0]);
  at.failing = true;
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.equity === true && JSON.stringify(body?.path) === '[0]');
  page.press('에퀴티');
  await held.reached;
  const going = page.controller.descend(0);
  held.go();
  await going;
  await page.settled();
  assert.deepEqual(state.path, [0]);
  page.controller.repaint();
  const said = labError(COST.code, COST);
  assert.ok(page.view().includes(said), page.view());
  await page.controller.setMode('pushfold');
  await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/pushfold-solve').at(-1).body.replace, 'solve-1');
  const list = page.svc.hold((route) => route === '/api/lab/hand', { answered: false });
  const reads = page.svc.sent('/api/lab/node').length;
  page.$('tab-mine').click();
  await list.reached;
  page.controller.repaint();
  assert.equal(page.svc.sent('/api/lab/node').length, reads, 'nothing of the solve asked for yet');
  return { page, state, at, list, said, reads };
}

test('a push/fold start that names the turn or river solve on screen, failing after the service let that solve go: the numbers of a cost refusal a superseded read met there are not on screen again (r8 of #445 PR-D)', async (t) => {
  const { page, list, said } = await costAfterReplace(t, (at) => { at.retired = true; return { ok: false, code: 'LAB_STUCK' }; });
  assert.equal(page.view().includes(said), false, page.view());
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
  list.go();
  await page.settled();
  page.controller.repaint();
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
});

test('a push/fold start that names the turn or river solve on screen, refused busy with that solve still there: the numbers go with the request, and back on the tab what is read of the solve is said again (r8 of #445 PR-D)', async (t) => {
  const { page, state, at, list, said, reads } = await costAfterReplace(t, () => ({ ok: false, code: 'LAB_BUSY' }));
  assert.equal(page.view().includes(said), false, page.view());
  at.failing = false;
  list.go();
  await page.settled();
  page.controller.repaint();
  // (The tab's own read, once the hand's flop list is in, reads the views of the node on screen again: r6.)
  assert.ok(page.svc.sent('/api/lab/node').length > reads, 'read again by the tab');
  assert.deepEqual(page.svc.sent('/api/lab/node').at(-1).body.path, [0]);
  assert.ok(state.more?.equity?.classes, page.view());
  assert.equal(viewsAgain(page), null, page.view());
  assert.equal(page.view().includes(said), false, page.view());
});

test('what is remembered of a solve\'s views is told apart by its solve exactly: a node view\'s, the solve\'s own, a trainer question\'s; another solve whose id begins the same is not (r8 of #445 PR-D)', async () => {
  const { reasonOfSolve } = await import('../server/drill-public/lab.js');
  for (const key of ['solve-1|40|[0]|', 'solve-1|40|[0]|AA', 'solve-1|41|*', { solveId: 'solve-1', revision: 40, path: [] }]) assert.equal(reasonOfSolve(key, 'solve-1'), true, JSON.stringify(key));
  for (const key of ['solve-10|40|[0]|', 'solve-10|40|*', 'solve-|40|*', 'solve-1x|40|[]|', { solveId: 'solve-10', revision: 40, path: [] }, null, undefined]) assert.equal(reasonOfSolve(key, 'solve-1'), false, JSON.stringify(key));
});

// The check after round 8: a refusal said from what the reads met, with no values on screen, comes off the screen in the step its
// solve is heard to have failed or is started again, as values do, also when the paint after it fails; and a push/fold start that
// names the solve does not leave its own tab blank while its answer is on the way.
/**
 * A played turn decision's comparison whose read of the views failed (busy), so no values are on screen; then the equity view, whose
 * read a click on the child superseded and which met a refusal for its cost: the view says it, with its numbers, from what that
 * read met alone. `at.failed`: from then on the node reads hear that the solve failed.
 */
async function costAlone(t) {
  const svc = playedService('turn');
  const base = svc.answers['/api/lab/node'];
  const at = { failing: true, failed: false };
  svc.answers['/api/lab/node'] = (body, query) => {
    if (at.failed) return { ok: false, code: 'LAB_FAILED' };
    if (!at.failing) return base(body, query);
    if (JSON.stringify(body.path) === '[0]' && body.equity) return { ok: false, ...COST };
    return { ok: false, code: 'LAB_BUSY' };
  };
  const page = await comparedPlayed(t, 'turn', svc);
  const { state } = page.controller;
  assert.deepEqual([state.path, state.more], [[0], null]);
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.equity === true && JSON.stringify(body?.path) === '[0]');
  page.press('에퀴티');
  await held.reached;
  const going = page.controller.descend(0);
  held.go();
  await going;
  await page.settled();
  page.controller.repaint();
  assert.deepEqual([state.path, state.more, state.equityRefused], [[0], null, null]);
  assert.ok(page.view().includes(labError(COST.code, COST)) && page.view().includes('약 3.1초'), page.view());
  return { page, state, at };
}

test('a cost refusal said from what a superseded read met, with no values on screen: a read that hears the solve failed takes its numbers off the screen in that step, also when the paint after it fails (r8 check of #445 PR-D)', async (t) => {
  const { page, at } = await costAlone(t);
  const mend = page.breakPaint();
  at.failed = true;
  await page.controller.descend(0);
  await page.settled();
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
  mend();
  await page.settled();
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
});

test('a cost refusal said from what a superseded read met, with no values on screen: the solve asked to go on takes its numbers off the screen as the request goes, also when the paint then fails (r8 check of #445 PR-D)', async (t) => {
  const { page } = await costAlone(t);
  assert.equal(page.$('solve-more').hidden, false);
  const mend = page.breakPaint();
  // (A turn's or a river's solve goes on as it is started, by its spot: the start is held before the service has it.)
  const held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined, { answered: false });
  // (Let go in the body, failing or not: with a paint left broken the harness's own after-hook fails first, and the start held
  // would keep the process alive.)
  try {
    page.$('solve-more').click();
    await held.reached;
    assert.equal(page.view().includes('약 3.1초'), false, page.view());
    mend({ paint: false });
  } finally { held.go(); }
  await page.settled();
  page.controller.repaint();
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
});

// The closed check after round 8: what the views say from what the reads met, with no values on screen, comes off the screen in
// the step the solve is heard gone through the range editor too (the spot unknown to the service), whatever paints next.
test('a cost refusal said from what a superseded read met, with no values on screen: the solve heard gone through the range editor takes its numbers off the screen in that step, also when the paint after it fails (r8 closed check of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  const at = { failing: false };
  svc.answers['/api/lab/node'] = (body, query, s, b) => {
    if (!at.failing) return base(body, query, s, b);
    if (JSON.stringify(body.path) === '[]' && body.equity) return { ok: false, ...COST };
    return { ok: false, code: 'LAB_BUSY' };
  };
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  // A read heard the solve fail: what the views read of it went, and the node stayed (as on main).
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
  await page.controller.descend(0);
  await page.settled();
  assert.deepEqual([state.path, state.more], [[], null]);
  // Then the equity view, whose read a click on the child superseded and which met a refusal for its cost (the click's own read
  // refused busy, so the node stays): the view says that refusal, with its numbers, from what that read met alone.
  at.failing = true;
  const held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.equity === true && JSON.stringify(body?.path) === '[]');
  page.press('에퀴티');
  await held.reached;
  const going = page.controller.descend(0);
  held.go();
  await going;
  await page.settled();
  page.controller.repaint();
  assert.deepEqual([state.path, state.more, state.equityRefused], [[], null, null]);
  assert.ok(page.view().includes(labError(COST.code, COST)) && page.view().includes('약 3.1초'), page.view());
  // The range editor's answer says the spot is unknown (its solve is gone), and the paint after it fails.
  page.svc.refusals['/api/lab/spot-ranges'] = { ok: false, code: 'LAB_NOT_FOUND' };
  const reply = page.svc.hold('/api/lab/spot-ranges');
  const opening = page.controller.openEditor();
  // (Let go in the body, failing or not: a held reply would keep the process alive.)
  try {
    await reply.reached;
    const mend = page.breakPaint();
    reply.go();
    await opening;
    assert.equal(page.svc.sent('/api/lab/spot-ranges').at(-1)?.body?.spotId, 'spot-1');
    assert.equal(page.view().includes('약 3.1초'), false, page.view());
    mend();
  } finally { reply.go(); }
  await page.settled();
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
  assert.ok(page.view().includes(missedSay('LAB_NOT_FOUND')), page.view());
});

test('a push/fold start that names the solve whose trainer answer\'s read failed: while its answer is on the way, the push/fold tab still says what to do (r8 check of #445 PR-D)', async (t) => {
  const svc = viewsService();
  const base = svc.answers['/api/lab/node'];
  svc.answers['/api/lab/node'] = (body, query, s, b) => (body.hand ? { ok: false, code: 'LAB_BUSY' } : base(body, query, s, b));
  svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: false, code: 'LAB_BUSY' });
  const page = await open(t, { svc });
  await riverSolved(page);
  page.$('tab-trainer').click();
  await page.settled();
  await page.controller.answer(0);
  await page.settled();
  assert.ok(page.svc.sent('/api/lab/node').at(-1).body.hand, 'the answered hand\'s read went out, and failed');
  await page.controller.setMode('pushfold');
  await page.settled();
  const prompt = '스택과 가치 기준을 정하고';
  assert.ok(page.view().includes(prompt), page.view());
  const held = page.svc.hold((route) => route === '/api/lab/pushfold-solve');
  t.after(() => held.go());
  const going = page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await held.reached;
  assert.equal(page.svc.sent('/api/lab/pushfold-solve').at(-1).body.replace, 'solve-1');
  assert.ok(page.view().includes(prompt), page.view());
  held.go();
  await going;
  await page.settled();
});

test('a push/fold start that names the turn or river solve on screen: what its reads met is off the page as the request goes, not as its answer comes — the solve\'s own tab, shown while the answer is on the way, does not say a cost refusal\'s numbers (r8 check of #445 PR-D)', async (t) => {
  const svc = playedService('turn');
  const base = svc.answers['/api/lab/node'];
  const at = { failing: false };
  svc.answers['/api/lab/node'] = (body, query) => {
    if (!at.failing) return base(body, query);
    if (JSON.stringify(body.path) === '[0]' && body.equity) return { ok: false, ...COST };
    return { ok: false, code: 'LAB_BUSY' };
  };
  svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: false, code: 'LAB_BUSY' });
  const page = await comparedPlayed(t, 'turn', svc);
  at.failing = true;
  const read = page.svc.hold((route, body) => route === '/api/lab/node' && body?.equity === true && JSON.stringify(body?.path) === '[0]');
  page.press('에퀴티');
  await read.reached;
  const going = page.controller.descend(0);
  read.go();
  await going;
  await page.settled();
  page.controller.repaint();
  assert.ok(page.view().includes('약 3.1초'), page.view());
  await page.controller.setMode('pushfold');
  await page.settled();
  const held = page.svc.hold((route) => route === '/api/lab/pushfold-solve');
  t.after(() => held.go());
  const started = page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await held.reached;
  assert.equal(page.svc.sent('/api/lab/pushfold-solve').at(-1).body.replace, 'solve-1');
  // (Every paint of the tab counts, the first one at the click too: it is made before the tab's own read is queued.)
  const from = page.views.length;
  page.$('tab-mine').click();
  const painted = page.views.slice(from);
  assert.ok(painted.length > 0, 'the tab was painted');
  assert.equal(painted.some((text) => text.includes('약 3.1초')), false, painted.join('\n---\n'));
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
  page.controller.repaint();
  assert.equal(page.view().includes('약 3.1초'), false, page.view());
  held.go();
  await started;
  await page.settled();
});

// The preflop tab (#498, merged in): a preflop start may name the turn or river solve on screen as the one it replaces, as a
// push/fold start may, and the service lets that solve go before its start as well. What the views read of it goes as it does for
// a push/fold start (design 10): the four push/fold cases above, for a preflop start.
const PREFLOP_PRESETS = { ...VIEWS, preflop: { seats: { min: 2, max: 9 }, stacksBb: { min: 15, max: 100 }, ante: { min: 10, max: 100 },
  deadlines: { headsUp: 60_000, more: 480_000, graceMs: 60_000 } } };
const PREFLOP_INPUT = { seats: 2, stacksBb: [100, 100], anteBbPercent: 0, payouts: null };

test('a preflop start answered LAB_OCCUPIED by another solve than the one on screen: what the views read of it goes (the preflop tab merged into #445 PR-D)', async (t) => {
  for (const [named, goes] of [['solve-9', true], ['solve-1', false]]) {
    const page = await open(t, { svc: viewsService({ presets: PREFLOP_PRESETS }) });
    await riverSolved(page);
    page.press('에퀴티');
    await page.settled();
    assert.ok(page.controller.state.more?.equity);
    page.svc.refusals['/api/lab/preflop-solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: named, spotId: 'spot-9', street: 'river' } };
    await page.controller.setMode('preflop');
    await page.controller.preStart(PREFLOP_INPUT);
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/preflop-solve').at(-1).body.replace, 'solve-1');
    assert.equal(page.controller.state.pre.occupied?.id, named);
    // (Of another solve in the place, the page says so in the views' place; of the one on screen, still there, the spot tab reads
    // them again as it shows it.)
    assert.equal(page.controller.state.more, null, named);
    assert.equal(page.controller.viewWait(`solve-1|40|${JSON.stringify(page.controller.state.path)}|`).missed?.code ?? null, goes ? 'LAB_OCCUPIED' : null, named);
    if (goes) continue;
    page.$('tab-spot').click();
    await page.settled();
    assert.ok(page.controller.state.more?.equity?.classes, named);
  }
});

test('a preflop start that names the turn or river solve on screen, failing after the service let that solve go: the spot tab shows none of its views without a read (the preflop tab merged into #445 PR-D)', async (t) => {
  const svc = viewsService({ presets: PREFLOP_PRESETS });
  const base = svc.answers['/api/lab/node'];
  let retired = false;
  // (As the service does: the solve named in `replace` is let go before the preflop solve starts, and that start fails. The
  // service knows the river solve no more.)
  svc.answers['/api/lab/node'] = (body, query) => (retired ? { ok: false, code: 'LAB_NOT_FOUND' } : base(body, query));
  const page = await open(t, { svc });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.equal(equityCell(page), 'AA: 승률 83%');
  svc.answers['/api/lab/preflop-solve'] = () => { retired = true; return { ok: false, code: 'LAB_FAILED' }; };
  await page.controller.setMode('preflop');
  await page.controller.preStart(PREFLOP_INPUT);
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/preflop-solve').at(-1).body.replace, 'solve-1');
  page.$('tab-spot').click();
  await page.settled();
  assert.equal(state.more, null);
  assert.equal(equityCell(page), null, page.view());
});

test('a preflop start that names the turn or river solve on screen, refused before anything was let go: back on the spot tab its views are read again, and shown (the preflop tab merged into #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService({ presets: PREFLOP_PRESETS }) });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  page.svc.answers['/api/lab/preflop-solve'] = () => ({ ok: false, code: 'PREFLOP_UNSUPPORTED', reason: 'payouts' });
  await page.controller.setMode('preflop');
  await page.controller.preStart(PREFLOP_INPUT);
  await page.settled();
  const reads = page.svc.sent('/api/lab/node').filter(({ body }) => body?.equity === true).length;
  page.$('tab-spot').click();
  await page.settled();
  assert.ok(page.svc.sent('/api/lab/node').filter(({ body }) => body?.equity === true).length > reads, 'its equities read again');
  assert.ok(state.more?.equity?.classes, 'the equities of the solve that is still live');
  assert.equal(equityCell(page), 'AA: 승률 83%', page.view());
  assert.equal(page.view().includes(LAB_VIEWS_READING_KO), false, page.view());
});

test('a preflop start that names the turn or river solve on screen: its views go as the start is sent, before its answer (the preflop tab merged into #445 PR-D)', async (t) => {
  const page = await open(t, { svc: viewsService({ presets: PREFLOP_PRESETS }) });
  await riverSolved(page);
  const { state } = page.controller;
  page.press('에퀴티');
  await page.settled();
  assert.ok(state.more?.equity?.classes);
  page.svc.answers['/api/lab/preflop-solve'] = () => ({ ok: false, code: 'PREFLOP_UNSUPPORTED', reason: 'payouts' });
  await page.controller.setMode('preflop');
  const held = page.svc.hold('/api/lab/preflop-solve');
  const started = page.controller.preStart(PREFLOP_INPUT);
  await held.reached;
  assert.equal(page.svc.sent('/api/lab/preflop-solve').at(-1).body.replace, 'solve-1');
  // (Looked at while the start is held, and said once it is let go: a held request is never left behind.)
  const early = state.more;
  held.go();
  await started;
  await page.settled();
  assert.equal(early, null);
});

test('the spot tab, a class open, whose views went with a failure: the opponent\'s view reads the node again, without the class, and so does its own "read again" (#574)', async (t) => {
  // (That view has no class: a read asked with one is not sent, and the page stayed without the views.)
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  await page.controller.select('AA');
  await page.settled();
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
  page.press('에퀴티');
  await page.settled();
  assert.deepEqual([state.more, state.detail], [null, 'AA'], 'its views went with the failure, the class did not');
  const reads = () => page.svc.sent('/api/lab/node').map((request) => request.body);
  let before = reads().length;
  // Refused for now: the view says so, with a way to read again of its own, and that way works.
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' };
  page.press('상대 레인지');
  await page.settled();
  assert.deepEqual(reads().slice(before), [{ solveId: 'solve-1', revision: 40, path: [], extra: true }]);
  assert.equal(state.more, null);
  before = reads().length;
  page.$('lab-retry').click();
  await page.settled();
  assert.deepEqual(reads().slice(before), [{ solveId: 'solve-1', revision: 40, path: [], extra: true }]);
  assert.ok(state.more?.extra, 'its values are on the page again');
  // The class is still the one open, with its combos: back on the strategy they are there, and what the views say of them is read.
  before = reads().length;
  page.press('전략');
  assert.equal(state.detail, 'AA');
  assert.ok(state.node.detail?.length > 0, 'its combos did not go');
  await page.settled();
  assert.deepEqual(reads().slice(before), [{ solveId: 'solve-1', revision: 40, path: [], detail: 'AA', extra: true }]);
  assert.deepEqual([state.detail, Boolean(state.more?.extra?.detail)], ['AA', true]);
  // (Closed by the user it is closed.)
  await page.controller.select('AA');
  await page.settled();
  assert.deepEqual([state.detail, state.node.detail], [null, undefined]);
  await page.controller.select('AA');
  await page.settled();
  // A node gone to from the opponent's view has no class open: it was open at the node that was left.
  page.press('상대 레인지');
  await page.settled();
  await page.controller.descend(0);
  await page.settled();
  assert.deepEqual([state.path, state.detail], [[0], null]);
});

test('a class closed is closed, also when the opponent\'s view is picked before the answer: it is not open again after it, nor asked for (#574)', async (t) => {
  for (const [views, svc] of [['without', service()], ['with', viewsService()]]) {
    const page = await open(t, { svc });
    await riverSolved(page);
    await page.controller.select('AA');
    await page.settled();
    assert.equal(page.controller.state.detail, 'AA');
    const held = page.svc.hold('/api/lab/node');
    const closed = page.controller.select('AA');
    await held.reached;
    page.press('상대 레인지');
    held.go();
    await closed;
    await page.settled();
    const before = page.svc.sent('/api/lab/node').length;
    page.press('전략');
    await page.settled();
    assert.deepEqual([page.controller.state.detail, page.svc.sent('/api/lab/node').length - before], [null, 0], `${views} the views`);
    assert.doesNotMatch(page.view(), /AA 콤보별 전략과 값/);
  }
});

test('a class closed while its node\'s values are read again is closed at once, and stays so whatever comes before that answer: another view, another tab, a cover, a refusal (#619)', async (t) => {
  const ways = {
    'the opponent\'s view and back': async (page, go) => { page.press('상대 레인지'); page.press('전략'); go(); },
    'the opponent\'s view, read, and back': async (page, go) => { page.press('상대 레인지'); go(); await page.settled(); page.press('전략'); },
    'the equity view': async (page, go) => { page.press('에퀴티'); go(); },
    'another tab': async (page, go) => { page.$('tab-trainer').click(); go(); await page.settled(); page.$('tab-spot').click(); },
    'a cover': async (page, go) => { page.hide(); go(); await page.settled(); page.back(); },
    'its own read refused': async (page, go) => {
      let refused = false;
      const base = page.svc.answers['/api/lab/node'];
      page.svc.answers['/api/lab/node'] = (body, query) => { if (refused) return base(body, query); refused = true; return { ok: false, code: 'LAB_BUSY' }; };
      go();
      await page.settled();
      assert.ok(refused);
      page.$('lab-retry').click();
    },
  };
  for (const [what, then] of Object.entries(ways)) {
    const page = await open(t, { svc: viewsService() });
    await riverSolved(page);
    const { state } = page.controller;
    await page.controller.select('AA');
    await page.settled();
    page.svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: false, code: 'PFLAB_INVALID' });
    await page.controller.setMode('pushfold');
    await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
    await page.settled();
    const held = page.svc.hold((route, body) => route === '/api/lab/node' && body?.detail === 'AA');
    page.$('tab-spot').click();
    await held.reached;
    assert.deepEqual([state.more, state.detail], [null, 'AA'], `${what}: its values are being read again`);
    void page.controller.select('AA');
    assert.equal(state.detail, null, `${what}: closed as it is pressed`);
    assert.doesNotMatch(page.view(), /AA 콤보별 전략과 값/, what);
    const before = page.svc.sent('/api/lab/node').length;
    await then(page, () => held.go());
    await page.settled();
    assert.deepEqual([state.detail, Boolean(state.more?.extra)], [null, true], what);
    assert.doesNotMatch(page.view(), /AA 콤보별 전략과 값/, what);
    assert.deepEqual(page.svc.sent('/api/lab/node').slice(before).filter(({ body }) => body.detail), [], `${what}: its combos are not asked for again`);
  }
});

test('a turn or river solve started again that found the one before it still going down: that one goes, and what the page says is what to do about it (#601)', async (t) => {
  for (const [name, make] of [['with the views', viewsService], ['without', service]]) {
    const page = await open(t, { svc: make() });
    await riverSolved(page);
    const { state } = page.controller;
    const spotId = state.spot.spotId;
    page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
    page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_NOT_FOUND' };
    await page.controller.solve();
    await page.settled();
    assert.equal(Object.hasOwn(page.svc.refusals, '/api/lab/node'), false, `${name}: heard that the solve is gone`);
    assert.deepEqual([state.spot?.spotId, state.solve, state.node, state.error, state.readError], [spotId, null, null, 'LAB_STUCK', null], name);
    assert.equal(page.status(), labError('LAB_STUCK'), name);
    // Solved again once the place is free: nothing is said of that any more.
    await page.controller.solve();
    await page.settled();
    assert.deepEqual([state.error, page.status().includes(labError('LAB_STUCK'))], [null, false], name);
  }
  // A request about something else that hears that the lab is gone says so, with that solve still on screen.
  const other = await open(t, { svc: viewsService() });
  await riverSolved(other);
  other.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  await other.controller.solve();
  await other.settled();
  other.$('tab-trainer').click();
  await other.settled();
  assert.deepEqual([other.controller.state.error, other.controller.state.solve === null], ['LAB_STUCK', false]);
  other.svc.refusals['/api/lab/trainer-history'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await other.controller.loadHistory();
  await other.settled();
  assert.deepEqual([other.controller.state.error, other.controller.state.solve], ['LAB_NOT_FOUND', null]);
  // A measurement run open by the time of that look: the page says that, as ever.
  const shut = await open(t, { svc: viewsService() });
  await riverSolved(shut);
  shut.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  shut.svc.refusals['/api/lab/node'] = { ok: false, code: 'GRID_LOCKED' };
  await shut.controller.solve();
  await shut.settled();
  assert.deepEqual([shut.controller.state.locked, shut.controller.state.error, shut.status()], [true, 'GRID_LOCKED', labError('GRID_LOCKED')]);
  // The look after it refused for good: nothing is on the page but why.
  const out = await open(t, { svc: viewsService() });
  await riverSolved(out);
  out.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  out.svc.refusals['/api/lab/node'] = { ok: false, code: 'UNAUTHORIZED' };
  await out.controller.solve();
  await out.settled();
  assert.deepEqual([out.controller.state.error, out.controller.state.readError, out.controller.state.spot], [null, 'UNAUTHORIZED', null]);
  // Another start refused for another reason took that notice away: the solve gone after it is said to be gone.
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  await page.controller.solve();
  await page.settled();
  assert.deepEqual([page.controller.state.error, page.controller.state.solve === null], ['LAB_STUCK', false], 'the look still found it');
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_SPEC_INVALID' };
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await page.controller.solve();
  await page.settled();
  assert.equal(page.controller.state.error, 'LAB_NOT_FOUND');
});

test('a first start of a river that found another solve still going down: what is gone later is said to be gone (#601)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  page.pick('f-street', 'river');
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  page.$('spot-form').dispatch('submit');
  await page.settled();
  const { state } = page.controller;
  assert.deepEqual([state.solve, state.error, page.status()], [null, 'LAB_STUCK', labError('LAB_STUCK')]);
  page.$('tab-trainer').click();
  await page.settled();
  page.svc.refusals['/api/lab/trainer-history'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await page.controller.loadHistory();
  await page.settled();
  assert.equal(Object.hasOwn(page.svc.refusals, '/api/lab/trainer-history'), false, 'it was asked for');
  assert.equal(state.error, 'LAB_NOT_FOUND');
});

test('a class closed in a view whose values are on their way already: its combos go from the page as it is pressed (#619)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  const { state } = page.controller;
  await page.controller.select('AA');
  await page.settled();
  page.svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: false, code: 'PFLAB_INVALID' });
  await page.controller.setMode('pushfold');
  await page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
  await page.settled();
  // Its values come back with the class open, and go once more: the opponent's view reads the node, and that answer is held.
  const held = page.svc.hold('/api/lab/node');
  page.$('tab-spot').click();
  page.press('상대 레인지');
  await held.reached;
  page.press('전략');
  assert.match(page.view(), /AA 콤보별 전략과 값/);
  void page.controller.select('AA');
  assert.equal(state.detail, null);
  assert.doesNotMatch(page.view(), /AA 콤보별 전략과 값/, 'before any answer');
  held.go();
  await page.settled();
  assert.doesNotMatch(page.view(), /AA 콤보별 전략과 값/);
});

test('a class of a played decision\'s comparison is closed as it is pressed, and the comparison is as it was (#619)', async (t) => {
  const page = await comparedPlayed(t, 'turn');
  const { state } = page.controller;
  const compared = structuredClone(state.mine);
  await page.controller.select('AA');
  await page.settled();
  const combos = () => page.view().includes('AA 콤보별 전략과 값');
  assert.equal(combos(), true);
  const held = page.svc.hold('/api/lab/node');
  void page.controller.select('AA');
  assert.deepEqual([state.detail, state.node.detail ?? null, combos()], [null, null, false], 'on the page too, before anything is read');
  await held.reached;
  page.press('상대 레인지');
  held.go();
  await page.settled();
  page.press('전략');
  await page.settled();
  assert.deepEqual([state.detail, state.mine], [null, compared]);
});

test('a class open stays open when the opponent\'s read of its node is made later: its tab left and come back to, or the page covered meanwhile (#574)', async (t) => {
  for (const how of ['tab', 'cover']) {
    const page = await open(t, { svc: viewsService() });
    await riverSolved(page);
    const { state } = page.controller;
    await page.controller.select('AA');
    await page.settled();
    page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
    page.press('에퀴티');
    await page.settled();
    assert.deepEqual([state.more, state.detail], [null, 'AA'], how);
    const held = page.svc.hold('/api/lab/node');
    page.press('상대 레인지');
    await held.reached;
    if (how === 'tab') page.$('tab-trainer').click(); else page.hide();
    held.go();
    await page.settled();
    assert.equal(state.more, null, `${how}: not put on the page`);
    if (how === 'tab') page.$('tab-spot').click(); else page.back();
    await page.settled();
    assert.deepEqual([Boolean(state.more?.extra), state.detail, state.node?.detail?.length > 0], [true, 'AA', true], how);
  }
});

test('a played decision\'s comparison, a class open, whose views went with a failure: the opponent\'s view reads them without the class, and puts them on the page (#574)', async (t) => {
  const page = await comparedPlayed(t, 'turn');
  const { state } = page.controller;
  await page.controller.select('AA');
  await page.settled();
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
  page.press('에퀴티');
  await page.settled();
  assert.deepEqual([state.more, state.detail], [null, 'AA']);
  page.press('상대 레인지');
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/node').at(-1).body.detail, undefined);
  assert.ok(state.more?.extra, 'what was read is on the page');
  // The class is still the one open: another view has its combos.
  page.press('EV');
  await page.settled();
  assert.deepEqual([state.detail, page.svc.sent('/api/lab/node').at(-1).body.detail, Boolean(state.more?.extra?.detail)], ['AA', 'AA', true]);
});

test('a played flop decision that is not compared, its node on screen without its views: the view\'s own "read again" reads the node (#574)', async (t) => {
  const svc = playedService('flop');
  svc.answers['/api/lab/grade'] = () => ({ ok: false, code: 'LAB_SPEC_INVALID', reason: 'flop-hand' });
  const page = await comparedPlayed(t, 'flop', svc);
  const { state } = page.controller;
  // What a solve with other settings takes is asked for while the node is on screen, and that answer says the solve failed.
  page.svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LAB_FAILED' };
  await page.controller.setFlop('threads', 2);
  await page.settled();
  assert.deepEqual([state.mineRefused?.reason, Boolean(state.node), state.mine, state.more], ['flop-hand', true, null, null], 'the node without its views');
  const before = page.svc.sent('/api/lab/node').length;
  await page.controller.readViews();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/node').slice(before).map((request) => request.body), [{ solveId: 'solve-1', revision: 40, path: [0], extra: true }]);
  assert.ok(state.more?.extra, 'its values are on the page again');
});

// ---- #596 -----------------------------------------------------------------------------------------------------------
test('a played decision\'s comparison goes once another tab\'s solve is found in the place, whichever tab hears it, on a service with the views and on one without (#596)', async (t) => {
  for (const views of [true, false]) for (const [mode, route, start] of [['pushfold', '/api/lab/pushfold-solve', (page) => page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null })],
    ['preflop', '/api/lab/preflop-solve', (page) => page.controller.preStart(PREFLOP_INPUT)]]) for (const taken of [true, false]) {
    const said = `${views} ${mode} ${taken}`;
    const svc = playedService('turn');
    svc.answers['/api/lab/presets'] = () => ({ ...PREFLOP_PRESETS, ...(views ? {} : { labViews: undefined }) });
    const page = await comparedPlayed(t, 'turn', svc);
    const { state } = page.controller;
    assert.match(page.view(), /이 패의 행동별 값과 모델 빈도/, said);
    // (Another tab started a solve in the place of this page's; or the place is this page's own still.)
    svc.refusals[route] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: taken ? 'solve-9' : 'solve-1', spotId: 'spot-9', street: 'river' } };
    await page.controller.setMode(mode);
    await start(page);
    await page.settled();
    assert.deepEqual([Boolean(state.mine), Boolean(state.node)], [!taken, !taken], said);
    if (taken) svc.refusals['/api/lab/grade'] = { ok: false, code: 'LAB_NOT_FOUND' };
    await page.controller.setMode('mine');
    await page.settled();
    if (!taken) { assert.match(page.view(), /이 패의 행동별 값과 모델 빈도/, said); continue; }
    assert.doesNotMatch(page.view(), /이 패의 행동별 값과 모델 빈도/, said);
    assert.deepEqual([state.solve, page.status().includes(labError('LAB_NOT_FOUND'))], [null, true], said);
  }
});

test('a played decision\'s comparison is off the screen as another solve is heard of in its place, or takes it, also when the paint after it fails (#596)', async (t) => {
  for (const views of [true, false]) for (const taken of [true, false]) {
    const svc = playedService('turn');
    svc.answers['/api/lab/presets'] = () => ({ ...PREFLOP_PRESETS, ...(views ? {} : { labViews: undefined }) });
    const page = await comparedPlayed(t, 'turn', svc);
    if (taken) svc.refusals['/api/lab/pushfold-solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'solve-9', spotId: 'spot-9', street: 'river' } };
    else svc.answers['/api/lab/pushfold-solve'] = () => ({ ok: true, pushfold: { id: 'pf-1', phase: 'running', iterations: 1, maxIterations: 100, converged: false, done: false } });
    await page.controller.setMode('pushfold');
    const start = svc.hold('/api/lab/pushfold-solve');
    const started = page.controller.pfStart({ seats: 2, stacksBb: [10, 10], ante: false, payouts: null });
    await start.reached;
    // Back on its tab before the start is answered: the comparison is there, and stays while it is asked for again.
    const back = page.controller.setMode('mine');
    assert.match(page.view(), /이 패의 행동별 값과 모델 빈도/, String(views));
    const mend = page.breakPaint();
    start.go();
    await started;
    const left = page.view();
    mend();
    await back;
    await page.settled();
    assert.doesNotMatch(left, /이 패의 행동별 값과 모델 빈도/, `${views} ${taken}`);
    if (!taken) assert.equal(page.controller.state.solve, null, 'its place is the new solve\'s');
  }
});

test('a played decision\'s comparison goes with its tab also when the paint after it fails, on a service with the views and on one without (#596)', async (t) => {
  for (const views of [true, false]) {
    const svc = playedService('turn');
    svc.answers['/api/lab/presets'] = () => ({ ...PREFLOP_PRESETS, ...(views ? {} : { labViews: undefined }) });
    const page = await comparedPlayed(t, 'turn', svc);
    assert.match(page.view(), /이 패의 행동별 값과 모델 빈도/, String(views));
    const mend = page.breakPaint();
    const gone = page.controller.setMode('spot');
    const left = page.view();
    mend();
    await gone;
    await page.settled();
    assert.equal(left, '', String(views));
  }
});

test('the button of a turn or river read that failed is off the screen under a cover also when the paint after it fails (#596)', async (t) => {
  // (Held back, not let go of: it would do nothing until the cover is lifted.)
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' };
  await page.controller.select('AA');
  await page.settled();
  const retry = page.$('lab-retry');
  assert.equal(retry.hidden, false);
  const mend = page.breakPaint('lab-retry');
  page.hide();
  const { hidden } = retry;
  mend();
  await page.settled();
  assert.equal(hidden, true);
});

test('a played decision\'s comparison stays where a read of its views fails, and the page\'s button reads them again', async (t) => {
  const page = await comparedPlayed(t, 'turn');
  const { state } = page.controller;
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_FAILED' };
  page.press('에퀴티');
  await page.settled();
  assert.deepEqual([state.readError, Boolean(state.mine), page.$('lab-retry').hidden], ['LAB_FAILED', true, false]);
  assert.match(page.view(), /이 패의 행동별 값과 모델 빈도/);
  delete page.svc.refusals['/api/lab/node'];
  page.$('lab-retry').click();
  await page.settled();
  assert.deepEqual([state.readError, Boolean(state.mine), Boolean(state.more?.equity)], [null, true, true]);
});

test('a service that says it has the views and leaves their values out of its answers is asked once for each view, and the page says it cannot do it (#596)', async (t) => {
  // (Past `most` answers it gives them after all, so that a page that asks without end fails here and does not hang.)
  const most = 12;
  const words = `${LAB_VIEWS_MISSED_KO} ${labError('NOT_FOUND')}`;
  for (const without of ['extra', 'equity']) for (const played of [false, true]) {
    const said = `${without} ${played ? 'played' : 'spot'}`;
    const svc = played ? playedService('turn') : viewsService();
    const whole = svc.answers['/api/lab/node'];
    let given = 0;
    svc.answers['/api/lab/node'] = (body, query) => { const answer = whole(body, query); given += 1; if (given <= most) delete answer[without]; return answer; };
    const page = played ? await comparedPlayed(t, 'turn', svc) : await open(t, { svc });
    if (!played) await riverSolved(page);
    const reads = () => page.svc.sent('/api/lab/node').length;
    assert.equal(reads(), 1, said);
    if (without === 'extra') {
      assert.ok(page.view().includes(words), said);
      // (The equities it does give are shown; what they came without is not asked for again.)
      page.press('에퀴티');
      await page.settled();
      assert.deepEqual([reads(), page.view().includes(words)], [2, false], said);
    }
    const before = reads();
    page.press(without === 'extra' ? 'EV' : '에퀴티');
    await page.settled();
    assert.equal(reads(), before + 1, `${said}: once`);
    assert.ok(page.view().includes(words), said);
    // The view's own button asks once more, each time it is pressed.
    page.press(LAB_READ_AGAIN_KO);
    await page.settled();
    assert.equal(reads(), before + 2, said);
  }
  // Nor are the equities asked for again that it refused for what they take: once with them, once without.
  const cost = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 3000, limit: 2000 };
  for (const played of [false, true]) {
    const svc = played ? playedService('turn') : viewsService();
    const whole = svc.answers['/api/lab/node'];
    let given = 0;
    svc.answers['/api/lab/node'] = (body, query) => { given += 1; const answer = body.equity ? cost : whole(body, query); if (given <= most) delete answer.extra; return answer; };
    const page = played ? await comparedPlayed(t, 'turn', svc) : await open(t, { svc });
    if (!played) await riverSolved(page);
    const before = given;
    page.press('에퀴티');
    await page.settled();
    assert.equal(given, before + 2, played ? 'played' : 'spot');
    assert.ok(page.view().includes(labError(cost.code, cost)));
  }
});

test('a service that leaves out the values of the open class\'s combos alone: the classes\' are shown, and beside them that the rest is not there, with the way to ask again (#596)', async (t) => {
  const words = `${LAB_VIEWS_MISSED_KO} ${labError('NOT_FOUND')}`;
  for (const [view, part] of [['EV', 'extra'], ['에퀴티', 'equity']]) for (const line of ['spot', 'played', 'rare']) {
    if (line === 'rare' && part === 'extra') continue; // (of a line that rare the EV view has nothing)
    const said = `${view} ${line}`;
    const svc = line === 'played' ? playedService('turn') : viewsService();
    const whole = svc.answers['/api/lab/node'];
    let given = 0;
    let least = 0; // (from this answer on it gives them after all)
    svc.answers['/api/lab/node'] = (body, query) => {
      const answer = whole(body, query);
      if (line === 'rare' && answer.node?.kind === 'decision') answer.node = { ...answer.node, reached: false, lineShare: 0.0004, overall: null, classes: [], opponent: [], actions: answer.node.actions.map((action) => ({ ...action, supported: false })) };
      given += 1;
      if (given < least && answer[part]) answer[part] = { ...answer[part], detail: undefined };
      return answer;
    };
    const page = line === 'played' ? await comparedPlayed(t, 'turn', svc) : await open(t, { svc });
    if (line !== 'played') await riverSolved(page);
    page.press(view);
    await page.settled();
    assert.equal(page.view().includes(words), false, `${said}: all there`);
    const before = given;
    least = before + 3;
    await page.controller.select('AA');
    await page.settled();
    assert.equal(given, before + 1, `${said}: asked once`);
    assert.ok(page.$('lab-view').querySelector(`[data-lab-cell="node:${view === 'EV' ? 'ev' : 'equity'}:AA"]`), `${said}: the classes`);
    assert.ok(page.view().includes(words), `${said}: ${page.view()}`);
    page.press(LAB_READ_AGAIN_KO);
    await page.settled();
    assert.deepEqual([given, page.view().includes(words)], [before + 2, true], `${said}: asked again, once`);
    page.press(LAB_READ_AGAIN_KO);
    await page.settled();
    assert.deepEqual([given, page.view().includes(words), Boolean(page.controller.state.more?.[part]?.detail)], [before + 3, false, true], `${said}: given`);
  }
  // With no class open there is nothing beside the classes' equities to miss, of a rare line either.
  const svc = viewsService();
  const whole = svc.answers['/api/lab/node'];
  svc.answers['/api/lab/node'] = (body, query) => {
    const answer = whole(body, query);
    if (answer.node?.kind === 'decision') answer.node = { ...answer.node, reached: false, lineShare: 0.0004, overall: null, classes: [], opponent: [], actions: answer.node.actions.map((action) => ({ ...action, supported: false })) };
    delete answer.extra;
    return answer;
  };
  const page = await open(t, { svc });
  await riverSolved(page);
  page.press('에퀴티');
  await page.settled();
  assert.ok(page.$('lab-view').querySelector('[data-lab-cell="node:equity:AA"]'));
  assert.equal(page.view().includes(words), false, page.view());
});

test('a view picked while its node is on its way still has what it asks for read after it (#596)', async (t) => {
  const page = await open(t, { svc: viewsService() });
  await riverSolved(page);
  page.press('에퀴티');
  await page.settled();
  page.press('전략');
  await page.settled();
  const held = page.svc.hold('/api/lab/node');
  const go = page.controller.select('AA');
  await held.reached;
  page.press('에퀴티');
  held.go();
  await go;
  await page.settled();
  assert.ok(page.controller.state.more?.equity?.detail);
});

test('what a hand played for part of the prizes is worth is said in what is still played for: every class of the EV view, and the open class\'s combos (#596)', async (t) => {
  for (const [contested, unit] of [[4000, PRIZE_UNIT_KO], [10000, ICM_UNIT_KO]]) {
    const svc = playedService('turn');
    const made = svc.answers['/api/lab/hand-spot'];
    svc.answers['/api/lab/hand-spot'] = (body, query) => { const said = made(body, query); return { ...said, spec: { ...said.spec, utility: { kind: 'icm', stacks: [37.5, 60, 20, 37.5], payouts: [3000, 1000], seats: [3, 0], contested } }, context: { ...said.context, prizes: { basis: 'icm', contested } } }; };
    const page = await comparedPlayed(t, 'turn', svc);
    await page.controller.select('AA');
    await page.settled();
    page.press('EV');
    await page.settled();
    const cell = [...page.$('lab-view').querySelectorAll('.lab-cell')].find((node) => node.textContent === 'AA');
    assert.equal(cell.getAttribute('aria-label'), `AA: 전략의 값 +1.50${unit}`);
    assert.ok(page.view().includes(`AA 콤보별 전략과 값(${unit.trim()})`), page.view());
  }
});
