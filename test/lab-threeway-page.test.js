// The lab page for a spot of three players (issue 521; server/drill-public/lab.js, lab-format.js): what the form asks for and what it
// leaves of the two players' requests, that a spot of three is shown by a flop's rules on every street, what is said of its solve
// (each player's gain, never a distance from equilibrium), of its nodes and of a refusal, and that an older study service, which
// serves this page's files without knowing them, still does what it did.
//
// Two services answer: the real one, on stand-in workers (`served`), and a scripted one that says what the real one said of the
// same spots (`scripted`), where a test chooses when an answer comes. (test/helpers/lab-threeway-page.mjs)
import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createLabController } from '../server/drill-public/lab.js';
import * as format from '../server/drill-public/lab-format.js';
import { GAME, HTML, REPLY_MS, open } from './helpers/lab-page-harness.mjs';
import { BOARD, FLOP, GIB, HEADSUP as HEADSUP_FORM, ICM, RIVER, TURN, came, labChart, proxied, recorded, scripted, served, solvedOn, visibleText } from './helpers/lab-threeway-page.mjs';
import * as limits from '../training/solver/threeway-limits.js';
import { threewayPresetKeys, threewayPresetSpot } from '../training/solver/threeway-presets.js';
import { prepareThreewaySpot } from '../training/solver/threeway-spot.js';
import { threewayRounds } from './helpers/solver-threeway-fixtures.mjs';
import { threewayRoundTripMs } from '../tools/lab-solver-threeway.js';

const holdLoop = setInterval(() => {}, 1000);
after(() => clearInterval(holdLoop));

// The words of two players that nothing says of three: a distance from equilibrium, exploitability, "the two players", "the
// opponent's range". ("The other two players" are the others of three, and so are the two behind one who is all in.)
const HEADS_UP = /균형까지|균형 근사|착취|(?<!다른 |나머지 |그 뒤 )두 사람|두 레인지|두 쪽|상대 레인지|한쪽|수렴했|균형에 도달/;
// Settings of which nothing says that changing them makes a spot solvable.
const ADVICE = /더 가벼운|올리거나|줄이|줄여|늘려|골라 주세요/;
const ALL_IN = '기본 크기입니다. 남은 스택이 팟에 비해 깊지 않은 자리에서는 이 크기가 올인으로 바뀌거나 올인이 따로 들어갈 수 있습니다. 전략을 보여 주는 노드에서 실제 선택지를 확인할 수 있습니다.';
const LEAST = '올인의 한도는 이 스팟을 시작할 때 세 사람에게 남은 스택 가운데 가장 작은 것이고, 그 사람이 접어도 그대로입니다.';
const STACKS_NOTE = '세 사람의 남은 스택이 1BB 넘게 다르면 위 표시와 달리 받지 않을 수 있습니다. 스팟을 만들 때 트리의 크기로 정합니다.';
const FLOP_TAKES = '작은 트리는 시작 스택 5~10BB와, 20BB 가운데 팟이 큰 일부를 받습니다.';
const FLOP_FIRST = '3인 플랍은 목표 시간 안에 풀리는 것을 확인한 크기까지만 받습니다.';
const SIDE_TAKES = '5~10BB의 일부를';
const LARGE_FLOP = '3인 플랍은 큰 트리로 풀지 않습니다. 목표 시간 안에 풀리는 것을 확인한 크기가 없습니다.';
const TRAINER_ELSEWHERE = '지금 만들어 둔 것은 3인 스팟입니다. "스팟 풀이" 탭에서 봅니다. 트레이너는 두 명이 남은 팟에서만 씁니다.';

// (Of a service that leaves every side pot out.)
const withoutSides = (given) => { const { sidePots: _gone, ...takes } = given.threeway.takes; return { ...given, threeway: { ...given.threeway, takes } }; };
const need = (page, id) => { const node = page.$(id); assert.ok(node, `the page has #${id}`); return node; };
// What the page and its help say is solved, by a service of two players only and by one of three as well.
const INTRO = ['intro-two', 'intro-three', 'help-solve-two', 'help-solve-three'];
const options = (page, id) => [...need(page, id).children].map((node) => [node.value, node.textContent, node.disabled]);
const without = (key) => (given) => { const { [key]: _gone, ...threeway } = given.threeway; return { ...given, threeway }; };
/** The form set to three players, with what `form` says of it. */
function threeForm(page, { street = 'river', tree = 'small', depth = null, trio = null, flopLine = null, turnLine = null, board = null, ante = false, icm = null } = {}) {
  need(page, 'f-players');
  page.pick('f-players', '3');
  page.pick('f-street', street);
  page.pick('f-three-tree', tree);
  if (depth !== null) page.pick('f-three-depth', String(depth));
  if (trio !== null) page.pick('f-three-pair', trio);
  if (flopLine !== null) page.pick('f-three-flop', flopLine);
  if (turnLine !== null) page.pick('f-three-turn', turnLine);
  if (board !== null) { need(page, 'f-random').checked = false; page.$('f-random').dispatch('change'); need(page, 'f-board').value = board.join(' '); }
  need(page, 'f-three-ante').checked = ante;
  page.pick('f-utility', icm === null ? 'chip' : 'icm');
  if (icm !== null) {
    [...need(page, 'f-three-stacks').querySelectorAll('input')].forEach((input, seat) => { input.value = String(icm.stacks[seat]); });
    page.pick('f-icm-payouts', 'custom');
    page.$('f-icm-custom').value = icm.payouts.join(', ');
  }
}
const submit = async (page) => { page.$('spot-form').dispatch('submit'); await page.settled(); };
async function makeThree(page, form) { threeForm(page, form); await submit(page); assert.equal(page.controller.state.spot?.spec.kind, 'threeway', page.status()); }
async function start(page) { page.$('flop-solve').click(); await page.settled(); }
/** A spot of three made, solved and standing at iteration 240, its first node on screen. */
async function stoodThree(page, form, more = {}) {
  await makeThree(page, form);
  await start(page);
  page.svc.stand(240, 'done', more);
  await page.poll();
  assert.ok(page.controller.state.node, `a node is on screen: ${page.status()}`);
}
const panel = (page) => [...page.$('flop-estimate').children].map((node) => node.textContent);
const gains = (page) => { const table = page.$('lab-view').querySelector('.lab-gains'); return table && [...table.querySelectorAll('tr')].map((row) => [...row.children].map((cell) => cell.textContent)); };
/** What `selector` finds inside the first `outer` of the view (the harness's DOM knows no selector of one inside another). */
const inside = (page, outer, selector) => [...(page.$('lab-view').querySelector(outer)?.querySelectorAll(selector) ?? [])];
const toggles = (page) => [...(inside(page, '.lab-node', '.ui-segmented')[0]?.children ?? [])].map((node) => [node.textContent, node.getAttribute('aria-pressed')]);
const cellsOf = (page) => new Map(inside(page, '.lab-node', '.lab-cell').map((node) => [node.textContent, node.getAttribute('aria-label')]));
const rows = (page) => [...page.$('lab-view').querySelectorAll('.lab-action-label')].map((node) => node.textContent);
/** What the page says of the spot of three on it, everywhere it says something of it, with the accessible names. */
const saidOfThree = (page) => ['lab-view', 'solve-line', 'solve-note', 'flop-estimate', 'range-editor', 'lab-status', 'lab-honesty'].map((id) => visibleText(page.$(id))).join('\n');
const posts = (page) => page.svc.requests.filter(({ method, route }) => method === 'POST' && route.startsWith('/api/lab/')).map(({ route, body }) => [route.slice('/api/lab/'.length), body]);
const nodesRead = (page) => page.svc.sent('/api/lab/node').map(({ body }) => body);

// ---------------------------------------------------------------- C1: older services
test('a service of before three players offers none, whatever else it has, and solves for two as it did', async (t) => {
  const old = { 'three without what is taken': without('takes'), 'no three': ({ threeway: _t, ...given }) => given, 'no three and no views': ({ threeway: _t, labViews: _v, ...given }) => given };
  for (const [name, presets] of Object.entries(old)) {
    const page = await open(t, { svc: proxied(await served(t), { presets }) });
    assert.equal(need(page, 'f-players-field').hidden, name !== 'three without what is taken', name);
    page.pick('f-street', 'river');
    page.pick('f-tree', 'light');
    await submit(page);
    await solvedOn(page);
    assert.equal(page.controller.state.solve.state, 'done', name);
    assert.match(page.line(), /균형까지 팟의/, name);
    assert.equal(page.controller.state.node.kind, 'decision', name);
    assert.equal(posts(page).some(([, body]) => Object.hasOwn(body, 'players')), false, name);
    assert.equal(page.$('help-post-solve').hidden, false);
    assert.deepEqual(INTRO.map((id) => page.$(id).hidden), name === 'three without what is taken' ? [true, false, true, false] : [false, true, false, true], name);
  }
});

test('a service that solves three players and does not say what it takes: they are solved, nothing is marked, and a refusal of a tree says its first sentence', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real, { presets: without('takes') }) });
  threeForm(page, { street: 'flop', tree: 'large' });
  assert.deepEqual([page.$('f-three-tree').value, options(page, 'f-three-tree').some(([, text, off]) => off || /받/.test(text))], ['large', false]);
  assert.deepEqual(options(page, 'f-three-depth'), [5, 10, 20, 40, 60, 100].map((depth) => [String(depth), `${depth}BB`, false]));
  assert.equal(need(page, 'f-three-why').hidden, true);
  await submit(page);
  assert.equal(page.status(), FLOP_FIRST);
  page.pick('f-three-tree', 'small');
  page.pick('f-three-depth', '20');
  await submit(page);
  assert.equal(page.status(), FLOP_FIRST);
  await makeThree(page, { street: 'river', board: BOARD, depth: 20 });
  await start(page);
  await solvedOn(page);
  assert.equal(page.controller.state.solve.state, 'done');
  assert.equal(gains(page).length, 4);
  assert.deepEqual(rows(page), page.svc.sent('/api/lab/node').at(-1).answer.node.actions.map((action) => format.actionLabel(action, page.controller.state.node)));
});

// ---------------------------------------------------------------- C2: two players
// What the page of main asks for, read off it (this list was held against main's page before three players came to it).
const seatStacks = (depth, more = {}) => ['UTG', 'HJ', 'CO', 'BTN', 'SB', 'BB'].map((seat) => more[seat] ?? depth);
const TWO = [
  ['a turn, as the form comes', () => {}, [['spot', { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', tree: 'light' }], ['solve', { spotId: 'spot-1' }]]],
  ['a river, with bets behind it and a board', (page) => {
    page.pick('f-street', 'river'); page.pick('f-pot', '3bp'); page.pick('f-pair', 'CO:BTN'); page.pick('f-flop', 'bet33-call'); page.pick('f-turn', 'bet75-call'); page.pick('f-tree', 'big');
    page.$('f-random').checked = false; page.$('f-random').dispatch('change'); page.$('f-board').value = 'Ks 9d 4c 7h 2s';
  }, [['spot', { seated: 6, potType: '3bp', opener: 'CO', defender: 'BTN', street: 'river', flopLine: 'bet33-call', tree: 'big', turnLine: 'bet75-call', board: BOARD }], ['solve', { spotId: 'spot-2', replace: 'solve-1' }]]],
  ['a flop with sizes of one\'s own, its threads and its memory', async (page) => {
    page.pick('f-street', 'flop'); page.$('f-random').checked = true; page.$('f-random').dispatch('change'); page.pick('f-pot', 'srp'); page.pick('f-depth', '40'); page.pick('f-tree', 'custom');
    page.$('f-bet').value = '33, 75'; page.$('f-raise').value = '60'; page.pick('f-raises', '2');
  }, [['spot', { seated: 6, potType: 'srp', opener: 'CO', defender: 'BTN', street: 'flop', depth: 40, tree: { bet: [0.33, 0.75], raise: [0.6], maxRaises: 2 } }],
    ['estimate', { spotId: 'spot-3', threads: 1 }], ['estimate', { spotId: 'spot-3', threads: 1, memoryShare: 0.5 }], ['solve', { spotId: 'spot-3', threads: 1, memoryShare: 0.5, replace: 'solve-2' }]]],
  ['a tournament turn', (page) => {
    page.pick('f-street', 'turn'); page.pick('f-pair', 'BTN:BB'); page.pick('f-flop', 'xx'); page.pick('f-tree', 'standard'); page.pick('f-utility', 'icm'); page.pick('f-street-depth', '40'); page.$('f-icm-equal').click(); page.$('f-ante').checked = true;
    [...page.$('f-icm-stacks').querySelectorAll('input')][0].value = '55';
  }, [['spot', { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', tree: 'standard', depth: 40, icm: { stacks: seatStacks(40, { UTG: 55 }), payouts: 'sng-50-30-20' }, ante: 'bb' }], ['solve', { spotId: 'spot-4', replace: 'solve-3' }]]],
  ['a turn against a bot', (page) => { page.pick('f-utility', 'chip'); page.pick('f-bot', 'nit-v3'); page.pick('f-bot-side', '1'); },
    [['spot', { seated: 6, potType: 'srp', opener: 'BTN', defender: 'BB', street: 'turn', flopLine: 'xx', tree: 'standard' }], ['solve', { spotId: 'spot-5', replace: 'solve-4', exploit: { policyId: 'nit-v3', side: 1 } }]]],
];
/** Goes through TWO on `page`; `away(page, k)` before the k-th is asked for, once its form is filled. Returns what was asked for each. */
async function goThroughTwo(page, away = () => {}) {
  const asked = [];
  for (const [k, [name, fill]] of TWO.entries()) {
    const from = posts(page).length;
    await fill(page);
    await away(page, k);
    await submit(page);
    if (page.controller.state.spot?.spec.street === 'flop') {
      page.pick('flop-threads', '1');
      await page.settled();
      page.pick('flop-memory', '0.5');
      await page.settled();
      await start(page);
    }
    assert.ok(page.controller.state.solve, `${name}: ${page.status()}`);
    page.svc.at(40, 'done');
    await page.poll();
    asked.push([name, posts(page).slice(from).filter(([route]) => ['spot', 'estimate', 'solve'].includes(route))]);
    if (page.controller.state.spot.spec.street === 'flop') { page.pick('flop-threads', ''); page.pick('flop-memory', ''); await page.settled(); }
  }
  return asked;
}
const EXPECTED = TWO.map(([name, , sent]) => [name, sent]);

test('what the page asks for with two players is what it asked for before', async (t) => {
  assert.deepEqual(await goThroughTwo(await open(t, { svc: await scripted() })), EXPECTED);
});

test('and it is after the form went to three players and back, whatever was changed there of its own fields', async (t) => {
  const page = await open(t, { svc: await scripted() });
  const asked = await goThroughTwo(page, (_page, k) => {
    const street = page.$('f-street').value;
    const utility = page.$('f-utility').value;
    threeForm(page, { street, tree: ['large', 'medium', 'small'][k % 3], depth: 10, trio: 'HJ:SB', ante: k % 2 === 0 });
    page.pick('f-utility', 'icm');
    page.$('f-icm-equal').click();
    [...page.$('f-three-stacks').querySelectorAll('input')][1].value = '77';
    page.pick('f-three-flop', 'bet75-call');
    page.pick('f-three-turn', 'bet75-call');
    page.pick('f-utility', utility);
    page.pick('f-players', '2');
    assert.equal(page.$('f-street').value, street);
  });
  assert.deepEqual(asked, EXPECTED);
});

test('a seat that comes to the table has the stack of its own form: the two players\' and the three\'s are lists of their own', async (t) => {
  const page = await open(t, { svc: await scripted() });
  threeForm(page, { street: 'turn', depth: 40 });
  page.pick('f-utility', 'icm');
  const stacks = (id) => [...need(page, id).querySelectorAll('input')].map((input) => [input.dataset.seat, input.value]);
  assert.deepEqual([page.$('f-icm-stacks').hidden, page.$('f-three-stacks').hidden], [true, false]);
  assert.equal([...page.$('f-icm-stacks').querySelectorAll('input')].every((input) => input.disabled), true, 'what is hidden is no part of the form');
  page.$('f-icm-equal').click();
  assert.deepEqual(stacks('f-three-stacks').map(([, value]) => value), Array(6).fill('40'));
  page.pick('f-seated', '5');
  page.pick('f-seated', '6');
  assert.deepEqual(stacks('f-three-stacks'), [['UTG', '40'], ['HJ', '40'], ['CO', '40'], ['BTN', '40'], ['SB', '40'], ['BB', '40']]);
  page.pick('f-players', '2');
  assert.deepEqual(stacks('f-icm-stacks'), [['UTG', '100'], ['HJ', '100'], ['CO', '100'], ['BTN', '100'], ['SB', '100'], ['BB', '100']]);
  assert.deepEqual([page.$('f-icm-stacks').hidden, page.$('f-three-stacks').hidden], [false, true]);
  assert.equal([...page.$('f-three-stacks').querySelectorAll('input')].every((input) => input.disabled), true);
  page.$('f-icm-equal').click();
  page.pick('f-street-depth', '60');
  page.$('f-icm-equal').click();
  assert.deepEqual([stacks('f-icm-stacks')[0][1], stacks('f-three-stacks')[0][1]], ['60', '40']);
});

test('the stacks of a tournament of three are the starting stack until one is given: what the form says by itself is a spot', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real) });
  const stacks = () => [...page.$('f-three-stacks').querySelectorAll('input')].map((input) => Number(input.value));
  page.pick('f-street', 'flop');
  page.pick('f-players', '3');
  page.pick('f-utility', 'icm');
  assert.deepEqual([page.$('f-three-depth').value, stacks()], ['5', Array(6).fill(5)]);
  await submit(page);
  const { body, answer } = page.svc.sent('/api/lab/spot').at(-1);
  assert.deepEqual([body.depth, body.icm.stacks, answer.ok], [5, Array(6).fill(5), true], JSON.stringify(answer).slice(0, 300));
  // A stack that is moved by the page, or picked, takes them along.
  page.pick('f-three-depth', '10');
  assert.deepEqual(stacks(), Array(6).fill(10));
  page.pick('f-street', 'river');
  page.pick('f-three-depth', '200');
  page.pick('f-street', 'flop');
  assert.deepEqual([page.$('f-three-depth').value, stacks()], ['10', Array(6).fill(10)]);
  // One that was given stays, a larger or a smaller one, and so do the others.
  for (const given of [8, 4]) {
    page.pick('f-three-depth', '5');
    page.$('f-icm-equal').click();
    assert.deepEqual(stacks(), Array(6).fill(5));
    page.$('f-three-stacks').querySelectorAll('input')[4].value = String(given);
    page.pick('f-three-depth', '10');
    assert.deepEqual(stacks(), [5, 5, 5, 5, given, 5]);
  }
});

test('the threads and the share of the memory are remembered for two and for three on their own, whatever became of the spot meanwhile', async (t) => {
  const settings = (page) => { const { threads, memoryShare } = page.controller.state.flop; return [threads, memoryShare, page.$('flop-threads').value, page.$('flop-memory').value]; };
  const set = async (page, threads, share) => { page.pick('flop-threads', threads); await page.settled(); page.pick('flop-memory', share); await page.settled(); };
  const flopOfTwo = async (page) => { page.pick('f-players', '2'); page.pick('f-street', 'flop'); page.pick('f-depth', '40'); page.pick('f-tree', 'light'); await submit(page); };
  for (const lose of [null, async (page) => { page.svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LAB_NOT_FOUND' }; page.pick('flop-threads', '2'); await page.settled(); assert.equal(page.controller.state.spot, null); return 2; },
    async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); page.svc.locked = null; page.checkGate(); await page.settled(); assert.equal(page.controller.state.spot, null); return 1; }]) {
    const page = await open(t, { svc: await scripted() });
    await flopOfTwo(page);
    await set(page, '2', '0.5');
    await makeThree(page, { street: 'turn', depth: 5 });
    assert.deepEqual(settings(page), [null, null, '', '']);
    await set(page, '1', '0.6');
    const threads = lose ? await lose(page) : 1;
    await flopOfTwo(page);
    assert.deepEqual(settings(page), [2, 0.5, '2', '0.5']);
    await start(page);
    assert.deepEqual((({ threads: n, memoryShare }) => [n, memoryShare])(page.svc.sent('/api/lab/solve', 'POST').at(-1).body), [2, 0.5]);
    await makeThree(page, { street: 'river' });
    assert.deepEqual(settings(page), [threads, 0.6, String(threads), '0.6']);
    await start(page);
    assert.deepEqual((({ threads: n, memoryShare }) => [n, memoryShare])(page.svc.sent('/api/lab/solve', 'POST').at(-1).body), [threads, 0.6]);
  }
});

test('the solve a start takes the place of is the page\'s last one, of three players or of two, unless it was lost', async (t) => {
  const two = async (page) => { page.pick('f-players', '2'); page.pick('f-street', 'river'); await submit(page); return page.svc.sent('/api/lab/solve', 'POST').at(-1).body.replace; };
  const page = await open(t, { svc: await scripted() });
  await two(page);
  const first = page.controller.state.solve.solveId;
  await stoodThree(page);
  const three = page.controller.state.solve.solveId;
  assert.deepEqual([page.svc.sent('/api/lab/solve', 'POST').at(-1).body.replace, await two(page)], [first, three]);
  // The spot of three went before it was solved: the page's solve is still the one before it.
  const early = await open(t, { svc: await scripted() });
  await two(early);
  const held = early.controller.state.solve.solveId;
  await makeThree(early);
  early.svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LAB_NOT_FOUND' };
  early.pick('flop-threads', '1');
  await early.settled();
  assert.equal(await two(early), held);
  // Its own solve went: no start names it.
  const late = await open(t, { svc: await scripted() });
  await stoodThree(late);
  late.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await late.poll();
  assert.equal(late.controller.state.spot, null);
  assert.equal(await two(late), undefined);
  // Another window's solve is in the way: the page's own is still the one it had.
  const met = await open(t, { svc: await scripted() });
  await two(met);
  const own = met.controller.state.solve.solveId;
  await makeThree(met);
  met.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'threeway-ffffffffffffffffffffffff', spotId: 'threeway-eeeeeeeeeeeeeeeeeeeeeeee', street: 'river' } };
  await start(met);
  assert.match(met.$('occupied-text').textContent, /다른 창에서 연 풀이/);
  assert.equal(await two(met), own);
});

test('a played hand is solved with the two players\' bet sizes while the form is at three', async (t) => {
  const handOf = (body, query) => { const street = query.get('street') === 'flop' ? 'flop' : 'turn'; return { ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament: false, decisions: [{ decisionId: `d-${street}`, street, action: 'check', amount: 0, eligible: true, reason: null }] }; };
  const page = await open(t, { svc: await scripted({ answers: { '/api/lab/hand': handOf } }), search: `?game=${GAME}&hand=3` });
  await page.settled();
  const asked = async (box) => {
    const from = page.svc.requests.length;
    await page.controller.setMode('mine');
    need(page, box).querySelectorAll('button')[0].click();
    await page.settled();
    return page.svc.requests.slice(from).filter(({ route }) => route === '/api/lab/hand-spot').map(({ body }) => body);
  };
  const rowsOf = (tree) => ({ turn: { gameId: GAME, handNo: 3, decisionId: 'd-turn', tree }, flop: { gameId: GAME, handNo: 3, decisionId: 'd-flop', tree, street: 'flop' } });
  page.pick('f-street', 'turn');
  page.pick('f-tree', 'big');
  threeForm(page, { street: 'turn', tree: 'medium' });
  assert.deepEqual([await asked('hand-panel'), await asked('flop-hand-panel')], [[rowsOf('big').turn], [rowsOf('light').flop]]);
  page.pick('f-players', '2');
  page.pick('f-street', 'flop');
  page.pick('f-tree', 'minimal');
  threeForm(page, { street: 'flop', tree: 'medium', depth: 5 });
  assert.deepEqual([await asked('hand-panel'), await asked('flop-hand-panel')], [[rowsOf('standard').turn], [rowsOf('minimal').flop]]);
});

// ---------------------------------------------------------------- C3, C5: the form of three
test('what is asked of three players, street by street, with nothing of the two players\' fields in it; nothing is solved yet', async (t) => {
  const page = await open(t, { svc: await scripted() });
  // (Of the two players' own fields: a pot of two raises, a bot, and sizes of one's own that are no sizes.)
  page.pick('f-pot', '3bp'); page.pick('f-flop', 'bet33-call'); page.pick('f-turn', 'bet33-call'); page.pick('f-bot', 'nit-v3'); page.pick('f-bot-side', '1');
  page.pick('f-street', 'flop'); page.pick('f-depth', '40'); page.pick('f-tree', 'custom'); page.$('f-bet').value = 'no size'; page.$('f-ante').checked = true;
  const of = (more) => ({ players: 3, seated: 6, opener: 'CO', caller: 'BTN', ...more });
  const cases = [
    [{ street: 'turn', tree: 'small', depth: 100, flopLine: 'bet33-call' }, of({ street: 'turn', tree: 'small', depth: 100, flopLine: 'bet33-call' })],
    [{ street: 'river', tree: 'large', depth: 150, trio: 'UTG:SB', flopLine: 'xx', turnLine: 'bet75-call', board: BOARD, ante: true },
      { ...of({ street: 'river', tree: 'large', depth: 150, flopLine: 'xx', turnLine: 'bet75-call', board: BOARD, ante: 'bb' }), opener: 'UTG', caller: 'SB' }],
    [{ street: 'flop', tree: 'medium', depth: 5, board: BOARD.slice(0, 3) }, of({ street: 'flop', tree: 'medium', depth: 5, board: BOARD.slice(0, 3) })],
    [{ street: 'river', tree: 'small', depth: 20, flopLine: 'xx', turnLine: 'xx', board: BOARD, ante: true, icm: ICM.icm }, ICM],
  ];
  for (const [form, body] of cases) {
    if (form.trio === undefined) form.trio = 'CO:BTN';
    threeForm(page, form);
    if (form.board === undefined) { page.$('f-random').checked = true; page.$('f-random').dispatch('change'); }
    assert.equal(page.$('spot-submit').textContent, '스팟 만들기');
    await submit(page);
    assert.deepEqual(page.svc.sent('/api/lab/spot').at(-1).body, body);
  }
  assert.deepEqual([page.svc.sent('/api/lab/solve').length, page.$('f-custom-error').textContent], [0, '']);
  // A table of another size: its own three; the one that was picked is not at it.
  page.pick('f-seated', '4');
  assert.deepEqual(options(page, 'f-three-pair').map(([, text]) => text), ['CO 오픈 · BTN 콜 · BB 콜', 'CO 오픈 · SB 콜 · BB 콜', 'BTN 오픈 · SB 콜 · BB 콜']);
  // Three that sit at the smaller table too stay picked.
  page.pick('f-seated', '6');
  for (const [trio, seated, left] of [['BTN:SB', '4', 'BTN:SB'], ['HJ:SB', '4', 'CO:BTN'], ['CO:SB', '3', 'BTN:SB']]) {
    page.pick('f-seated', '6');
    page.pick('f-three-pair', trio);
    page.pick('f-seated', seated);
    assert.equal(page.$('f-three-pair').value, left, `${trio} at a table of ${seated}`);
  }
  page.pick('f-seated', '4');
  // On the trainer's tab no spot of three is made, and why is said.
  await page.controller.setMode('trainer');
  assert.deepEqual([page.$('spot-submit').disabled, page.$('f-street-note').hidden, page.$('f-street-note').textContent], [true, false, '3인 스팟은 "스팟 풀이" 탭에서만 씁니다. 트레이너는 두 명이 남은 팟에서만 씁니다.']);
  const before = page.svc.sent('/api/lab/spot').length;
  await submit(page);
  assert.equal(page.svc.sent('/api/lab/spot').length, before);
});

test('a board, a stack or prizes that cannot be read: that is said at the form, nothing is asked for, and the spot on the page stays', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await stoodThree(page, { street: 'river' });
  const { spotId } = page.controller.state.spot;
  const from = page.svc.requests.length;
  const errors = () => ['f-board-error', 'f-three-icm-error', 'f-icm-error'].map((id) => page.$(id).textContent);
  const cases = {
    'a card twice': [{ board: ['Ks', 'Ks', '4c', '7h', '2s'] }, ['보드는 서로 다른 카드 5장입니다(예: Ks 9d 4c 7h 2s).', '', '']],
    'a card short': [{ board: BOARD.slice(0, 4) }, ['보드는 서로 다른 카드 5장입니다(예: Ks 9d 4c 7h 2s).', '', '']],
    'a seat without a stack': [{ board: BOARD, icm: { ...ICM.icm, stacks: [30, 25, 20, '', 8, 20.5] } }, ['', '좌석마다 0보다 큰 스택(BB)을 적어 주세요.', '']],
    'prizes that are no numbers': [{ board: BOARD, icm: { ...ICM.icm, payouts: ['half', 'half'] } }, ['', '상금 지분은 쉼표로 나눈 양의 정수입니다(합 10000).', '']],
  };
  for (const [what, [form, said]] of Object.entries(cases)) {
    threeForm(page, { street: 'river', depth: 20, ...form });
    await submit(page);
    assert.deepEqual([errors(), page.svc.requests.length - from, page.controller.state.spot?.spotId, gains(page)?.length], [said, 0, spotId, 4], what);
  }
  threeForm(page, { street: 'river', depth: 20, board: BOARD, icm: ICM.icm, ante: true });
  await submit(page);
  assert.deepEqual([errors(), page.svc.sent('/api/lab/spot').at(-1).body], [['', '', ''], ICM]);
});

test('what was wrong with the stacks of one number of players is not said of the other\'s', async (t) => {
  const page = await open(t, { svc: await scripted() });
  const WRONG = '좌석마다 0보다 큰 스택(BB)을 적어 주세요.';
  const shown = () => {
    // (And the prizes, which both forms use, are described by the one of their form.)
    const seen = ['f-icm-error', 'f-three-icm-error'].filter((id) => !page.$(id).hidden);
    assert.deepEqual(page.$('f-icm-custom').getAttribute('aria-describedby').split(' '), seen);
    return ['f-icm-error', 'f-three-icm-error'].map((id) => (seen.includes(id) ? page.$(id).textContent : null));
  };
  page.pick('f-street', 'turn');
  page.pick('f-utility', 'icm');
  page.$('f-icm-equal').click();
  assert.deepEqual(shown(), ['', null]);
  threeForm(page, { street: 'turn', depth: 40, icm: { ...ICM.icm, stacks: [40, 40, 40, 0, 40, 40] } });
  await submit(page);
  assert.deepEqual(shown(), [null, WRONG]);
  page.pick('f-players', '2');
  assert.deepEqual(shown(), ['', null]);
  // And the other way round; what is wrong with one's own is still said as one comes back.
  [...page.$('f-icm-stacks').querySelectorAll('input')][2].value = '0';
  await submit(page);
  assert.deepEqual(shown(), [WRONG, null]);
  page.pick('f-players', '3');
  assert.deepEqual(shown(), [null, WRONG]);
  [...page.$('f-three-stacks').querySelectorAll('input')][3].value = '40';
  page.pick('f-icm-payouts', 'sng-50-30-20');
  await submit(page);
  assert.deepEqual(shown(), [null, '']);
  page.pick('f-players', '2');
  assert.deepEqual(shown(), [WRONG, null]);
  assert.equal(page.svc.sent('/api/lab/spot').length, 1);
});

test('the fields of the form: each number of players has its own, and the names of the lines, the sizes and the stacks', async (t) => {
  const page = await open(t, { svc: await scripted() });
  const shown = (...ids) => ids.filter((id) => !need(page, id).hidden);
  const three = ['f-three', 'f-three-flop-field', 'f-three-turn-field', 'f-three-stacks', 'f-three-stacks-note'];
  const two = ['f-pot-field', 'f-pair-field', 'f-flop-field', 'f-turn-field', 'f-tree-field', 'f-depth-field', 'f-street-depth-field', 'f-bot-field', 'f-ante-field', 'f-icm-stacks'];
  // (Its choices stand in the page itself, two players first.)
  const players = /<select id="f-players"[^>]*>([\s\S]*?)<\/select>/.exec(HTML)[1];
  assert.deepEqual([...players.matchAll(/<option value="(\d)"( selected)?>([^<]*)<\/option>/g)].map(([, value, , text]) => [value, text]), [['2', '2명'], ['3', '3명 · 오픈, 콜, BB 콜']]);
  assert.equal(page.$('f-three').hidden, true);
  assert.deepEqual(INTRO.map((id) => page.$(id).hidden), [true, false, true, false]);
  // (Two players' own sizes on a flop: their fields are the two players' too.)
  page.pick('f-street', 'flop');
  page.pick('f-tree', 'custom');
  assert.equal(page.$('f-custom').hidden, false);
  page.pick('f-players', '3');
  assert.equal(page.$('f-custom').hidden, true);
  page.pick('f-players', '2');
  assert.equal(page.$('f-custom').hidden, false);
  threeForm(page, { street: 'river' });
  assert.deepEqual([shown(...three), shown(...two)], [['f-three', 'f-three-flop-field', 'f-three-turn-field'], []]);
  threeForm(page, { street: 'turn', icm: ICM.icm });
  assert.deepEqual([shown(...three), shown(...two)], [['f-three', 'f-three-flop-field', 'f-three-stacks', 'f-three-stacks-note'], []]);
  assert.equal(page.$('f-three-stacks-note').textContent, STACKS_NOTE);
  // (The stacks that can be typed in are those of the form that is there.)
  const typable = () => ['f-icm-stacks', 'f-three-stacks'].map((id) => [...page.$(id).querySelectorAll('input')].filter((input) => !input.disabled).length);
  // (As the form changes, and as a seat leaves the table or comes to it, which makes the lists anew.)
  const seats = () => ['5', '6'].map((seated) => { page.pick('f-seated', seated); return typable(); });
  assert.deepEqual([typable(), ...seats()], [[0, 6], [0, 5], [0, 6]]);
  page.pick('f-players', '2');
  assert.deepEqual([typable(), ...seats()], [[6, 0], [5, 0], [6, 0]]);
  page.pick('f-players', '3');
  assert.deepEqual(typable(), [0, 6]);
  page.pick('f-utility', 'chip');
  assert.deepEqual([typable(), ...seats()], [[0, 0], [0, 0], [0, 0]]);
  // (Of two in chips too: neither list is typed in, whichever was made last, #602.)
  page.pick('f-players', '2');
  assert.deepEqual([typable(), ...seats()], [[0, 0], [0, 0], [0, 0]]);
  page.pick('f-players', '3');
  page.pick('f-utility', 'icm');
  assert.equal(page.$('f-three-depth-label').textContent, '시작 스택(세 사람 가운데 가장 작은 쪽)');
  threeForm(page, { street: 'flop', depth: 5 });
  assert.deepEqual([shown(...three), shown(...two)], [['f-three'], []]);
  assert.equal(page.$('f-three-depth-label').textContent, '시작 스택');
  assert.deepEqual(options(page, 'f-three-turn').map(([, text]) => text), ['세 명 모두 체크', '오픈한 사람이 벳 33%, 두 명 모두 콜', '오픈한 사람이 벳 75%, 두 명 모두 콜']);
  threeForm(page, { street: 'river' });
  assert.deepEqual(options(page, 'f-three-tree'), [['small', '작은 트리 · 벳 50%, 레이즈는 두 명일 때만 60% 1회', false], ['medium', '중간 트리 · 벳 50%, 레이즈 60% 1회', false],
    ['large', '큰 트리 · 벳 33/75%, 레이즈 60% 세 명 1회·두 명 2회', false]]);
  assert.equal(page.$('f-three-tree-note').textContent, ALL_IN);
  // (A field the two players have and three do not is off while it is hidden: a browser checks what it submits.)
  assert.deepEqual([page.$('f-bet').disabled, page.$('f-raise').disabled, page.$('f-three-depth').disabled], [true, true, false]);
  page.pick('f-players', '2');
  assert.deepEqual([page.$('f-bet').disabled, page.$('f-raise').disabled, page.$('f-three-depth').disabled, page.$('f-three').hidden], [false, false, true, true]);
});

test('a stack or a tree that is not taken cannot be picked, and why is said; what was picked and is not taken any more is moved, and that is said', async (t) => {
  const page = await open(t, { svc: await scripted() });
  const depths = (some, none, all) => [...all.map((d) => [String(d), `${d}BB`, false]), ...some.map((d) => [String(d), `${d}BB (일부만 받음)`, false]), ...none.map((d) => [String(d), `${d}BB (받지 않음)`, true])].sort((a, b) => a[0] - b[0]);
  const why = () => (page.$('f-three-why').hidden ? null : [...page.$('f-three-why').children].map((node) => node.textContent));
  const picked = () => [page.$('f-three-tree').value, page.$('f-three-depth').value, page.$('f-three-moved').textContent];
  page.pick('f-street', 'river');
  page.pick('f-players', '3');
  assert.deepEqual([picked(), why()], [['small', '100', ''], null]);
  assert.deepEqual(options(page, 'f-three-depth'), depths([], [], [5, 10, 20, 40, 60, 100, 150, 200]));
  page.pick('f-three-tree', 'large');
  assert.deepEqual(picked(), ['large', '100', '']);
  // The tree is moved first, then the stack of that tree.
  page.pick('f-street', 'flop');
  assert.deepEqual(picked(), ['small', '10', '큰 트리는 이 스트리트에서 받지 않아 작은 트리로 바꿨습니다. 시작 스택 100BB는 이 스트리트와 트리에서 받지 않아 10BB로 바꿨습니다.']);
  assert.deepEqual(options(page, 'f-three-depth'), depths([20], [40, 60, 100], [5, 10]));
  assert.deepEqual(options(page, 'f-three-tree').map(([value, text, off]) => [value, /\(받지 않음\)$/.test(text), off]), [['small', false, false], ['medium', false, false], ['large', true, true]]);
  assert.deepEqual(why(), [`${FLOP_FIRST} ${FLOP_TAKES}`, LARGE_FLOP]);
  page.pick('f-three-depth', '20');
  assert.deepEqual(picked(), ['small', '20', '']);
  page.pick('f-three-tree', 'medium');
  assert.deepEqual([picked(), why()[0]], [['medium', '20', ''], `${FLOP_FIRST} ${FLOP_TAKES.replace('작은', '중간')}`]);
  page.pick('f-street', 'turn');
  assert.deepEqual([picked(), why()], [['medium', '20', ''], null]);
  page.pick('f-three-depth', '150');
  page.pick('f-three-tree', 'large');
  assert.deepEqual([picked(), why()], [['large', '20', '시작 스택 150BB는 이 스트리트와 트리에서 받지 않아 20BB로 바꿨습니다.'],
    ['3인 턴은 목표 시간 안에 풀리는 것을 확인한 크기까지만 받습니다. 큰 트리는 시작 스택 5~20BB와, 40~100BB 가운데 팟이 큰 일부를 받습니다.']]);
  assert.deepEqual(options(page, 'f-three-depth'), depths([40, 60, 100], [150, 200], [5, 10, 20]));
  // (A move is said until the user picks again; it is not brought back by a paint, nor by going to two players and back.)
  page.controller.repaint();
  assert.notEqual(picked()[2], '');
  page.pick('f-players', '2');
  page.pick('f-players', '3');
  assert.deepEqual(picked(), ['large', '20', '']);
  // A value no choice offers asks for nothing.
  page.$('f-three-depth').value = '150';
  await submit(page);
  assert.equal(page.svc.sent('/api/lab/spot').length, 0);
});

test('what is said to be taken is made from what the service says it takes', async (t) => {
  const changed = (given) => ({ ...given, threeway: { ...given.threeway, takes: { ...given.threeway.takes, flop: { small: { all: [5, 10, 20, 60], some: [] }, medium: { all: [], some: [5, 20] }, large: { all: [5], some: [] } } } } });
  const page = await open(t, { svc: await scripted({ presets: changed }) });
  threeForm(page, { street: 'flop' });
  const why = () => [...page.$('f-three-why').children].map((node) => node.textContent);
  assert.deepEqual(why(), [`${FLOP_FIRST} 작은 트리는 시작 스택 5~20BB·60BB를 받습니다.`]);
  page.pick('f-three-tree', 'medium');
  assert.deepEqual(why(), [`${FLOP_FIRST} 중간 트리는 시작 스택 5BB·20BB 가운데 팟이 큰 일부를 받습니다.`]);
  page.pick('f-three-tree', 'large');
  assert.deepEqual([why(), page.$('f-three-depth').value], [[`${FLOP_FIRST} 큰 트리는 시작 스택 5BB를 받습니다.`], '5']);
  // (And of a refusal, by the tree that was asked for.)
  page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-tree', ends: 943_455, mostEnds: 73_062 };
  await submit(page);
  assert.equal(page.status(), `${FLOP_FIRST} 이 스팟의 트리는 그보다 큽니다. 큰 트리는 시작 스택 5BB를 받습니다.`);
});

test('where a stack or a tree is moved to, of whatever the service takes: 100 big blinds if all of it is taken, or the largest that is; the first time that is not said', async (t) => {
  const takes = { flop: { small: { all: [5, 20], some: [] }, medium: { all: [5], some: [] }, large: { all: [], some: [] } },
    turn: { small: { all: [5, 20], some: [40, 100] }, medium: { all: [], some: [10, 40] }, large: { all: [5, 100], some: [200] } },
    river: { small: { all: [5, 10], some: [] }, medium: { all: [5, 10], some: [] }, large: { all: [5, 10], some: [] } } };
  const page = await open(t, { svc: await scripted({ presets: (given) => ({ ...given, threeway: { ...given.threeway, takes, depths: { ...given.threeway.depths, flop: [5, 20, 60] } } }) }) });
  const picked = () => [page.$('f-three-tree').value, page.$('f-three-depth').value, page.$('f-three-moved').textContent];
  const moved = (from, to) => `시작 스택 ${from}BB는 이 스트리트와 트리에서 받지 않아 ${to}BB로 바꿨습니다.`;
  page.pick('f-street', 'river');
  page.pick('f-players', '3');
  assert.deepEqual(picked(), ['small', '10', '']);
  page.pick('f-street', 'turn');
  assert.deepEqual(picked(), ['small', '20', moved(10, 20)]);
  page.pick('f-three-tree', 'medium');
  assert.deepEqual(picked(), ['medium', '40', moved(20, 40)]);
  page.pick('f-three-tree', 'large');
  assert.deepEqual(picked(), ['large', '100', moved(40, 100)]);
  // (Which stacks lie side by side is by those of the street: a flop of this service has none between 5 and 20.)
  page.pick('f-street', 'flop');
  assert.equal(page.$('f-three-why').children[0].textContent, `${FLOP_FIRST} 작은 트리는 시작 스택 5~20BB를 받습니다.`);
});

test('a service that does not say what it takes marks nothing and moves nothing but a stack the street does not have', async (t) => {
  const page = await open(t, { svc: await scripted({ presets: without('takes') }) });
  const picked = () => [page.$('f-three-tree').value, page.$('f-three-depth').value, page.$('f-three-moved').textContent];
  page.pick('f-street', 'flop');
  page.pick('f-players', '3');
  assert.deepEqual(picked(), ['small', '5', '']);
  page.pick('f-street', 'turn');
  page.pick('f-three-depth', '150');
  page.pick('f-three-tree', 'large');
  page.pick('f-street', 'flop');
  assert.deepEqual(picked(), ['large', '100', '시작 스택 150BB는 이 스트리트와 트리에서 받지 않아 100BB로 바꿨습니다.']);
  assert.equal([...options(page, 'f-three-depth'), ...options(page, 'f-three-tree')].some(([, text, off]) => off || /받/.test(text)), false);
  assert.equal(page.$('f-three-why').hidden, true);
  page.pick('f-three-depth', '40');
  page.pick('f-street', 'river');
  assert.deepEqual(picked(), ['large', '40', '']);
  const fresh = await open(t, { svc: await scripted({ presets: without('takes') }) });
  fresh.pick('f-players', '3');
  assert.deepEqual([fresh.$('f-three-tree').value, fresh.$('f-three-depth').value], ['small', '100']);
});

// ---------------------------------------------------------------- C6: why it was refused
/** What the real service said to a request, as an answer the page may be given again. */
const refusedBy = async (real, route, body) => { const { status: _s, ...answer } = await real.json('POST', route, body); assert.equal(answer.ok, false, `${route} ${JSON.stringify(body)}`); return answer; };

test('why a spot of three was refused, in the numbers the service gave, one reason after another', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real) });
  const said = async (body, sent = null) => {
    await page.controller.build(body);
    await page.settled();
    const { answer } = page.svc.sent('/api/lab/spot').at(-1);
    assert.equal(answer.ok, false, JSON.stringify(body));
    if (sent !== null) assert.deepEqual([answer.code, answer.reason ?? null], sent);
    return page.status();
  };
  const icm = (stacks, more = {}) => ({ ...RIVER, depth: 20, icm: { stacks, payouts: [5000, 3000, 2000] }, ...more });
  const STACKS = '좌석별 스택이 맞지 않습니다. 세 사람 가운데 가장 작은 스택이 시작 스택과 같아야 하고, 다른 자리도 블라인드·앤티를 내고 0.01BB 이상 남아야 합니다. 핸드를 시작할 때의 스택은 어느 자리든 2,000BB 이하여야 합니다.';
  const SIDE_FLOP = (first) => `${first} 사이드팟이 있으면 작은 트리는 시작 스택(세 사람 가운데 가장 작은 쪽) ${SIDE_TAKES} 받습니다.`;
  const SIDE_LARGE = '사이드팟이 있으면 큰 트리로 플랍을 풀지 않습니다. 목표 시간 안에 풀리는 것을 확인한 크기가 없습니다.';
  const DEPTH = '앞 스트리트의 벳과 콜 뒤에 남는 스택이 없거나 너무 적어 만들 수 없습니다.';
  const spec = (reason) => ['LAB_SPEC_INVALID', reason];
  const table = [
    [{ ...FLOP, depth: 20 }, ['LAB_TOO_LARGE', 'threeway-tree'], `${FLOP_FIRST} 이 스팟의 트리는 그보다 큽니다. ${FLOP_TAKES}`],
    [{ ...FLOP, tree: 'large' }, ['LAB_TOO_LARGE', 'threeway-tree'], LARGE_FLOP],
    [{ ...TURN, tree: 'large', depth: 200 }, ['LAB_TOO_LARGE', 'threeway-tree'], '3인 턴은 목표 시간 안에 풀리는 것을 확인한 크기까지만 받습니다. 이 스팟의 트리는 그보다 큽니다. 큰 트리는 시작 스택 5~20BB와, 40~100BB 가운데 팟이 큰 일부를 받습니다.'],
    [{ ...RIVER, depth: 5, flopLine: 'bet75-call', turnLine: 'bet75-call' }, spec('depth'), DEPTH],
    [{ ...RIVER, caller: 'UTG' }, spec('threeway-line'), '이 세 자리나 이전 라인으로는 3인 스팟을 만들 수 없습니다.'],
    // (A side pot: how large the tree is, the largest that is solved, and of which stacks some are. 2 big blinds, and the 1 of an ante.)
    [{ ...FLOP, depth: 20, icm: { stacks: [30, 25, 20, 22, 8, 22], payouts: [5000, 3000, 2000] } }, ['LAB_TOO_LARGE', 'threeway-tree'], SIDE_FLOP],
    [{ ...FLOP, depth: 40, ante: 'bb' }, ['LAB_TOO_LARGE', 'threeway-tree'], SIDE_FLOP],
    [{ ...FLOP, tree: 'large', ante: 'bb' }, ['LAB_TOO_LARGE', 'threeway-tree'], SIDE_LARGE],
    [icm([30, 25, 20, 19, 8, 20.5]), spec('icm-stacks'), STACKS],
    [icm([30, 25, 20, 22, 8, 20.5], { icm: { stacks: [30, 25, 20, 22, 8, 20.5], payouts: [5000, 3000] } }), spec('icm-payouts'), '상금 구조를 이 인원에 쓸 수 없습니다. 입상 자리 수와 지분(합 10000)을 확인해 주세요.'],
    [icm([30, 25, 20, 22, 8, 20.5], { icm: { stacks: [30, 25, 20, 22, 8, 20.5], payouts: 'winner-take-all' } }), spec('icm-chip'), '승자 독식은 칩 EV와 같습니다. 칩 EV를 고르거나 다른 상금 구조를 골라 주세요.'],
    [icm(null, { seated: 5, icm: { stacks: Array(5).fill(20), payouts: Array(5).fill(2000) } }), spec('icm-flat'), '팟을 따도 세 사람 가운데 누군가의 상금 가치가 거의 달라지지 않아 토너먼트($EV)로 풀 수 없습니다.'],
    // A folded small blind keeps a hundredth of a big blind; one that has less cannot have posted its half.
    [icm([30, 25, 20, 22, 0.5099, 20.5]), spec('icm-stacks'), STACKS],
    [icm([2000.25, 25, 20, 22, 8, 20.5]), spec('icm-stacks'), STACKS],
    [icm([30, 25, 20, 22, 2000.25, 20.5]), spec('icm-stacks'), STACKS],
  ];
  const heard = [];
  for (const [body, sent] of table) heard.push(await said(body, sent));
  const numbers = ({ ends, mostEnds }) => `이 스팟의 트리는 핸드가 끝나는 자리가 ${ends.toLocaleString('en-US')}개이고, 목표 시간 안에 풀리는 것을 확인한 크기는 ${mostEnds.toLocaleString('en-US')}개까지입니다.`;
  const answers = page.svc.sent('/api/lab/spot').map(({ answer }) => answer);
  assert.deepEqual(heard, table.map(([, , text], k) => (typeof text === 'function' ? text(numbers(answers[k])) : text)));
  assert.equal(heard.some((text) => ADVICE.test(text.replace('칩 EV를 고르거나 다른 상금 구조를 골라 주세요.', ''))), false);
  // On the edge of each they are spots.
  for (const body of [icm([30, 25, 20, 22, 0.51, 20.5]), icm([2000, 25, 20, 22, 8, 20.5]), icm([30, 25, 20, 22, 2000, 20.5]), icm([30, 25, 22, 20, 8, 21]), icm([30, 25, 22, 20, 8, 21.5]), icm([30, 25, 200, 20, 8, 60])]) {
    await page.controller.build(body);
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/spot').at(-1).answer.ok, true, JSON.stringify(body.icm.stacks));
  }
});

test('the refusals of a solve: its hands, its time, its memory, a game that is on; each by the words of three', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await makeThree(page, { street: 'turn', depth: 5 });
  const base = page.controller.state.flop.estimate;
  assert.equal(base.fits, true);
  const refused = async (more) => {
    page.svc.threeEstimate = { ...base, fits: false, ...more };
    page.pick('flop-threads', page.$('flop-threads').value === '1' ? '2' : '1');
    await page.settled();
    assert.equal(page.$('flop-solve').disabled, true);
    return panel(page);
  };
  const many = await refused({ reason: 'threeway-time', solveBound: 'at-least', hands: 3384, mostHands: 1548, solveMs: 100_000, limitMs: 300_000 });
  assert.ok(many.includes('세 레인지의 손이 모두 3,384개라 시작하지 않습니다. 목표 시간 안에 풀리는 것을 확인한 계산량으로 셈하면 이 트리에서는 1,548개까지입니다.'), many.join('\n'));
  assert.equal(many.some((line) => /반복 한 번에|다 푸는 데/.test(line)), false, 'a lower bound is not said as a time');
  const long = await refused({ reason: 'threeway-time', solveBound: 'about', threads: 2, solveMs: 367_000, limitMs: 300_000 });
  assert.ok(long.includes('다 푸는 데 약 6분 7초로 예상되어 시한 5분을 넘으므로 시작하지 않습니다. 스레드 2개로 낸 예상입니다.'), long.join('\n'));
  const close = await refused({ reason: 'threeway-time', solveBound: 'about', threads: 1, solveMs: 300_002, limitMs: 300_000 });
  assert.ok(close.includes('다 푸는 데 시한 5분을 조금 넘을 것으로 예상되어 시작하지 않습니다. 스레드 1개로 낸 예상입니다.'), close.join('\n'));
  const memory = await refused({ reason: 'memory', bytes: 9.05 * GIB, limit: 6.45 * GIB });
  assert.ok(memory.includes('스레드 하나로도 필요한 메모리 9.1GB가 한도 6.4GB를 넘어 시작하지 않습니다.'), memory.join('\n'));
  for (const lines of [many, long, close, memory]) assert.doesNotMatch(lines.join(' '), ADVICE);
  // The same said by a start that was refused (since what was told, something changed).
  page.svc.threeEstimate = base;
  page.pick('flop-threads', '');
  await page.settled();
  const starts = [
    [{ code: 'LAB_TOO_LARGE', reason: 'threeway-time', solveBound: 'at-least', hands: 3384, mostHands: 1548, solveMs: 100_000, limitMs: 300_000 }, '세 레인지의 손이 모두 3,384개라 시작하지 않습니다. 목표 시간 안에 풀리는 것을 확인한 계산량으로 셈하면 이 트리에서는 1,548개까지입니다.'],
    [{ code: 'LAB_TOO_LARGE', reason: 'threeway-time', solveBound: 'about', hands: 9, mostHands: 99, solveMs: 367_000, limitMs: 300_000 }, '다 푸는 데 약 6분 7초로 예상되어 시한 5분을 넘으므로 시작하지 않습니다.'],
    [{ code: 'LAB_TOO_LARGE', reason: 'memory', needed: 9.05 * GIB, limit: 6.45 * GIB }, '스레드 하나로도 필요한 메모리 9.1GB가 한도 6.4GB를 넘어 시작하지 않습니다.'],
    [{ code: 'LAB_TOO_LARGE' }, '이 3인 스팟은 풀이 한도를 넘습니다.'],
    [{ code: 'LAB_TOO_LARGE', reason: 'a reason this page does not know' }, '이 3인 스팟은 풀이 한도를 넘습니다.'],
  ];
  const heard = [];
  for (const [answer] of starts) {
    page.svc.refusals['/api/lab/solve'] = { ok: false, ...answer };
    await start(page);
    heard.push(page.status());
  }
  assert.deepEqual(heard, starts.map(([, text]) => text));
  // (Of a flop only.)
  const flop = await open(t, { svc: await scripted() });
  await makeThree(flop, { street: 'flop', depth: 5 });
  flop.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-game' };
  await start(flop);
  assert.equal(flop.status(), '게임이 진행 중인 동안에는 3인 플랍 풀이를 시작하지 않습니다.');
});

test('the numbers of a refusal are those of the real service\'s answers: hands, memory and a game that is on', async (t) => {
  const ALL = Object.fromEntries('AKQJT98765432'.split('').flatMap((a, i, ranks) => ranks.slice(i).flatMap((b) => (a === b ? [[a + b, 1]] : [[`${a}${b}s`, 1], [`${a}${b}o`, 1]]))));
  let playing = false;
  const real = await served(t, { playing: () => playing });
  const page = await open(t, { svc: proxied(real) });
  // Every hand for each of the three: more than such a tree was solved for.
  await makeThree(page, { street: 'turn', tree: 'medium', depth: 40, board: BOARD.slice(0, 4) });
  await page.controller.openEditor();
  page.controller.state.editor.draft = [ALL, ALL, ALL];
  await page.controller.submitEdit();
  await page.settled();
  const HANDS = '세 레인지의 손이 모두 3,384개라 시작하지 않습니다. 목표 시간 안에 풀리는 것을 확인한 계산량으로 셈하면 이 트리에서는 2,656개까지입니다.'; // 41,532 ends of 1,506 hands, over this tree's 23,541 ends
  assert.ok(panel(page).includes(HANDS), panel(page).join('\n'));
  assert.equal(page.$('flop-solve').disabled, true);
  const { spotId } = page.controller.state.spot;
  assert.equal(format.labError('LAB_TOO_LARGE', { ...await refusedBy(real, 'solve', { spotId }), asked: { players: 3, street: 'turn', tree: 'medium' } }), HANDS);
  await makeThree(page, { street: 'flop', tree: 'small', depth: 5, board: BOARD.slice(0, 3) });
  playing = true;
  await start(page);
  assert.equal(page.status(), '게임이 진행 중인 동안에는 3인 플랍 풀이를 시작하지 않습니다.');
  const tight = await served(t, { memory: () => 1024 ** 2 });
  const small = await open(t, { svc: proxied(tight) });
  await makeThree(small, { street: 'river', board: BOARD, depth: 20 });
  const { estimate } = small.controller.state.flop;
  assert.deepEqual([estimate.fits, estimate.reason], [false, 'memory']);
  assert.ok(panel(small).includes(`스레드 하나로도 필요한 메모리 ${format.bytesLabel(estimate.bytes)}가 한도 1MB를 넘어 시작하지 않습니다.`), panel(small).join('\n'));
});

test('a refusal is said by what was asked for, whatever spot is on the page and whatever its form says now', async (t) => {
  const page = await open(t, { svc: await scripted() });
  const TOO_LARGE = { ok: false, code: 'LAB_TOO_LARGE' };
  // Two players asked for, a spot of three on the page, the form at three again as the answer comes.
  await makeThree(page, { street: 'river' });
  page.pick('f-players', '2');
  let held = page.svc.hold('/api/lab/spot');
  page.svc.refusals['/api/lab/spot'] = TOO_LARGE;
  page.$('spot-form').dispatch('submit');
  await came(held);
  page.pick('f-players', '3');
  held.go();
  await page.settled();
  assert.equal(page.status(), '이 스팟은 풀이 한도를 넘습니다. 레인지를 줄이거나 더 가벼운 벳 크기 설정을 골라 주세요.');
  // Three asked for, a spot of two on the page, the form at two.
  page.pick('f-players', '2');
  await submit(page);
  assert.equal(page.controller.state.spot.spec.kind, undefined);
  threeForm(page, { street: 'flop', tree: 'medium', depth: 5 });
  held = page.svc.hold('/api/lab/spot');
  page.svc.refusals['/api/lab/spot'] = { ...TOO_LARGE, reason: 'threeway-tree', ends: 5, mostEnds: 4 };
  page.$('spot-form').dispatch('submit');
  await came(held);
  page.pick('f-players', '2');
  page.pick('f-street', 'turn');
  held.go();
  await page.settled();
  assert.equal(page.status(), `${FLOP_FIRST} 이 스팟의 트리는 그보다 큽니다. ${FLOP_TAKES.replace('작은', '중간')}`);
});

test('a refusal of three that comes when the page shows another tab, or is covered, says no number: only that there was one, and on the spot tab the way to ask again', async (t) => {
  const LATE = '3인 스팟 화면을 떠나 있는 동안 거절된 요청이 있습니다. 이유를 보려면 "스팟 풀이" 탭에서 다시 시도해 주세요.';
  for (const [away, back] of [[(page) => page.controller.setMode('trainer'), (page) => page.controller.setMode('spot')], [(page) => page.hide(), (page) => page.back()]]) {
    const page = await open(t, { svc: await scripted() });
    page.pick('f-street', 'river');
    await submit(page);
    threeForm(page, { street: 'flop', tree: 'small', depth: 5 });
    const held = page.svc.hold('/api/lab/spot');
    page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-tree', ends: 5, mostEnds: 4 };
    page.$('spot-form').dispatch('submit');
    await came(held);
    void away(page);
    held.go();
    await page.settled();
    assert.equal(page.status(), LATE);
    if (page.controller.state.mode === 'trainer') assert.equal(page.$('lab-retry-change').hidden, true, 'three are made on the spot tab');
    await back(page);
    await page.settled();
    assert.deepEqual([page.status(), page.$('lab-retry-change').hidden], [LATE, false]);
    const { body } = page.svc.sent('/api/lab/spot').at(-1);
    page.$('lab-retry-change').click();
    await page.settled();
    assert.deepEqual(page.svc.sent('/api/lab/spot').at(-1).body, body);
    assert.equal(page.controller.state.spot.spec.kind, 'threeway');
  }
});

test('a flop of two or a spot of three that is asked for, and refused, while the page is covered or locked: no number either, and why once it is asked again', async (t) => {
  const TWO = '플랍 화면을 떠나 있는 동안 거절된 요청이 있습니다. 이유를 보려면 다시 시도해 주세요.';
  const LATE = '3인 스팟 화면을 떠나 있는 동안 거절된 요청이 있습니다. 이유를 보려면 "스팟 풀이" 탭에서 다시 시도해 주세요.';
  const forms = { two: [(page) => { page.pick('f-street', 'flop'); page.pick('f-depth', '40'); }, { reason: 'shape', actions: 9_999_999, maxActions: 3_583_512, depth: 40 }, TWO, /9,999,999/],
    three: [(page) => threeForm(page, { street: 'flop', tree: 'small', depth: 5 }), { reason: 'threeway-tree', ends: 943_455, mostEnds: 73_062 }, LATE, new RegExp(FLOP_FIRST)] };
  const ways = { covered: [(page) => page.hide(), (page) => page.back()],
    locked: [async (page) => { page.svc.locked = 'GRID_LOCKED'; page.checkGate(); await page.settled(); page.svc.locked = null; }, (page) => page.checkGate()] };
  for (const [who, [fill, numbers, late, why]] of Object.entries(forms)) for (const [how, [away, back]] of Object.entries(ways)) await t.test(`${who}, ${how}`, async (tt) => {
    const page = await open(tt, { svc: await scripted() });
    page.pick('f-street', 'river');
    await submit(page);
    await away(page);
    await page.settled();
    assert.deepEqual([page.controller.state.veiled, page.controller.state.locked], [how === 'covered', how === 'locked']);
    fill(page);
    const refused = () => { page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_TOO_LARGE', ...numbers }; };
    refused();
    await submit(page);
    assert.deepEqual([page.controller.state.error, page.controller.state.refused], [who === 'two' ? 'FLOP_LATE' : 'THREE_LATE', null]);
    await back(page);
    await page.settled();
    assert.deepEqual([page.status(), page.$('lab-retry-change').hidden, page.controller.state.veiled, page.controller.state.locked], [late, false, false, false]);
    refused();
    page.$('lab-retry-change').click();
    await page.settled();
    assert.match(page.status(), why);
  });
});

test('a spot or a solve of three that is gone is said to be one of three', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await stoodThree(page, { street: 'river' });
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_NOT_FOUND' };
  await page.poll();
  assert.equal(page.controller.state.spot, null);
  assert.equal(page.status(), '이 3인 풀이나 스팟을 더 쓸 수 없습니다(풀이가 실패했거나, 15분 동안 보지 않아 내려갔거나, 다른 창에서 다른 풀이를 시작했거나, 스팟을 많이 만들었거나, 연구실이 닫혔을 수 있습니다). 폼에 남은 입력으로 스팟을 다시 만들어 주세요(무작위 보드면 새 보드가 나오고, 고친 레인지는 다시 고쳐야 합니다).');
  assert.deepEqual([gains(page), page.$('solve-panel').hidden, page.$('flop-panel').hidden], [null, true, true]);
});

// ---------------------------------------------------------------- C7: what it takes, then the start
test('on every street a spot of three is made, what it takes is said, and it is solved when told, never before that is known to fit', async (t) => {
  for (const [street, depth] of [['river', 20], ['turn', 5], ['flop', 5]]) {
    const page = await open(t, { svc: await scripted() });
    await makeThree(page, { street, depth });
    const at = page.controller.state.flop.estimate;
    assert.equal(page.$('flop-panel').getAttribute('aria-label'), '3인 풀이 시작');
    assert.deepEqual([page.svc.sent('/api/lab/solve').length, page.$('flop-panel').hidden, page.$('flop-solve').hidden, page.$('flop-solve').disabled, page.$('flop-solve').textContent], [0, false, false, false, '풀기'], street);
    const time = (ms) => (ms < 100 ? '0.1초 미만' : `약 ${format.durationLabel(ms)}`);
    assert.deepEqual(panel(page), [
      `필요한 메모리 ${format.bytesLabel(at.bytes)} · 한도 ${format.limitLabel(at.limit)} · 스레드 ${at.threads}개`,
      `끝나는 자리 ${at.ends.toLocaleString('en-US')}개 · 세 레인지의 손 ${at.hands.toLocaleString('en-US')}개 · 반복 한 번에 ${time(at.perIterationMs)}`,
      `다 푸는 데 ${time(at.solveMs)} · 시한 ${format.durationLabel(at.limitMs)}(반복이 끝날 때마다 확인하고, 넘으면 그 자리에서 멈춥니다)`,
      '시간은 크기의 차수이지 약속이 아닙니다(이 컴퓨터의 다른 일과 수렴 속도에 따라 달라집니다).'], street);
    await start(page);
    assert.deepEqual(page.svc.sent('/api/lab/solve', 'POST').map(({ body }) => body), [{ spotId: page.controller.state.spot.spotId }], street);
  }
});

test('the panel of three: a tenth of a second is not said as none, a tournament\'s times are rougher, and a start waits for what it takes', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await makeThree(page, { street: 'river', depth: 20, icm: ICM.icm, ante: true, board: BOARD });
  const base = page.controller.state.flop.estimate;
  const told = async (more) => { page.svc.threeEstimate = { ...base, ...more }; page.pick('flop-threads', page.$('flop-threads').value === '1' ? '2' : '1'); await page.settled(); return panel(page); };
  const quick = await told({ perIterationMs: 99.9, solveMs: 99.9, threads: 1 });
  assert.match(quick[1], /반복 한 번에 0\.1초 미만$/);
  assert.match(quick[2], /^다 푸는 데 0\.1초 미만 · 시한 5분\(/);
  assert.match(quick[0], /스레드 1개$/);
  assert.equal(quick.at(-1), '토너먼트($EV) 스팟의 시간은 칩보다 거친 추정입니다.');
  const slow = await told({ perIterationMs: 100, solveMs: 240_000 });
  assert.match(slow[1], /반복 한 번에 약 0\.1초$/);
  assert.match(slow[2], /^다 푸는 데 약 4분 · 시한 5분\(/);
  assert.doesNotMatch(slow.join('\n'), /WebAssembly|JavaScript/);
  // What is said in the warning's colours is the refusal, whichever line it is.
  const refusedLines = await told({ fits: false, reason: 'threeway-time', solveBound: 'at-least', hands: 3384, mostHands: 1548 });
  const warned = [...page.$('flop-estimate').children].filter((node) => /ui-banner--warn/.test(node.className)).map((node) => node.textContent);
  assert.deepEqual([refusedLines.length, warned.length], [5, 1]);
  assert.match(warned[0], /^세 레인지의 손이 모두 3,384개라/);
  // Not known yet, or not told: no start.
  page.svc.threeEstimate = base;
  const held = page.svc.hold('/api/lab/estimate');
  page.pick('flop-threads', '');
  await came(held);
  assert.deepEqual([panel(page), page.$('flop-solve').disabled], [['이 풀이에 드는 메모리와 시간을 계산하고 있습니다.'], true]);
  held.go();
  await page.settled();
  assert.equal(page.$('flop-solve').disabled, false);
  page.svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LAB_FAILED' };
  page.pick('flop-threads', '1');
  await page.settled();
  assert.deepEqual([page.$('flop-solve').disabled, page.$('flop-estimate-again').hidden], [true, false]);
  page.svc.refusals['/api/lab/estimate'] = { ok: false, code: 'LAB_TOO_LARGE' };
  page.$('flop-estimate-again').click();
  await page.settled();
  assert.equal(panel(page)[0], '이 3인 스팟은 풀이 한도를 넘습니다.');
  assert.equal(page.svc.sent('/api/lab/solve').length, 0);
});

// ---------------------------------------------------------------- C8: a flop's rules, whatever the street
const LOCKED = '측정 실행 중에는 3인 풀이를 보이지 않습니다. 그 실행이 끝나면 다시 보입니다.';
const ELSEWHERE = '3인 풀이의 상태는 "스팟 풀이" 탭에서 봅니다.';
const GAIN = /최적 대응 이득|0\.28%|0\.02BB/;
const STREET_FORMS = { turn: { street: 'turn', depth: 5 }, river: { street: 'river', depth: 20 } };
/** Everything of a solve that the page showed is off it. */
function nothingSaid(page, why) {
  assert.deepEqual([gains(page), page.$('lab-view').querySelector('.lab-node')], [null, null], why);
  assert.doesNotMatch(`${page.view()}${page.line()}${page.$('solve-note').textContent}`, /팟 \d{5,}BB/, why);
  assert.doesNotMatch(`${page.view()}${page.line()}${page.$('solve-note').textContent}`, GAIN, why);
}
for (const [street, form] of Object.entries(STREET_FORMS)) {
  test(`a ${street} of three is shown by a flop's rules: a measurement run takes everything of it but the stop, and it is said again when that is over`, async (t) => {
    const page = await open(t, { svc: await scripted() });
    page.svc.stamp = true;
    await stoodThree(page, form);
    assert.equal(gains(page).length, 4);
    assert.match(page.view(), /팟 240001BB/);
    page.svc.stand(280, 'running');
    await page.poll();
    assert.equal(gains(page).length, 4, 'while it runs, what was measured last');
    page.svc.locked = 'GRID_LOCKED';
    await page.poll();
    nothingSaid(page, 'locked');
    assert.deepEqual([page.line(), page.$('solve-stop').hidden, page.$('solve-stop').disabled, page.$('flop-panel').hidden], [LOCKED, false, false, true]);
    page.$('solve-stop').click();
    await page.settled();
    assert.equal(page.svc.solve.state, 'done');
    nothingSaid(page, 'stopped under the lock');
    page.svc.locked = null;
    await page.poll();
    assert.match(page.line(), /^중지함 · 반복 280 · /);
    assert.equal(gains(page).length, 4);
    assert.match(page.view(), /팟 28000\dBB/);
  });

  test(`a ${street} of three that was covered is asked about before anything of it is shown, and not at all from another tab`, async (t) => {
    const page = await open(t, { svc: await scripted(), search: `?game=${GAME}&hand=3` });
    await page.controller.setMode('spot');
    page.svc.stamp = true;
    await stoodThree(page, form);
    const lab = (from) => page.svc.requests.slice(from).filter(({ route }) => ['/api/lab/solve', '/api/lab/node', '/api/lab/deal', '/api/lab/estimate'].includes(route)).map(({ method, route }) => `${method} ${route.slice(9)}`);
    for (const [away, back] of [[() => page.hide(), () => page.back()], [() => page.endMinute(), () => page.checkGate()], [() => page.$('tab-trainer').click(), () => page.$('tab-spot').click()],
      [() => page.$('tab-mine').click(), () => page.$('tab-spot').click()], [() => page.$('tab-icm').click(), () => page.$('tab-spot').click()]]) {
      let from = page.svc.requests.length;
      away();
      await page.settled();
      nothingSaid(page, 'away');
      page.controller.repaint();
      await page.settled();
      assert.deepEqual([lab(from), page.live().length], [[], 0], 'nothing of it is asked while it is not shown');
      from = page.svc.requests.length;
      back();
      await page.settled();
      assert.deepEqual(lab(from).filter((route) => !route.endsWith('estimate')), ['GET solve', 'POST node']);
      assert.equal(gains(page).length, 4);
    }
  });

  test(`a paint that fails leaves no gains of a ${street} of three on the page`, async (t) => {
    const page = await open(t, { svc: await scripted() });
    page.svc.stamp = true;
    await stoodThree(page, form);
    const mend = page.breakPaint();
    page.controller.repaint();
    nothingSaid(page, 'the paint failed');
    mend();
    await page.settled();
    assert.equal(gains(page).length, 4);
  });
}

test('on another tab a spot of three is said to be on the spot tab, and nothing of it is there', async (t) => {
  const page = await open(t, { svc: await scripted(), search: `?game=${GAME}&hand=3` });
  const [OF_TWO, OF_THREE] = [['solve', 'edit', 'flop', 'distance', 'value', 'gap', 'novalue', 'mine'].map((name) => `help-post-${name}`), ['solve', 'gain', 'value', 'use'].map((name) => `help-three-${name}`)];
  const help = () => [...OF_TWO, ...OF_THREE].filter((id) => !need(page, id).hidden);
  await page.controller.setMode('spot');
  assert.deepEqual(help(), OF_TWO);
  await stoodThree(page, { street: 'river' });
  assert.deepEqual(help(), OF_THREE);
  await page.controller.setMode('trainer');
  await page.settled();
  assert.equal(page.line(), ELSEWHERE);
  assert.match(page.view(), new RegExp(TRAINER_ELSEWHERE.replace(/[".]/g, '\\$&')));
  assert.doesNotMatch(page.view(), /시작 팟|문제가 나옵니다|문제를 준비/);
  assert.equal(page.svc.sent('/api/lab/deal').length, 0);
  // (What the foot of the page says is of the tab: this one's spots are of two.)
  assert.equal(page.$('lab-honesty').textContent, format.LAB_HONESTY_KO);
  assert.deepEqual(help(), OF_TWO);
  assert.doesNotMatch(saidOfThree(page).replace(TRAINER_ELSEWHERE, '').replace(format.LAB_HONESTY_KO, ''), HEADS_UP);
  await page.controller.setMode('mine');
  await page.settled();
  assert.match(page.view(), /지금 풀어 둔 프리셋 스팟은 "스팟 풀이" 탭에 있습니다\./);
  assert.equal(page.line(), ELSEWHERE);
});

// ---------------------------------------------------------------- C9: where a solve of three stands
const NOTE = '이득이 작다는 것은 혼자 전략을 바꿔 더 얻을 것이 적다는 뜻입니다. 다른 근사해가 없다는 뜻은 아닙니다.';
test('where a solve of three stands, and the gains of each', async (t) => {
  // (Each on a page and a solve of its own: one solve says these in no order.)
  let page = null;
  const at = async (iteration, state, more) => {
    page = await open(t, { svc: await scripted() });
    page.svc.stamp = true;
    await makeThree(page, { street: 'river', trio: 'CO:BTN', depth: 20 });
    await start(page);
    page.svc.stand(iteration, state, more);
    await page.poll();
    assert.doesNotMatch(saidOfThree(page), HEADS_UP);
    return [page.line(), gains(page)];
  };
  // (Of the three the big blind acts first, then the cutoff and the button.)
  const measured = { gains: [0.012, 0.096, 0.004], gainShares: [0.0015, 0.012, 0.0005], maxGainShare: 0.012 };
  const TABLE = [['자리', '이득', '팟 대비'], ['BB', '0.01BB', '0.15%'], ['CO', '0.1BB', '1.20% · 최대'], ['BTN', '0.004BB', '0.05%']];
  assert.deepEqual(await at(40, 'running', { ...measured, converged: false, elapsedMs: 100_000 }),
    ['푸는 중 · 반복 40/300 · 플레이어별 최적 대응 이득 최대 팟의 1.20% · 1분 40초/5분 · 지금 속도로 길어야 3분 20초 남음', TABLE]);
  const said = () => [...page.$('lab-view').querySelectorAll('.lab-gains-note')].map((node) => node.textContent);
  assert.deepEqual(said(), ['한 사람만 전략을 바꿔 더 얻을 수 있는 최대치입니다. 반복 40에서 쟀고, 이 풀이 전체의 수치이지 손패 하나의 오차가 아닙니다. 비율은 시작 팟에 대한 것입니다.']);
  assert.equal(page.$('solve-note').textContent, NOTE);
  // Between two looks at the gains it says when they were measured.
  assert.deepEqual(await at(47, 'running', { ...measured, measuredAt: 40, converged: null, elapsedMs: 4_700 }),
    ['푸는 중 · 반복 47/300 · 플레이어별 최적 대응 이득 최대 팟의 1.20%(반복 40에서 잰 값) · 4.7초/5분 · 지금 속도로 길어야 25초 남음', TABLE]);
  assert.match(said()[0], /반복 40에서 쟀고/);
  assert.deepEqual([...page.$('lab-view').querySelector('.lab-gains').querySelectorAll('tr')].map((row) => row.classList.contains('is-most')), [false, false, true, false]);
  const small = { gains: [0.012, 0.0224, 0.004], gainShares: [0.0015, 0.0028, 0.0005], maxGainShare: 0.0028 };
  assert.deepEqual((await at(240, 'done', { ...small, stopped: 'goal', converged: true }))[0], '목표 도달 · 반복 240 · 플레이어별 최적 대응 이득 최대 팟의 0.28%');
  assert.deepEqual((await at(100, 'done', { ...measured, stopped: 'deadline', converged: false, elapsedMs: 300_400 }))[0], '시간 한도 · 반복 100 · 플레이어별 최적 대응 이득 최대 팟의 1.20% · 덜 풀림');
  // (At its last iteration, short of the goal of 0.3% and close enough to count as done.)
  const close = { gains: [0.012, 0.032, 0.004], gainShares: [0.0015, 0.004, 0.0005], maxGainShare: 0.004 };
  assert.deepEqual((await at(300, 'done', { ...close, stopped: 'target', converged: true }))[0], '반복 완료 · 반복 300 · 플레이어별 최적 대응 이득 최대 팟의 0.40%');
  // (One that is over was measured as it ended, unless it made no iteration: the service takes nothing else from its solver.)
  assert.deepEqual(await at(47, 'done', { ...measured, stopped: 'stopped', converged: false }), ['중지함 · 반복 47 · 플레이어별 최적 대응 이득 최대 팟의 1.20% · 덜 풀림', TABLE]);
  assert.equal(page.$('solve-note').textContent, NOTE);
  const none = { gains: null, gainShares: null, maxGainShare: null, measuredAt: null, converged: null };
  assert.deepEqual(await at(0, 'done', { ...none, stopped: 'stopped' }), ['중지함 · 반복 0 · 플레이어별 최적 대응 이득 측정 전', null]);
  assert.equal(page.$('solve-note').textContent, '한 번도 반복하지 않고 멈춘 풀이입니다. "더 풀기"를 누르면 이어서 풉니다.');
  assert.deepEqual(await at(3, 'running', { ...none, elapsedMs: 3000 }), ['푸는 중 · 반복 3/300 · 플레이어별 최적 대응 이득 측정 전 · 3.0초/5분 · 지금 속도로 길어야 4분 57초 남음', null]);
});

test('the scripted solve of three stands as a real one can: measured where the solver measures, over once a look on the way finds the goal reached, and told to go on with what it had until the next look (#602)', async (t) => {
  const page = await open(t, { svc: await scripted() });
  const within = { gains: [0.012, 0.0224, 0.004], gainShares: [0.0015, 0.0028, 0.0005], maxGainShare: 0.0028 };
  const past = { gains: [0.012, 0.096, 0.004], gainShares: [0.0015, 0.012, 0.0005], maxGainShare: 0.012 };
  const anew = async (street = 'turn') => { await makeThree(page, { street, depth: 5 }); await start(page); };
  const no = (...at) => assert.throws(() => page.svc.stand(...at), /no solve stands like this/, JSON.stringify(at));
  const says = () => { const { iteration, state, measuredAt, maxGainShare, converged } = page.svc.solve; return [iteration, state, measuredAt, maxGainShare, converged]; };
  // The goal reached on the way is the end of it, and nothing else is.
  for (const at of [[40, 'running', within], [47, 'running', within], [240, 'done', { ...within, stopped: 'stopped' }], [300, 'done', { ...within, stopped: 'target' }], [300, 'done', { ...within, stopped: 'deadline' }],
    [240, 'done', { ...past, stopped: 'goal' }], [247, 'done', { ...within, stopped: 'goal' }], [47, 'running', { ...past, measuredAt: 20 }]]) {
    await anew();
    no(...at);
  }
  // What was measured is said as it was measured, and nothing is said before that: not other gains, nor others at the same place.
  await anew();
  no(3, 'running', past);
  no(3, 'running', { measuredAt: 0 });
  no(20, 'running', { ...past, maxGainShare: 0.02 });
  no(20, 'running', { ...past, converged: true });
  // A solve that runs has not stopped, one that is done has, and where it is is said once.
  no(40, 'running', { ...within, stopped: 'goal' });
  no(40, 'done', { ...past, stopped: null });
  no(40, 'running', { ...past, iteration: 3 });
  for (const target of [null, undefined]) no(40, 'running', { ...past, target });
  no(240, 'done', { stopped: 'goal', maxGainShare: undefined });
  // One that did its last iteration has not been stopped: it is at its target.
  no(300, 'done', { ...past, stopped: 'stopped' });
  page.svc.stand(20, 'running', past);
  no(24, 'running', { gains: [1, 1, 1], gainShares: [0.125, 0.125, 0.125], maxGainShare: 0.125 });
  page.svc.stand(24, 'running');
  assert.deepEqual([says(), page.svc.solve.gains], [[24, 'running', 20, 0.012, null], past.gains]);
  no(19, 'running');
  page.svc.stand(40, 'running', past);
  page.svc.stand(40, 'done');
  assert.deepEqual([says(), page.svc.solve.gains], [[40, 'done', 40, 0.012, false], past.gains]);
  // (As it ends it is measured once more, off the twentieths: found within the goal then, it was stopped all the same.)
  await anew();
  page.svc.stand(47, 'done', { ...within, stopped: 'stopped' });
  assert.deepEqual(says(), [47, 'done', 47, 0.0028, true]);
  // Told to go on: what was measured as it stood, until iteration 60.
  await anew();
  page.svc.stand(47, 'done', { ...past, stopped: 'stopped' });
  for (const [iteration, measuredAt] of [[47, 47], [48, 47], [59, 47], [60, 60], [61, 60]]) {
    if (iteration === 48) no(48, 'running', { gains: [0.012, 0.08, 0.004], gainShares: [0.0015, 0.01, 0.0005], maxGainShare: 0.01 });
    page.svc.stand(iteration, 'running', iteration === 60 ? past : {});
    assert.deepEqual(says(), [iteration, 'running', measuredAt, 0.012, iteration === measuredAt ? false : null]);
  }
  // One that reached the goal and goes on has it still, until the next look.
  await anew();
  page.svc.stand(240, 'done', { ...within, stopped: 'goal' });
  page.svc.stand(259, 'running');
  assert.deepEqual(says(), [259, 'running', 240, 0.0028, null]);
  no(260, 'running', within);
  // What was recorded of the turn is within the goal: a solve that is not said to have reached it does not say that.
  await anew();
  page.svc.stand(40, 'running');
  assert.ok(page.svc.solve.maxGainShare > 0.003 && page.svc.solve.gains.every((gain) => gain > 0));
});

test('what time a solve of three may take: half an hour on a flop, five minutes on the others, as often as it is asked about; told to go on, as much again', async (t) => {
  for (const [form, first, more] of [[{ street: 'river', depth: 20 }, '5분', '9분'], [{ street: 'turn', depth: 5 }, '5분', '9분'], [{ street: 'flop', depth: 5 }, '30분', '34분']]) {
    const page = await open(t, { svc: await scripted() });
    const time = async (...at) => { page.svc.stand(...at); await page.poll(); return page.line().split(' · ').slice(-2); };
    await makeThree(page, form);
    await start(page);
    assert.deepEqual(await time(20, 'running'), [`20초/${first}`, '지금 속도로 길어야 4분 40초 남음'], form.street);
    assert.deepEqual(await time(40, 'running'), [`40초/${first}`, '지금 속도로 길어야 4분 20초 남음'], form.street);
    await time(240, 'done', { stopped: 'stopped' });
    page.$('solve-more').click();
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/solve', 'POST').at(-1).body.iterations, 480);
    assert.deepEqual(await time(250, 'running'), [`4분 10초/${more}`, '지금 속도로 길어야 3분 50초 남음'], form.street);
    assert.deepEqual(await time(260, 'running'), [`4분 20초/${more}`, '지금 속도로 길어야 3분 40초 남음'], form.street);
  }
});

test('the gains of a tournament spot are shares of what the pot is worth to each, and the largest share may be another\'s than the largest gain', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await makeThree(page, { street: 'river', depth: 20, board: BOARD, ante: true, icm: ICM.icm });
  await start(page);
  assert.equal(page.line(), '풀이를 시작하는 중입니다. 메모리를 잡고 스레드를 준비합니다.');
  assert.equal(gains(page), null);
  // Each share is of what the pot is worth to that player in this spot: a little under the largest share of the one it is worth the
  // least to is, to the one it is worth the most to, the largest gain.
  const { potValues } = (await recorded()).spots.icm.done.icm;
  const most = potValues.indexOf(Math.max(...potValues));
  const least = potValues.indexOf(Math.min(...potValues));
  const wanted = potValues.map((_worth, p) => (p === least ? 0.0028 : p === most ? 0.0014 * (1 + potValues[least] / potValues[most]) : 0.0001));
  const won = wanted.map((share, p) => share * potValues[p]);
  const shares = won.map((gain, p) => gain / potValues[p]);
  assert.ok(won[most] > won[least] && shares[most] < shares[least], JSON.stringify(potValues));
  page.svc.stand(240, 'done', { stopped: 'goal', converged: true, gains: won, gainShares: shares, maxGainShare: Math.max(...shares) });
  await page.poll();
  assert.equal(page.line(), '목표 도달 · 반복 240 · 플레이어별 최적 대응 이득 최대 팟 값의 0.28%');
  assert.deepEqual(gains(page), [['자리', '이득', '팟 값 대비'], ...['BB', 'CO', 'BTN'].map((seat, p) => [seat, format.fineAmount(won[p], ' 상금 등가 BB'), `${(shares[p] * 100).toFixed(2)}%${p === least ? ' · 최대' : ''}`])]);
  assert.equal(page.$('lab-view').querySelector('.lab-gains-note').textContent, '한 사람만 전략을 바꿔 더 얻을 수 있는 최대치입니다. 반복 240에서 쟀고, 이 풀이 전체의 수치이지 손패 하나의 오차가 아닙니다. 비율은 시작 팟을 그 사람이 혼자 가졌을 때와 나머지 둘이 똑같이 나눠 가졌을 때의 상금 가치 차이(더 거는 칩 없이)에 대한 것입니다.');
  assert.doesNotMatch(saidOfThree(page), HEADS_UP);
});

// ---------------------------------------------------------------- C10: a solve that failed, was replaced or is in the way
test('a solve of three that failed, moved on, or is asked to start again: nothing it said before is on the page', async (t) => {
  const page = await open(t, { svc: await scripted() });
  page.svc.stamp = true;
  await stoodThree(page, { street: 'river' });
  // It goes on: until it says how it stands, nothing of it.
  let held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
  page.$('solve-more').click();
  await came(held);
  nothingSaid(page, 'told to go on');
  held.go();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: page.controller.state.spot.spotId, solveId: page.controller.state.solve.solveId, iterations: 480 });
  page.svc.stand(480, 'done', { stopped: 'target' });
  await page.poll();
  assert.match(page.view(), /팟 48000\dBB/);
  // A start that cannot be made: the one there is said again as it stands, and why not in the words for any solve.
  page.pick('flop-threads', '1');
  await page.settled();
  held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 9.05 * GIB, limit: 6.45 * GIB };
  await Promise.all([came(held), page.$('flop-solve').click()]);
  nothingSaid(page, 'another start');
  held.go();
  await page.settled();
  assert.equal(page.status(), '스레드 하나로도 필요한 메모리 9.1GB가 한도 6.4GB를 넘어 시작하지 않습니다.');
  assert.equal(gains(page).length, 4);
  // It failed.
  page.svc.failed = true;
  await page.poll();
  nothingSaid(page, 'failed');
  assert.equal(page.line(), '풀이가 실패했습니다.');
  assert.doesNotMatch(saidOfThree(page), HEADS_UP);
});

test('a start that found the solve before it still going down: that one is gone from the service by then, and from the page', async (t) => {
  const page = await open(t, { svc: await scripted() });
  page.svc.stamp = true;
  await stoodThree(page, { street: 'river' });
  page.pick('flop-threads', '1');
  await page.settled();
  const held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_STUCK' };
  page.$('flop-solve').click();
  await came(held);
  // (The answer is made; the service has nothing in the place any more: tools/lab-service.js vacate.)
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_NOT_FOUND' };
  held.go();
  await page.settled();
  nothingSaid(page, 'gone');
  assert.deepEqual([page.controller.state.spot, page.$('solve-panel').hidden, page.$('flop-panel').hidden], [null, true, true]);
  assert.equal(page.status(), format.labError('LAB_STUCK'), 'what to do about it, not only that it is gone (#601)');
});

test('another window\'s solve in the way of a start of three: that is said, and it is replaced only when told', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await makeThree(page, { street: 'river' });
  const other = { solveId: `threeway-${'f'.repeat(24)}`, spotId: `threeway-${'e'.repeat(24)}`, street: 'turn' };
  page.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_OCCUPIED', solve: other };
  await start(page);
  assert.deepEqual([page.$('occupied').hidden, page.$('occupied-replace').disabled, page.$('occupied-replace').textContent], [false, false, '그 풀이를 닫고 풀기']);
  page.$('occupied-replace').click();
  await page.settled();
  assert.deepEqual(page.svc.sent('/api/lab/solve', 'POST').at(-1).body, { spotId: page.controller.state.spot.spotId, replace: other.solveId });
  assert.equal(page.controller.state.solve.state, 'starting');
});

test('a solve of three as good as gone while the page was away: a node read of it is not drawn, and its failure takes everything off', async (t) => {
  const page = await open(t, { svc: await scripted() });
  page.svc.stamp = true;
  await stoodThree(page, { street: 'river' });
  page.svc.failed = true;
  page.after(rows(page)[0]);
  await page.settled();
  nothingSaid(page, 'a read that says it failed');
  assert.equal(page.line(), '풀이가 실패했습니다.');
});

// ---------------------------------------------------------------- C11: what the spot is
const summary = (page) => inside(page, '.lab-summary', 'p').map((node) => node.textContent);
const CAVEAT = '레인지는 100BB 현금 기준표에서 추정한 것입니다. 앤티나 다른 스택 깊이, 토너먼트 상황에 맞춘 레인지가 아닙니다.';
const OVERCALL = 'BB의 레인지는 오픈에만 콜하는 기준표 칸입니다. 앞사람의 콜은 반영하지 않은 추정입니다.';
const SIDEPOT = '스택이 달라 사이드팟이 생길 수 있지만, 가장 작은 스택까지만 거는 게임으로 근사했습니다.';
const LEFT_OUT = '스택이 달라 사이드팟이 생길 수 있지만, 사이드팟까지 나누면 받는 크기를 넘어 가장 작은 스택까지만 거는 게임으로 근사했습니다.';
const LEFT_OUT_PRIZES = `${LEFT_OUT} 이 근사에서는 나머지 두 사람에게 그 차이만큼의 칩이 늘 남으므로, 그 둘이 탈락하는 경우가 상금 계산에 들어가지 않습니다.`;
const PLAYED = (short, least, others, most) => `사이드팟까지 계산합니다. 걸 수 있는 돈은 ${short} ${least}BB, ${others} ${most}BB입니다. ${short}${short === 'BTN' ? '이' : '가'} 올인해 남아 있으면, 나머지 두 사람이 ${short}보다 더 건 칩은 둘만 다투는 사이드팟입니다.`;
const NO_RAISES = '세 명이 남아 있으면 레이즈가 없습니다. 올인한 사람도 남은 사람으로 세므로 그 뒤 두 사람도 서로 레이즈하지 못합니다.';
// What is said of the stacks: no side pot, one that is played for (and that three in a small tree do not raise), one that is left out, by a service
// that leaves only those out and by one that leaves out every one.
const ofStacks = (lines) => lines.filter((line) => line === LEAST || line === NO_RAISES || line.startsWith('사이드팟까지 계산합니다') || line.startsWith('스택이 달라'));
const ICM_VALUES = '행동 값은 상금 등가 BB이고, 0은 스팟을 시작할 때 팟을 셋이 똑같이 나눈 상태입니다. 폴드도 0이 아닐 수 있습니다.';
const CHIP_VALUES = '행동 값은 이 결정부터의 기대 칩 변화(BB)이고 폴드가 0입니다.';
const NO_PROMISE = '3인 게임은 이 방법이 균형에 이른다는 보장이 없습니다. 보이는 전략은 여러 근사해 가운데 하나일 수 있습니다.';
const ESTIMATED = '기준표 v3 + 공개 행동 휴리스틱(보정되지 않은 추정)';

test('what a spot of three is: who, in which order, for how much, by which sizes and ranges, and only the cautions that are its own', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real) });
  const of = async (body) => { await page.controller.build(body); await page.settled(); assert.equal(page.status(), '', JSON.stringify(body)); assert.doesNotMatch(saidOfThree(page), HEADS_UP); return summary(page); };
  assert.deepEqual(await of({ ...RIVER, depth: 100, flopLine: 'xx', turnLine: 'bet33-call' }), [
    '6인 · 싱글 레이즈 팟 · 3명이 남은 리버', '행동 순서: BB(콜) → CO(오픈) → BTN(콜)', '시작 팟 15.92BB · 남은 스택 94.86BB',
    '작은 트리 · 벳 50%, 레이즈는 두 명일 때만 60% 1회 · 세 명이 남아 있으면 벳에 콜과 폴드만 합니다', ALL_IN, LEAST, '시작 스택 100BB',
    '이전 라인: 플랍 — 세 명 모두 체크 · 턴 — 오픈한 사람이 벳 33%, 두 명 모두 콜', `레인지: ${ESTIMATED}`, OVERCALL, CHIP_VALUES, NO_PROMISE]);
  // Another depth, an ante, a tournament: ranges made for a hundred big blinds in cash.
  const ante = await of({ ...RIVER, depth: 100, ante: 'bb', tree: 'medium', caller: 'SB' });
  assert.deepEqual([ante.includes(CAVEAT), ante.includes('시작 스택 100BB · 빅블라인드 앤티 1BB'), ante.includes('행동 순서: SB(콜) → BB(콜) → CO(오픈)')], [true, true, true]);
  assert.ok(ante.includes('중간 트리 · 벳 50%, 레이즈 60% 1회'), ante.join('\n'));
  assert.equal((await of({ ...RIVER, tree: 'large' })).includes(CAVEAT), true);
  const turn = await of(TURN);
  assert.ok(turn.includes('이전 라인: 플랍 — 세 명 모두 체크'), turn.join('\n'));
  assert.equal((await of(FLOP)).some((line) => /이전 라인/.test(line)), false);
  // A tournament is reason enough, at a hundred big blinds and without an ante too.
  const deep = { ...RIVER, depth: 100, icm: { stacks: Array(6).fill(100), payouts: [5000, 3000, 2000] } };
  const { icm: _prizes, ...chips } = deep;
  assert.deepEqual([(await of(deep)).includes(CAVEAT), (await of(chips)).includes(CAVEAT)], [true, false]);
  // The big blind has 17 left and the opener 17.5: half a big blind that the two others can play for.
  const icm = await of(ICM);
  assert.deepEqual([CAVEAT, OVERCALL, NO_PROMISE].map((line) => icm.includes(line)), [true, true, true]);
  assert.deepEqual(ofStacks(icm), [PLAYED('BB', 17, 'CO·BTN', 17.5), NO_RAISES]);
  assert.equal(icm.some((line) => line.endsWith(ICM_VALUES)), true);
  assert.deepEqual([CHIP_VALUES, format.LAB_ICM_SPOT_KO, format.LAB_PRIZE_SPOT_KO, format.LAB_EXPLOIT_SHARES_KO].filter((line) => icm.includes(line)), []);
  assert.ok(icm.includes('시작 스택 20BB(세 사람 가운데 가장 작은 쪽) · 빅블라인드 앤티 1BB'), icm.join('\n'));
  assert.ok(icm.includes('시작 팟 9BB · 남은 스택 BB 17BB · CO 17.5BB · BTN 19.5BB'), icm.join('\n'));
});

test('of the stacks it says what the game does with them: no side pot, one that is played for, or one that is left out and why', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real) });
  const of = async (body) => {
    await page.controller.build(body);
    await page.settled();
    assert.equal(page.status(), '', JSON.stringify(body));
    assert.doesNotMatch(saidOfThree(page), HEADS_UP);
    const { spec } = page.controller.state.spot;
    const { sidePots, approximate } = prepareThreewaySpot(spec);
    return [ofStacks(summary(page)), sidePots, approximate.sidePot];
  };
  const prizes = (co, btn, bb) => ({ stacks: [30, 25, co, btn, 8, bb], payouts: [5000, 3000, 2000] });
  const river = (co, btn, bb, more = {}) => of({ ...RIVER, tree: 'medium', ...more, icm: prizes(co, btn, bb) });
  // Two with the least are no side pot, whatever the third has.
  for (const stacks of [[20, 20, 20], [20, 20, 21], [40, 20, 20], [5, 5, 20]]) assert.deepEqual(await river(...stacks, { depth: Math.min(...stacks) }), [[LEAST], false, false], String(stacks));
  assert.deepEqual(await river(20, 20.0001, 40), [[PLAYED('CO', 17.5, 'BB·BTN', 17.5001)], true, false]);
  assert.deepEqual(await river(22, 20, 21), [[PLAYED('BTN', 17.5, 'BB·CO', 18.5)], true, false]);
  assert.deepEqual(await river(20, 60, 45, { tree: 'small' }), [[PLAYED('CO', 17.5, 'BB·BTN', 42.5), NO_RAISES], true, false]);
  // In chips an ante is what makes one.
  assert.deepEqual(await of({ ...RIVER, ante: 'bb' }), [[PLAYED('BB', 16.5, 'CO·BTN', 17.5), NO_RAISES], true, false]);
  // A flop whose tree is not solved with it, and is without: that it is left out, and in prize money what that leaves out of the prizes.
  const flop = { ...FLOP, tree: 'medium', depth: 10, ante: 'bb' };
  assert.deepEqual(await of(flop), [[LEFT_OUT], false, true]);
  assert.deepEqual(await of({ ...flop, icm: prizes(10, 10, 10) }), [[LEFT_OUT_PRIZES], false, true]);
});

test('a service that leaves every side pot out: the page says of it what it said before, and nothing of side pots that are played for', async (t) => {
  const real = await served(t);
  const said = async (presets) => {
    const page = await open(t, { svc: proxied(real, { presets }) });
    threeForm(page, { street: 'flop', tree: 'medium', depth: 10, ante: true, icm: { stacks: Array(6).fill(10), payouts: [5000, 3000, 2000] } });
    const hidden = ['f-three-stacks-note', 'help-three-capped', 'help-three-side'].map((id) => need(page, id).hidden);
    await submit(page);
    return [hidden, ofStacks(summary(page))];
  };
  assert.deepEqual(await said((given) => given), [[false, true, false], [LEFT_OUT_PRIZES]]);
  assert.deepEqual(await said(withoutSides), [[true, false, true], [LEAST, SIDEPOT]]);
  assert.deepEqual(await said(without('takes')), [[true, false, true], [LEAST, SIDEPOT]]);
  // What it refuses for a side pot, which one that plays for them does not.
  const page = await open(t, { svc: await scripted({ presets: withoutSides }) });
  threeForm(page, { street: 'river', icm: ICM.icm });
  page.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'side-pot' };
  await submit(page);
  assert.equal(page.status(), '이 스트리트를 시작할 때 세 사람에게 남은 스택 가운데 작은 두 개의 차이가 1BB를 넘어 풀지 않습니다. 사이드팟은 다루지 않습니다.');
});

test('why a tree with a side pot is not solved is said with its size and with what the service says it takes of those', async (t) => {
  const TREE = { ok: false, code: 'LAB_TOO_LARGE', reason: 'threeway-tree', ends: 943_455, mostEnds: 101_286, sidePots: 1 };
  const FIRST = '이 스팟의 트리는 핸드가 끝나는 자리가 943,455개이고, 목표 시간 안에 풀리는 것을 확인한 크기는 101,286개까지입니다.';
  const told = async (small, answer = TREE) => {
    const presets = (given) => ({ ...given, threeway: { ...given.threeway, takes: { ...given.threeway.takes, sidePots: small === null ? undefined : { ...given.threeway.takes.sidePots, flop: { small } } } } });
    const page = await open(t, { svc: await scripted({ presets }) });
    threeForm(page, { street: 'flop', tree: 'small', depth: 5 });
    page.svc.refusals['/api/lab/spot'] = answer;
    await submit(page);
    return page.status();
  };
  const SIDES = '사이드팟이 있으면 작은 트리는 시작 스택(세 사람 가운데 가장 작은 쪽)';
  assert.equal(await told({ all: [], some: [5, 10] }), `${FIRST} ${SIDES} 5~10BB의 일부를 받습니다.`);
  assert.equal(await told({ all: [5], some: [10, 40] }), `${FIRST} ${SIDES} 5BB와, 10BB·40BB의 일부를 받습니다.`);
  assert.equal(await told({ all: [5, 10], some: [] }), `${FIRST} ${SIDES} 5~10BB를 받습니다.`);
  assert.equal(await told({ all: [], some: [] }), FIRST);
  assert.equal(await told(null), FIRST);
  assert.equal(await told({ all: [], some: [] }, { ...TREE, mostEnds: 0 }), '사이드팟이 있으면 작은 트리로 플랍을 풀지 않습니다. 목표 시간 안에 풀리는 것을 확인한 크기가 없습니다.');
  // Of a spot without one it is what is taken of all.
  const { sidePots: _not, ...plain } = TREE;
  assert.equal(await told({ all: [], some: [5] }, plain), `${FLOP_FIRST} 이 스팟의 트리는 그보다 큽니다. ${FLOP_TAKES}`);
});

test('ranges of one\'s own: which are said to be, and the cautions about the chart\'s are of the others only', async (t) => {
  const page = await open(t, { svc: await scripted() });
  const edited = async (form, flags, ranges) => {
    await makeThree(page, form);
    const { edited: _e, ranges: from, ...context } = page.controller.state.spot.context;
    const { overcall, ...rest } = from;
    const { spots } = await recorded();
    page.svc.answers['/api/lab/spot'] = ((base) => (body, query) => { const said = base(body, query); page.svc.answers['/api/lab/spot'] = base; return { ...said, context: { ...context, edited: flags, ranges: flags[0] ? rest : { ...rest, overcall } } }; })(page.svc.answers['/api/lab/spot']);
    assert.ok(spots.river);
    await submit(page);
    return summary(page);
  };
  const one = await edited({ street: 'river', depth: 20 }, [false, false, true]);
  assert.ok(one.includes(`레인지: BB ${ESTIMATED} · CO ${ESTIMATED} · BTN 직접 고침`), one.join('\n'));
  assert.deepEqual([one.includes(`고치지 않은 자리의 ${CAVEAT}`), one.includes(CAVEAT), one.includes(OVERCALL)], [true, false, true]);
  const blind = await edited({ street: 'river', depth: 20 }, [true, false, false]);
  assert.equal(blind.includes(OVERCALL), false);
  const all = await edited({ street: 'river', depth: 20, board: BOARD, icm: ICM.icm, ante: true }, [true, true, true]);
  assert.ok(all.includes('레인지: 세 자리 모두 직접 고침'), all.join('\n'));
  assert.equal(all.some((line) => /기준표/.test(line)), false, all.join('\n'));
  assert.match(page.view(), /직접 고친 레인지/);
});

// ---------------------------------------------------------------- C12: a node
const FOLDED = (who) => `지금 보드와 여기까지의 행동을 전제로, 폴드한 ${who}${who === 'BB' ? '가' : who === 'CO' ? '가' : '이'} 들고 있었을 패입니다. 이 카드들은 남은 사람들이 가질 수 없어 계산에 들어갑니다.`;
const pressSeat = async (page, label) => { page.press(label); await page.settled(); };
const crumbs = (page) => inside(page, '.lab-crumbs', 'button').map((node) => node.textContent);
const head = (page) => inside(page, '.lab-node', '.lab-node-head')[0].textContent;
/** That the cells of the range on screen are the classes of `classes`, each with its share. */
function shows(page, classes, who) {
  const labels = cellsOf(page);
  assert.ok(classes.length > 0);
  for (const { cls, share } of classes) assert.equal(labels.get(cls), `${cls}: ${who} 레인지의 ${(share * 100).toFixed(1)}%`);
  const held = new Set(classes.map(({ cls }) => cls));
  for (const [cls, label] of labels) if (!held.has(cls)) assert.equal(label, `${cls}: 이 자리에 없음`);
}

test('a node of three: the strategy of the one who acts and the range of each, whoever acts and whoever folded', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await stoodThree(page, { street: 'river' });
  const { spots: { river: { nodes } } } = await recorded();
  const NAMES = ['BB', 'CO', 'BTN'];
  const at = (path) => nodes.get(JSON.stringify(path)).node;
  assert.deepEqual(toggles(page), [['전략', 'true'], ['BB 레인지', 'false'], ['CO 레인지', 'false'], ['BTN 레인지', 'false']]);
  assert.match(head(page), /BB 차례 · 팟 8BB$/);
  const path = [];
  const steps = ['처음'];
  // The big blind checks, the cutoff bets, the button folds, and the big blind has the bet before it.
  for (const [kind, fold] of [['check'], ['bet'], ['fold', true], [null]]) {
    const node = at(path);
    for (const seat of [0, 1, 2]) {
      const row = node.opponents.find((other) => other.player === seat);
      await pressSeat(page, `${NAMES[seat]} 레인지${row?.folded ? '(폴드)' : ''}`);
      shows(page, seat === node.player ? node.classes : row.classes, NAMES[seat]);
      assert.equal(page.view().includes('이 카드들은 남은 사람들이 가질 수 없어'), Boolean(row?.folded));
      assert.equal(inside(page, '.lab-node', '.lab-matrix')[0].getAttribute('aria-label'), `${NAMES[seat]} 레인지. 화살표 키로 칸을 옮깁니다.`);
      assert.equal(page.$('lab-view').querySelector('.lab-detail'), null);
    }
    await pressSeat(page, '전략');
    if (kind === null) break;
    const index = node.actions.findIndex((action) => action.kind === kind);
    steps.push(`${NAMES[node.player]} ${format.actionLabel(node.actions[index], node)}`);
    page.after(format.actionLabel(node.actions[index], node));
    await page.settled();
    path.push(index);
    assert.deepEqual([crumbs(page), page.controller.state.path], [steps, path]);
    assert.equal(fold === true && !/BTN 폴드$/.test(head(page)), false, head(page));
  }
  assert.match(head(page), /BB 차례 · 팟 12BB · 콜 4BB · BTN 폴드$/);
  await pressSeat(page, 'BTN 레인지(폴드)');
  assert.ok(page.view().includes(FOLDED('BTN')), page.view());
  // The seat picked stays as the one who acts changes, and as that one folds.
  page.controller.back(0);
  await page.settled();
  assert.deepEqual(toggles(page).at(-1), ['BTN 레인지', 'true']);
  shows(page, at([]).opponents.find((other) => other.player === 2).classes, 'BTN');
  assert.doesNotMatch(saidOfThree(page), HEADS_UP);
});

test('the combos of a class: one without a value is said to have none, not that it cannot be held', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await stoodThree(page, { street: 'turn', depth: 5 });
  const { spots: { turn: { nodes } } } = await recorded();
  const blocked = [...nodes].find(([key, { node }]) => key.startsWith('[]|') && node.detail.some((combo) => !combo.reached));
  assert.ok(blocked, 'a class of the first node with a combo that cannot be dealt with both of the others');
  assert.ok(blocked[1].node.detail.some((combo) => combo.reached));
  const cls = blocked[0].slice(3);
  inside(page, '.lab-node', '.lab-cell').find((node) => node.textContent === cls).click();
  await page.settled();
  assert.deepEqual(nodesRead(page).at(-1), { solveId: page.controller.state.solve.solveId, revision: 240, path: [], detail: cls });
  const table = page.$('lab-view').querySelector('.lab-detail');
  const cells = [...table.querySelectorAll('td')].map((node) => node.textContent);
  assert.equal(cells.filter((text) => text === '전략·값 없음').length, blocked[1].node.detail.filter((combo) => !combo.reached).length);
  assert.ok(page.view().includes('가질 수 없는 콤보이거나, 함께 올 수 있는 다른 두 사람의 패가 너무 적어 값을 내지 않은 콤보입니다.'));
  assert.doesNotMatch(page.view(), /이 자리에서 가질 수 없음/);
  assert.doesNotMatch(saidOfThree(page), HEADS_UP);
});

test('the choices of a node are the node\'s: a bet that is all in, an all-in beside a bet, one raise and no more, to the least of the three stacks', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real, { iterations: 20 }) });
  const solved = async (body) => { await page.controller.build(body); await page.settled(); await start(page); await solvedOn(page); assert.equal(page.controller.state.node?.kind, 'decision', page.status()); return rows(page); };
  const step = async (label) => { page.after(label); await page.settled(); return page.controller.state.node.reached ? rows(page) : null; };
  assert.deepEqual(await solved({ ...RIVER, depth: 10 }), ['체크', '벳 4', '올인 7.5']);
  // (The big blind has paid the ante and called: 10 - 1 - 2.5. Half of the pot of 9 is most of it.)
  assert.deepEqual(await solved({ ...RIVER, depth: 10, ante: 'bb' }), ['체크', '올인 6.5']);
  assert.deepEqual(await solved({ ...RIVER, tree: 'medium', depth: 40 }), ['체크', '벳 4']);
  assert.deepEqual(await step('벳 4'), ['폴드', '콜 4', '레이즈 13.6까지', '올인 37.5']);
  assert.deepEqual(await step('레이즈 13.6까지'), ['폴드', '콜 13.6']);
  // Two have the least behind: it is what the third can bet, before and after one of them folds.
  const least = { ...RIVER, tree: 'medium', depth: 10, icm: { stacks: [30, 25, 10, 40, 8, 10], payouts: [5000, 3000, 2000] } };
  assert.deepEqual(await solved(least), ['체크', '벳 4', '올인 7.5']);
  assert.deepEqual((await step('벳 4')).at(-1), '올인 7.5');
  assert.deepEqual(await step('폴드'), ['폴드', '콜 4', '올인 7.5']);
  assert.match(head(page), /BTN 차례 · .* · CO 폴드$/);
});

test('a node with a side pot: who is all in, and the pot by its two parts once the others have put in more', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real, { iterations: 20 }) });
  // Behind: the cutoff 7.5, the big blind 8.5, the button 37.5. The pot is 8.
  await page.controller.build({ ...RIVER, tree: 'medium', depth: 10, icm: { stacks: [30, 25, 10, 40, 8, 11], payouts: [5000, 3000, 2000] } });
  await page.settled();
  await start(page);
  await solvedOn(page);
  const step = async (label) => { page.after(label); await page.settled(); };
  const at = () => head(page).replace(/^.*?(?=(BB|CO|BTN) 차례)/, '');
  assert.deepEqual([rows(page), at()], [['체크', '벳 4', '올인 8.5'], 'BB 차례 · 팟 8BB']);
  await step('체크');
  assert.equal(at(), 'CO 차례 · 팟 8BB');
  await step('올인 7.5');
  assert.equal(at(), 'BTN 차례 · 팟 15.5BB · CO 올인 · 콜 7.5BB');
  await step('올인 8.5');
  // (If the big blind folds, the one the button has put in above the cutoff goes back.)
  assert.equal(at(), 'BB 차례 · 팟 24BB(메인 23 · 아직 아무도 맞추지 않은 칩 1) · CO 올인 · 콜 8.5BB');
  // Who has the least and is not all in is not said to be, nor is anything split: the big blind's bet is more than the cutoff has.
  page.controller.back(0);
  await page.settled();
  await step('올인 8.5');
  assert.equal(at(), 'CO 차례 · 팟 16.5BB · 콜 7.5BB');
  // Once it folds the two others play for one pot.
  await step('폴드');
  assert.equal(at(), 'BTN 차례 · 팟 16.5BB · 콜 8.5BB · CO 폴드');
});

test('the side pot is what both others put in above who has the least, and what one of them put in above the other is in no pot, however little it is', () => {
  // The cutoff is all in with 2.5. Both others put in 4, as where the next street begins; then one of them bets; then there is next to nothing above.
  const said = (commit, pot) => format.threePotText({ pot, commit, player: 0, classes: [], opponents: [{ player: 1, classes: [], folded: false }, { player: 2, classes: [], folded: false }] }, { stacks: [17.5, 2.5, 17.5], sidePot: 'exact' }, ['BB', 'CO', 'BTN']);
  assert.equal(said([4, 2.5, 4], 18.5), '팟 18.5BB(메인 15.5 · 사이드 3) · CO 올인');
  assert.equal(said([4, 2.5, 7], 21.5), '팟 21.5BB(메인 15.5 · 사이드 3 · 아직 아무도 맞추지 않은 칩 3) · CO 올인');
  assert.equal(said([2.5001, 2.5, 2.5001], 15.5002), '팟 15.5002BB(메인 15.5 · 사이드 0.0002) · CO 올인');
  assert.equal(said([2.5, 2.5, 2.5001], 15.5001), '팟 15.5001BB(메인 15.5 · 아직 아무도 맞추지 않은 칩 0.0001) · CO 올인');
  assert.equal(said([2.5, 2.5, 2.5], 15.5), '팟 15.5BB · CO 올인');
  // By two decimals the parts would be 31, 1.77 and 28.11, and the pot 60.89.
  assert.equal(said([3.387, 2.5, 31.5], 60.887), '팟 60.887BB(메인 31 · 사이드 1.774 · 아직 아무도 맞추지 않은 칩 28.113) · CO 올인');
});

test('an action hardly taken has no value, in the list and of each combo; the line behind it says its board and who acts, that it has no strategy to show, and no range to pick', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real) });
  await page.controller.build({ ...RIVER, tree: 'medium', depth: 40 });
  await page.settled();
  await page.controller.openEditor();
  page.controller.state.editor.draft = [{ JJ: 1 }, { QQ: 1 }, { AA: 1 }];
  await page.controller.submitEdit();
  await page.settled();
  await start(page);
  await solvedOn(page);
  assert.deepEqual([rows(page), page.controller.state.node.actions.map((action) => action.supported)], [['체크', '벳 4'], [true, false]], page.status());
  assert.deepEqual(inside(page, '.lab-node', '.lab-action').map((row) => row.textContent.includes('모델이 거의 쓰지 않음 · 값 없음')), [false, true]);
  page.controller.select('JJ');
  await page.settled();
  assert.match(HTML, /칩 스팟의 폴드는 드물게 쓰여도 0이고, 그 뒤에 다른 사람의 결정이 없는 행동은 드물게 쓰여도 값을 냅니다\./);
  const combos = [...page.$('lab-view').querySelector('.lab-detail').querySelectorAll('tr')].slice(1).map((row) => [...row.querySelectorAll('td')].map((cell) => cell.textContent.endsWith(' · 값 없음')));
  assert.deepEqual(combos, Array.from({ length: 6 }, () => [false, true]));
  page.after('벳 4');
  await page.settled();
  assert.equal(page.controller.state.node.reached, false, 'the big blind has the worst of the three and hardly bets');
  assert.match(page.view(), /모델에서는 이 라인이 거의 나오지 않아\(이 보드에서 0\.1% 미만\) 보여 줄 전략이 없습니다\./);
  assert.deepEqual([toggles(page), rows(page), inside(page, '.lab-node', '.lab-matrix')], [[], [], []]);
  const read = nodesRead(page).length;
  await page.settled();
  assert.equal(nodesRead(page).length, read);
});

// ---------------------------------------------------------------- C13, C14: what a node is read by
test('a node of three is read once, by its solve, its iteration and its path, and by nothing of the two players\' views', async (t) => {
  const page = await open(t, { svc: await scripted() });
  // From a river of two with its views on, a category picked and the equities open.
  page.pick('f-street', 'river');
  await submit(page);
  page.svc.at(40, 'done');
  await page.poll();
  page.controller.setView('equity');
  page.controller.setFilter({ group: 'made', id: 'high-card' });
  await page.settled();
  const from = nodesRead(page).length;
  assert.ok(from <= 6, `${from} reads of the river of two`);
  await stoodThree(page, { street: 'river' });
  const state = page.controller.state;
  const own = { solveId: state.solve.solveId, revision: 240 };
  assert.deepEqual(nodesRead(page).slice(from), [{ ...own, path: [] }]);
  assert.deepEqual([state.view, state.seat, state.filter, state.more], ['strategy', 0, null, null]);
  page.after(rows(page)[0]);
  await page.settled();
  assert.deepEqual(nodesRead(page).slice(from + 1), [{ ...own, path: [0] }]);
  assert.equal(page.$('lab-view').querySelector('.lab-filters'), null);
  assert.doesNotMatch(page.view(), /에퀴티|EV\b.*보기|이 노드의 값을/);
  // A class is read with its combos; on a range nobody's combos are.
  const cls = page.controller.state.node.classes[0].cls;
  page.controller.select(cls);
  await page.settled();
  assert.deepEqual(nodesRead(page).slice(from + 2), [{ ...own, path: [0], detail: cls }]);
  await pressSeat(page, 'BTN 레인지');
  assert.deepEqual(nodesRead(page).slice(from + 3), [{ ...own, path: [0] }]);
  assert.equal(page.svc.sent('/api/lab/deal').length + page.svc.sent('/api/lab/grade').length, 0);
});

test('each range is asked for as it is picked: one read of the same node, and nothing of the new seat until it is answered', async (t) => {
  const page = await open(t, { svc: await scripted() });
  page.svc.stamp = true;
  await stoodThree(page, { street: 'river' });
  page.after(rows(page)[0]);
  await page.settled();
  for (const label of ['CO 레인지', 'BTN 레인지', 'BB 레인지', '전략', 'BTN 레인지']) {
    const from = page.svc.requests.length;
    const held = page.svc.hold('/api/lab/node');
    page.press(label);
    await came(held);
    assert.equal(page.$('lab-view').querySelector('.lab-node'), null, `${label}: not said yet`);
    held.go();
    await page.settled();
    assert.deepEqual(page.svc.requests.slice(from).map(({ route, body }) => [route, body]), [['/api/lab/node', { solveId: page.controller.state.solve.solveId, revision: 240, path: [0] }]], label);
    assert.deepEqual(toggles(page).filter(([, on]) => on === 'true').map(([text]) => text), [label]);
  }
  // Pressed again it asks for nothing.
  const from = page.svc.requests.length;
  page.press('BTN 레인지');
  await page.settled();
  assert.equal(page.svc.requests.length, from);
});

test('a range on its way when the page is covered, locked, or the solve moves on: its answer is not drawn', async (t) => {
  const between = {
    covered: [(page) => page.endMinute(), (page) => page.checkGate()],
    'out of view': [(page) => page.hide(), (page) => page.back()],
    'another seat': [(page) => { page.controller.setView('opponent', 0); }, () => {}],
  };
  for (const [what, [away, back]] of Object.entries(between)) await t.test(what, async (tt) => {
    const page = await open(tt, { svc: await scripted() });
    page.svc.stamp = true;
    await stoodThree(page, { street: 'river' });
    const held = page.svc.hold('/api/lab/node');
    page.press('CO 레인지');
    await came(held);
    const late = 240_000 + page.svc.nodes; // the pot the answer on its way says
    const from = page.views.length;
    away(page);
    held.go();
    back(page);
    await page.settled();
    assert.equal(page.views.slice(from).some((text) => text.includes(`팟 ${late}BB`)), false, 'the answer on its way');
    assert.match(page.view(), /팟 24000\dBB/);
    const label = what === 'another seat' ? 'BB 레인지' : 'CO 레인지';
    assert.deepEqual(toggles(page).filter(([, on]) => on === 'true').map(([text]) => text), [label]);
  });
  await t.test('locked as it comes to the service, and open again', async (tt) => {
    const page = await open(tt, { svc: await scripted() });
    page.svc.stamp = true;
    await stoodThree(page, { street: 'river' });
    const held = page.svc.hold('/api/lab/node', { answered: false });
    page.press('CO 레인지');
    await came(held);
    page.svc.locked = 'GRID_LOCKED';
    held.go();
    await page.settled();
    assert.deepEqual([page.controller.state.locked, toggles(page), gains(page)], [true, [], null]);
    assert.doesNotMatch(page.view(), /팟 \d/);
    page.svc.locked = null;
    page.checkGate();
    await page.settled();
    assert.match(page.view(), /팟 24000\dBB/);
    assert.deepEqual(toggles(page).filter(([, on]) => on === 'true').map(([text]) => text), ['CO 레인지']);
  });
  await t.test('a read that failed is made again of the seat that is picked by then', async (tt) => {
    const page = await open(tt, { svc: await scripted() });
    await stoodThree(page, { street: 'river' });
    page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' };
    page.press('CO 레인지');
    await page.settled();
    assert.equal(page.$('lab-retry').hidden, false);
    page.controller.setView('opponent', 2);
    await page.settled();
    assert.equal(page.$('lab-retry').hidden, true);
    assert.deepEqual(toggles(page).filter(([, on]) => on === 'true').map(([text]) => text), ['BTN 레인지']);
  });
});

test('another range is of the node on screen, not of one further on that could not be read; of one on its way, it is of that', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await stoodThree(page, { street: 'river' });
  page.after(rows(page)[0]);
  await page.settled();
  const steps = crumbs(page);
  page.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' };
  page.after(rows(page)[0]);
  await page.settled();
  assert.deepEqual([page.controller.state.path, page.$('lab-retry').hidden], [[0], false]);
  await pressSeat(page, 'BTN 레인지');
  assert.deepEqual([nodesRead(page).at(-1).path, page.controller.state.path, crumbs(page), page.$('lab-retry').hidden], [[0], [0], steps, true]);
  await pressSeat(page, '전략');
  assert.deepEqual([page.controller.state.path, crumbs(page)], [[0], steps]);
  const held = page.svc.hold('/api/lab/node');
  page.after(rows(page)[0]);
  await came(held);
  page.press('CO 레인지');
  held.go();
  await page.settled();
  assert.deepEqual([page.controller.state.path, page.controller.state.seat, crumbs(page).length], [[0, 0], 1, 3]);
  // And whatever was asked for in between, after a read that failed or while one was on its way: a spot that was refused, say.
  const other = async (three) => { threeForm(three, { street: 'river', depth: 5, flopLine: 'bet75-call' }); three.svc.refusals['/api/lab/spot'] = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'depth' }; await submit(three); };
  const failed = await open(t, { svc: await scripted() });
  await stoodThree(failed, { street: 'river' });
  failed.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' };
  failed.after(rows(failed)[0]);
  await failed.settled();
  await other(failed);
  await pressSeat(failed, 'CO 레인지');
  assert.deepEqual([nodesRead(failed).at(-1).path, failed.controller.state.path, failed.controller.state.seat], [[], [], 1]);
  const late = await open(t, { svc: await scripted() });
  await stoodThree(late, { street: 'river' });
  const slow = late.svc.hold('/api/lab/node');
  late.after(rows(late)[0]);
  await came(slow);
  const asked = other(late);
  slow.go();
  await asked;
  await pressSeat(late, 'CO 레인지');
  assert.deepEqual([nodesRead(late).at(-1).path, late.controller.state.path, late.controller.state.seat], [[], [], 1]);
  // The page covered meanwhile, it comes back with what was on screen: the class that was open too. Asked for again by hand, it is where it was to go.
  const opened = await open(t, { svc: await scripted() });
  await stoodThree(opened, { street: 'river' });
  const cls = opened.controller.state.node.classes[0].cls;
  opened.controller.select(cls);
  await opened.settled();
  const combos = () => opened.$('lab-view').querySelector('.lab-detail').querySelectorAll('tr').length;
  const rowsOpen = combos();
  assert.ok(rowsOpen > 1);
  const miss = async () => { opened.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' }; opened.after(rows(opened)[0]); await opened.settled(); };
  await miss();
  opened.hide();
  await opened.settled();
  opened.back();
  await opened.settled();
  assert.deepEqual([nodesRead(opened).at(-1).path, nodesRead(opened).at(-1).detail, opened.controller.state.detail, combos()], [[], cls, cls, rowsOpen]);
  await miss();
  opened.$('lab-retry').click();
  await opened.settled();
  assert.deepEqual([nodesRead(opened).at(-1).path, opened.controller.state.path], [[0], [0]]);
  // Of two players it is of where the read that failed was to go, as it was.
  const two = await open(t, { svc: await scripted() });
  two.pick('f-street', 'flop');
  two.pick('f-depth', '40');
  await submit(two);
  await start(two);
  two.svc.at(40, 'done');
  await two.poll();
  two.svc.refusals['/api/lab/node'] = { ok: false, code: 'LAB_BUSY' };
  two.after(rows(two)[0]);
  await two.settled();
  assert.deepEqual([two.controller.state.path, two.$('lab-retry').hidden], [[], false]);
  await pressSeat(two, '상대 레인지');
  assert.deepEqual([nodesRead(two).at(-1).path, two.controller.state.path], [[0], [0]]);
});

test('a spot of another number of players starts from the strategy; of the same, what was picked stays', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await stoodThree(page, { street: 'river' });
  await pressSeat(page, 'BTN 레인지');
  await stoodThree(page, { street: 'turn', depth: 5 });
  assert.deepEqual([page.controller.state.view, page.controller.state.seat], ['opponent', 2]);
  page.pick('f-players', '2');
  page.pick('f-street', 'river');
  await submit(page);
  page.svc.at(40, 'done');
  await page.poll();
  assert.deepEqual([page.controller.state.view, page.controller.state.seat], ['strategy', 0]);
  page.controller.setView('opponent');
  await page.settled();
  assert.match([...cellsOf(page).values()].join(' '), /KK: 상대 레인지의 100\.0%/);
  await stoodThree(page, { street: 'river' });
  assert.deepEqual([page.controller.state.view, page.controller.state.seat], ['strategy', 0]);
});

// ---------------------------------------------------------------- C15: the editor
test('the ranges of the three are edited together: any one of them alone, and all go back to the chart\'s', async (t) => {
  const page = await open(t, { svc: await scripted() });
  await makeThree(page, { street: 'river' });
  const at = (key) => page.$('range-editor').querySelector(`[data-lab-edit="${key}"]`);
  await page.controller.openEditor();
  await page.settled();
  assert.deepEqual([0, 1, 2].map((side) => at(`side:${side}`).textContent), ['BB(먼저 행동)', 'CO', 'BTN']);
  assert.equal(at('side:3'), null);
  assert.equal(at('submit').textContent, '고친 레인지로 스팟 만들기');
  assert.deepEqual([at('submit').disabled, at('reset-all').disabled], [true, true]);
  const ranges = page.controller.state.editor.defaults.map((range) => ({ ...range }));
  for (const side of [0, 1, 2]) {
    at(`side:${side}`).click();
    at('cell:72o').click();
    assert.match(at('summary').textContent, new RegExp(`^${['BB', 'CO', 'BTN'][side]} 레인지 크기 .*다름$`));
    // Seen from another seat too: that something is changed, and the way back.
    at(`side:${(side + 1) % 3}`).click();
    assert.deepEqual([at('submit').disabled, at('reset-all').disabled, at('reset-side').disabled], [false, false, true], `seat ${side}`);
    at('reset-all').click();
    assert.deepEqual([at('submit').disabled, at('reset-all').disabled], [true, true]);
    assert.deepEqual(page.controller.state.editor.draft, ranges);
  }
  at('side:2').click();
  at('cell:72o').click();
  assert.doesNotMatch(saidOfThree(page), HEADS_UP);
  at('submit').click();
  await page.settled();
  const { body } = page.svc.sent('/api/lab/spot-edit').at(-1);
  assert.deepEqual([body.ranges.length, body.ranges[0], body.ranges[1], body.ranges[2]['72o']], [3, ranges[0], ranges[1], 1]);
  assert.equal(page.controller.state.spot.spec.kind, 'threeway');
  // A spot of two has no third seat: its editor starts at the first.
  page.pick('f-players', '2');
  page.pick('f-street', 'river');
  await submit(page);
  await page.controller.openEditor();
  await page.settled();
  assert.deepEqual([page.controller.state.editor.side, at('side:0').getAttribute('aria-pressed'), at('side:2')], [0, 'true', null]);
  at('cell:72o').click();
  at('submit').click();
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/spot-edit').at(-1).body.ranges.length, 2);
});

test('an edit of three that cannot be dealt says so of the three', async (t) => {
  const real = await served(t);
  const page = await open(t, { svc: proxied(real) });
  await makeThree(page, { street: 'river', board: BOARD, depth: 20 });
  await page.controller.openEditor();
  page.controller.state.editor.draft = [{ AA: 1 }, { AA: 1 }, { AA: 1 }];
  await page.controller.submitEdit();
  await page.settled();
  assert.equal(page.svc.sent('/api/lab/spot-edit').at(-1).answer.code, 'LAB_RANGE_EMPTY');
  assert.ok(page.$('range-editor').textContent.includes('이 보드에서는 세 레인지를 함께 나눠 줄 수 없거나, 나눌 수 있는 경우가 너무 적습니다(한 사람에게 남는 패가 없거나 서로 겹칩니다).') || page.view().includes('이 보드에서는 세 레인지를 함께 나눠 줄 수 없거나'), page.view());
  assert.doesNotMatch(saidOfThree(page), HEADS_UP);
});

// ---------------------------------------------------------------- C16: what is not for three
test('a node of three has no lock, no bot and no observed tendencies', async (t) => {
  const page = await open(t, { svc: await scripted() });
  page.pick('f-street', 'river');
  await submit(page);
  page.svc.at(40, 'done');
  await page.poll();
  assert.ok(page.$('lab-view').querySelector('[data-lab="lock"]'), 'a river of two may have its nodes locked');
  page.pick('f-bot', 'nit-v3');
  await stoodThree(page, { street: 'river' });
  assert.deepEqual(['lock', 'locks', 'tendency'].map((name) => page.$('lab-view').querySelector(`[data-lab="${name}"]`)), [null, null, null]);
  assert.doesNotMatch(page.view(), /봇|고정|관측 성향/);
  assert.equal(Object.hasOwn(page.svc.sent('/api/lab/solve', 'POST').at(-1).body, 'exploit'), false);
});

// ---------------------------------------------------------------- C17: how long the page waits
test('how long the page waits: for what the solver answers, longer than any solve that is taken needs; for the rest as it did', async () => {
  const { presets } = await recorded();
  const ENDLESS = 200;
  const waits = async (form) => {
    const svc = await scripted();
    const seen = [];
    const controller = createLabController({ setTimer: () => null, clearTimer() {}, setDeadline: () => null, clearDeadline() {},
      api: async (path, options = {}) => {
        // (A page that asks without end is ended here, and said below.)
        if (seen.length >= ENDLESS) { controller.dispose(); return { ok: false, code: 'CONNECTION' }; }
        const route = path.split('?')[0];
        if (route.startsWith('/api/lab/')) seen.push([`${options.method ?? 'GET'} ${route.slice('/api/lab/'.length)}`, options.waitMs]);
        return (await svc.fetcher(path, { method: options.method ?? 'GET', ...(options.body ? { body: JSON.stringify(options.body) } : {}) })).json();
      } });
    await controller.start();
    await controller.build(form);
    if (form.players === 3) await controller.setFlop('threads', 1);
    if (form.players === 3) await controller.solve();
    svc.at(40, 'done');
    await controller.recheck();
    await controller.more();
    svc.at(80, 'running');
    await controller.recheck();
    await controller.stop();
    await controller.recheck();
    await controller.openEditor();
    if (controller.state.editor?.draft) { controller.paintClass('72o'); await controller.submitEdit(); }
    controller.dispose();
    assert.ok(seen.length < ENDLESS, 'the page asks without end');
    const byRoute = {};
    for (const [route, ms] of seen) (byRoute[route] ??= new Set()).add(ms);
    return Object.fromEntries(Object.entries(byRoute).map(([route, set]) => [route, [...set]]));
  };
  const long = REPLY_MS + 10_000 + REPLY_MS;
  assert.deepEqual([presets.limits.streets.flop.replyMs, presets.limits.queueMs], [REPLY_MS, REPLY_MS], 'what the service itself says');
  const plain = { 'GET presets': [undefined], 'POST spot': [undefined], 'GET solve': [undefined], 'POST estimate': [undefined], 'POST spot-ranges': [undefined], 'POST spot-edit': [undefined] };
  for (const form of [RIVER, TURN, FLOP]) assert.deepEqual(await waits(form), { ...plain, 'POST solve': [long], 'POST stop': [long], 'POST node': [long] }, form.street);
  const { 'POST estimate': _e, ...two } = plain;
  const heard = await waits(HEADSUP_FORM);
  assert.deepEqual({ ...heard, 'GET health': undefined }, { ...two, 'POST solve': [presets.limits.streets.river.replyMs + 10_000 + REPLY_MS], 'POST stop': [undefined], 'POST node': [undefined], 'GET health': undefined });
  // The longest a request about a solve may take (six iterations of work on one thread and a minute), of every size that is taken, in prize money.
  const round = threewayRounds();
  assert.ok(round.length > 15 && Math.max(...round) > 400_000);
  for (const ms of round) assert.ok(2 * ms <= long && REPLY_MS + ms <= long, `${ms}`);
  const { spec } = threewayPresetSpot(ICM, labChart);
  const spot = prepareThreewaySpot(spec);
  const { ends, hands, perIterationMs } = limits.threewayEstimate(spot, { threads: 1 });
  const { nanos } = limits.threewayClass({ street: 'river', tree: 'small', sidePots: spot.sidePots, ends, hands });
  assert.equal(perIterationMs, ends * hands * nanos / 1e6 * (spot.sidePots ? limits.THREEWAY_ICM_FACTOR.sidePots : limits.THREEWAY_ICM_FACTOR).river, 'the same sum as above');
  assert.equal(threewayRoundTripMs(spot), Math.ceil(perIterationMs * 6 + 60_000));
});

test('as many iterations as a flop may be told to go on to', async (t) => {
  const page = await open(t, { svc: await scripted({ presets: (given) => ({ ...given, limits: { ...given.limits, streets: { ...given.limits.streets, flop: { ...given.limits.streets.flop, maxIterations: 700 } } } }) }) });
  await makeThree(page, { street: 'river' });
  await start(page);
  for (const [stands, next] of [[300, 600], [600, 700]]) {
    page.svc.stand(stands, 'done', { stopped: 'target' });
    await page.poll();
    page.$('solve-more').click();
    await page.settled();
    assert.equal(page.svc.sent('/api/lab/solve', 'POST').at(-1).body.iterations, next);
  }
  page.svc.stand(700, 'done', { stopped: 'target' });
  await page.poll();
  assert.equal(page.$('solve-more').hidden, true);
});

// ---------------------------------------------------------------- C18: end to end
// A practice under way in the drill: no run that hides a chart, and another session than none.
const PRACTICE = { sessionId: '22222222-2222-4222-8222-222222222222', mode: 'free', queue: [{}, {}], index: 0, answers: [], pending: null };
test('a river of three in chips and one in prize money, made, solved and read on the real service: the page says what it answered; the charts seen are on record and no answer of a trainer is', async (t) => {
  for (const [form, unit] of [[{ street: 'river', board: BOARD, depth: 20 }, 'BB'], [{ street: 'river', board: BOARD, depth: 20, ante: true, icm: ICM.icm }, ' 상금 등가 BB']]) {
    const real = await served(t);
    const page = await open(t, { svc: proxied(real) });
    await makeThree(page, form);
    await start(page);
    await solvedOn(page);
    const { solve, node, spot } = page.controller.state;
    assert.deepEqual([solve.state, solve.players, solve.gains.length], ['done', 3, 3]);
    assert.equal(page.line(), `${{ goal: '목표 도달', target: '반복 완료' }[solve.stopped]} · 반복 ${solve.iteration} · 플레이어별 최적 대응 이득 최대 ${unit === 'BB' ? '팟의' : '팟 값의'} ${(solve.maxGainShare * 100).toFixed(2)}%${solve.converged ? '' : ' · 덜 풀림'}`);
    const top = solve.gainShares.indexOf(Math.max(...solve.gainShares));
    assert.deepEqual(gains(page).slice(1), solve.gains.map((gain, p) => [spot.context.positions[p], format.fineAmount(gain, unit), `${(solve.gainShares[p] * 100).toFixed(2)}%${p === top ? ' · 최대' : ''}`]));
    const answered = page.svc.sent('/api/lab/node').at(-1).answer.node;
    assert.deepEqual(node, answered);
    assert.deepEqual([...page.$('lab-view').querySelectorAll('.lab-action')].map((row) => row.textContent.includes(`${(answered.overall[row.parentNode.children.indexOf(row)] * 100).toFixed(1)}%`)), answered.actions.map(() => true));
    for (const seat of [0, 1, 2]) {
      await pressSeat(page, `${spot.context.positions[seat]} 레인지`);
      const said = page.svc.sent('/api/lab/node').at(-1).answer.node;
      shows(page, seat === said.player ? said.classes : said.opponents.find((other) => other.player === seat).classes, spot.context.positions[seat]);
    }
    const charts = () => real.read('grid-exposure-log.json').rows.map(({ spotKey }) => spotKey);
    const keys = [...threewayPresetKeys(RIVER)].sort();
    assert.deepEqual(charts().sort(), keys);
    // Under another session they are on record again as one of its nodes is read.
    real.write('drill-session.json', PRACTICE);
    await pressSeat(page, '전략');
    assert.deepEqual(charts().slice(keys.length).sort(), keys);
    assert.deepEqual([real.read('lab-trainer.json'), real.read('lab-trainer-flop-icm.json')], [null, null]);
  }
});

// ---------------------------------------------------------------- C19: whose request it is
const PLAYED_TURN = { '/api/lab/hand-spot': (_body, _query, svc) => { svc.streets['spot-h1'] = 'turn'; return { ok: true, eligible: true, spotId: 'spot-h1', spec: { street: 'turn', board: BOARD.slice(0, 4), pot: 5.5, stack: 37.5, tree: { bet: [0.5], raise: [0.6], maxRaises: 1 }, line: [] },
  context: { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: 'light', gameId: GAME, handNo: 3, decisionId: 'd1', depthBb: 40 },
  hero: { side: 0, hand: ['As', 'Kd'], line: [], chosen: { player: 0, kind: 'check' }, path: [], action: 0 } }; } };
/** The page with a decision of a played hand on it, on the spot tab. */
async function afterPlayed(t) {
  const page = await open(t, { svc: await scripted({ answers: PLAYED_TURN }), search: `?game=${GAME}&hand=3` });
  await page.settled();
  await page.controller.pick('d1', 'light');
  await page.settled();
  assert.equal(page.controller.state.spot?.hero?.side, 0, page.status());
  page.$('tab-spot').click();
  await page.settled();
  return page;
}

test('a flop of two is made by the requests it was made by, whatever spot the page holds; one of three says what it takes at once', async (t) => {
  const flopOfTwo = (page) => { page.pick('f-players', '2'); page.pick('f-street', 'flop'); page.pick('f-depth', '40'); page.pick('f-tree', 'light'); };
  const made = async (page, fill) => {
    fill(page);
    const from = page.svc.requests.length;
    await submit(page);
    assert.ok(page.estimate().length > 0, page.status());
    return page.svc.requests.slice(from).map(({ route }) => route.slice('/api/lab/'.length));
  };
  assert.deepEqual(await made(await afterPlayed(t), flopOfTwo), ['spot', 'estimate']);
  assert.deepEqual(await made(await afterPlayed(t), (page) => threeForm(page, { street: 'river', depth: 20 })), ['spot']);
  assert.deepEqual(await made(await open(t, { svc: await scripted() }), flopOfTwo), ['spot']);
  // On the trainer's tab, with a spot of three on the page.
  const page = await open(t, { svc: await scripted() });
  await stoodThree(page, { street: 'river' });
  page.$('tab-trainer').click();
  await page.settled();
  assert.deepEqual(await made(page, flopOfTwo), ['spot', 'estimate']);
  assert.deepEqual([page.controller.state.spot.spec.street, page.controller.state.spot.spec.kind, page.controller.state.mode], ['flop', undefined, 'trainer']);
});

// A flop of two and a river of three that are refused, and what for.
const largeFlop = (page) => { page.pick('f-street', 'flop'); page.pick('f-depth', '100'); page.pick('f-tree', 'standard'); };
const LARGE = { ok: false, code: 'LAB_TOO_LARGE', reason: 'shape', actions: 7_395_412, maxActions: 3_583_512, depth: 100 };
const shallowRiver = (page) => threeForm(page, { street: 'river', depth: 5, flopLine: 'bet75-call', turnLine: 'bet75-call' });
const SHALLOW = { ok: false, code: 'LAB_SPEC_INVALID', reason: 'depth' };
test('a spot refused on the spot tab says why, whatever spot the page holds: a played hand\'s too', async (t) => {
  const cases = {
    'a flop of two': [largeFlop, LARGE, /이 연구실이 푸는 플랍의 크기를 넘습니다\(행동 7,395,412개/],
    'a river of three': [shallowRiver, SHALLOW, /^앞 스트리트의 벳과 콜 뒤에 남는 스택이 없거나/],
  };
  for (const [what, [fill, refusal, text]] of Object.entries(cases)) await t.test(what, async (tt) => {
    const page = await afterPlayed(tt);
    fill(page);
    page.svc.refusals['/api/lab/spot'] = refusal;
    await submit(page);
    assert.match(page.status(), text);
  });
});

test('why a flop of two was refused is said on the trainer\'s tab too, and on a played hand\'s when it is asked for again there; three are asked for on the spot tab', async (t) => {
  // (On the trainer's tab with no spot yet, and with one that is of another tab.)
  for (const trainer of [await open(t, { svc: await scripted() }), await afterPlayed(t)]) {
    trainer.$('tab-trainer').click();
    await trainer.settled();
    largeFlop(trainer);
    trainer.svc.refusals['/api/lab/spot'] = LARGE;
    await submit(trainer);
    assert.match(trainer.status(), /7,395,412/);
  }
  for (const [fill, refusal, late] of [[largeFlop, LARGE, 'FLOP_LATE'], [shallowRiver, SHALLOW, 'THREE_LATE']]) {
    const page = await afterPlayed(t);
    fill(page);
    const held = page.svc.hold('/api/lab/spot');
    page.svc.refusals['/api/lab/spot'] = refusal;
    page.$('spot-form').dispatch('submit');
    await came(held);
    page.$('tab-mine').click();
    held.go();
    await page.settled();
    assert.deepEqual([page.controller.state.mode, page.controller.state.error, page.$('lab-retry-change').hidden], ['mine', late, late === 'THREE_LATE']);
    if (late === 'THREE_LATE') continue;
    page.svc.refusals['/api/lab/spot'] = refusal;
    page.$('lab-retry-change').click();
    await page.settled();
    assert.match(page.status(), /7,395,412/);
  }
  // Asked for on the spot tab, and sent only when the page stood on the played hand's: of two its reason is said there, as it was.
  for (const [fill, refusal, error] of [[largeFlop, LARGE, 'LAB_TOO_LARGE'], [shallowRiver, SHALLOW, 'THREE_LATE']]) {
    const page = await afterPlayed(t);
    fill(page);
    const first = page.svc.hold('/api/lab/solve');
    void page.controller.recheck();
    await came(first);
    const asked = page.svc.sent('/api/lab/spot').length;
    page.svc.refusals['/api/lab/spot'] = refusal;
    page.$('spot-form').dispatch('submit');
    page.$('tab-mine').click();
    assert.equal(page.svc.sent('/api/lab/spot').length, asked, 'it waits for its turn');
    first.go();
    await page.settled();
    assert.deepEqual([page.svc.sent('/api/lab/spot').length - asked, page.controller.state.mode, page.controller.state.error], [1, 'mine', error]);
  }
});

test('where a solve stands is not asked from another tab, however that was asked for; a turn or a river of two is asked about at once, as it was', async (t) => {
  const looks = (page) => page.svc.sent('/api/lab/solve', 'GET').length;
  const LOST = Symbol('lost');
  const make = {
    'a river of three': [(page) => stoodThree(page, { street: 'river' }), true],
    'a flop of two': [async (page) => { page.pick('f-street', 'flop'); page.pick('f-depth', '40'); await submit(page); await start(page); page.svc.at(240, 'done'); await page.poll(); }, true],
    'a river of two': [async (page) => { page.pick('f-street', 'river'); await submit(page); page.svc.at(240, 'done'); await page.poll(); }, false],
  };
  for (const [what, [stand, strict]] of Object.entries(make)) {
    await t.test(`${what}: told to go on, the answer lost, the page on another tab`, async (tt) => {
      const page = await open(tt, { svc: await scripted() });
      await stand(page);
      const inner = page.svc.answers['/api/lab/solve'];
      page.svc.answers['/api/lab/solve'] = (body, query) => { const answer = inner(body, query); if (body !== undefined) { page.svc.answers['/api/lab/solve'] = inner; return { ok: false, code: 'CONNECTION', [LOST]: true }; } return answer; };
      const held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
      page.$('solve-more').click();
      await came(held);
      page.$('tab-icm').click();
      const before = looks(page);
      held.go();
      await page.settled();
      assert.equal(looks(page) - before, strict ? 0 : 1);
      page.$('tab-spot').click();
      await page.settled();
      assert.ok(looks(page) > before, 'it is asked about as it comes back');
    });
    await t.test(`${what}: asked to look again, the turn comes on another tab`, async (tt) => {
      const page = await open(tt, { svc: await scripted() });
      await stand(page);
      const held = page.svc.hold('/api/lab/node');
      page.after(rows(page)[0]);
      await came(held);
      const before = looks(page);
      void page.controller.recheck();
      page.$('tab-icm').click();
      held.go();
      await page.settled();
      assert.equal(looks(page) - before, strict ? 0 : 1);
      page.$('tab-spot').click();
      await page.settled();
      assert.ok(looks(page) > before);
    });
  }
});
