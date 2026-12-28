// The hand tab of the lab page where the service solves a played tournament hand for the prizes of its game (#545 PR-C2;
// server/drill-public/lab.js, lab-format.js): what is asked, what the spot on screen is said to be solved for and in what, and how
// close such a solve is: a part of its result, on screen with it and never without it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ICM_UNIT_KO, LAB_CHIP_EV_KO, LAB_HAND_PRIZES_KO, LAB_ICM_SPOT_KO, LAB_MINE_CHIP_ONLY_KO, LAB_MINE_CHIP_UNKNOWN_KO, LAB_PRIZE_SPOT_KO, LAB_RANGE_CAVEAT_KO, PRIZE_UNIT_KO, accuracyLine, gradeView,
  prizesLine, solveLine, spotUnit } from '../server/drill-public/lab-format.js';
import { ESTIMATE, GAME, HTML, PRESETS, flopSpot, open, service, statusRead } from './helpers/lab-page-harness.mjs';
import { estimateFieldIcm } from '../training/icm/field-icm.js';
import { treePreset } from '../training/solver/presets.js';

const VIEWS = { ...PRESETS, labViews: 1 };
const UTILITY = { kind: 'icm', stacks: [37.5, 60, 20, 37.5], payouts: [3000, 2000, 1000], seats: [3, 0], contested: 6000 };
const NODE = { kind: 'decision', street: 'turn', player: 1, pot: 5.5, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c', '7h'], reached: true, lineShare: 1, overall: [0.5, 0.5], classes: [], opponent: [],
  actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 2.75, supported: true }], hand: { cards: ['As', 'Kd'], reached: true, reach: 1, freq: [0.25, 0.75], ev: [1, 2] } };
const gradeOf = (action, more = {}) => ({ node: NODE, action, comparable: true, reason: null, outside: false, best: 2, bestAction: 1, alternatives: 2, gap: action === 1 ? 0 : 2.75, gapShare: action === 1 ? 0 : 0.18, band: 'clear', frequency: [0.25, 0.75][action], ...more });
// How close the solve is, in numbers nothing else on the page has.
const CLOSE = { stopped: 'goal', exploitabilityBb: 0.0317, exploitabilityShare: 0.00271, measuredAt: 40, converged: true };
const UNTOLD = { stopped: null, exploitabilityBb: null, exploitabilityShare: null, measuredAt: null, converged: false };
const SAID = '목표 도달 · 균형까지 두 사람 몫의 평균 0.27%';
const NOTHING_OF_IT = /0\.27|0\.0317|목표 도달|덜 풀림|두 사람 몫의 평균/;

/**
 * A service that lists one decision of a tournament hand and solves it: `prizes` what its spot says it is solved for (null:
 * nothing), `close` how close its solve is, which only an answer that passes the gate says, `offered` what its health says.
 */
function playing(street = 'turn', { prizes = { basis: 'icm', contested: 6000 }, close = CLOSE, offered = { labHandPrizes: 1 }, tournament = true, prize = { gap: 1.65 }, answers = {} } = {}) {
  const flop = street === 'flop';
  const icm = prizes?.basis === 'icm';
  const decision = { decisionId: `d-3-${street}-7`, street, action: 'check', amount: 0, eligible: true, reason: null };
  const { iteration: _i, ...state } = close;
  const svc = service({ presets: VIEWS, answers: {
    '/api/health': () => ({ ok: true, capabilities: offered }),
    '/api/lab/hand': (body, query) => ({ ok: true, gameId: GAME, handNo: 3, bigBlind: 100, tournament, decisions: (query.get('street') === 'flop') === flop ? [decision] : [] }),
    '/api/lab/hand-spot': (body, query, s) => {
      s.spot = { spotId: 'spot-h1', street };
      s.streets['spot-h1'] = street;
      return { ok: true, eligible: true, spotId: 'spot-h1', spec: { street, board: NODE.board.slice(0, flop ? 3 : 4), pot: 5.5, stack: 37.5, tree: treePreset(flop ? 'minimal' : 'light', street), line: [{ player: 0, kind: 'check' }], ...(icm ? { utility: UTILITY } : {}) },
        context: { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], lines: [], tree: flop ? 'minimal' : 'light', gameId: GAME, handNo: 3, decisionId: decision.decisionId, depthBb: 40, ...(prizes ? { prizes } : {}) },
        hero: { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'check' }, path: [0], action: 0 }, ...(flop ? { estimate: ESTIMATE } : {}) };
    },
    '/api/lab/node': (body, query, s, base) => { const said = base(body, query); return said.ok ? { ...said, ...(body.extra ? { extra: { classes: [], categories: { made: [], draws: [] } } } : {}), solve: s.told() } : said; },
    '/api/lab/grade': (body, query, s) => (s.locked ? { ok: false, code: s.locked } : body.revision !== s.solve.revision ? { ok: false, code: 'LAB_STALE' }
      : { ok: true, grade: gradeOf(body.action, prize && prizes && prizes.contested !== 10000 && ['icm', 'linear'].includes(prizes.basis) ? { prize } : {}), solve: s.told() }),
    '/api/lab/estimate': () => ({ ok: true, estimate: ESTIMATE }),
    ...answers } });
  // As the service says it: of a turn or river solve for the prizes how close it is only with content, of a flop's in its status too.
  svc.stand = (iteration, status = 'done') => svc.at(iteration, status, { ...(icm && !flop ? UNTOLD : svc.close), ...(status === 'running' ? { stopped: null } : {}) });
  svc.close = state;
  svc.told = () => ({ ...svc.solve, ...svc.close });
  return svc;
}
async function compared(t, street, svc = playing(street), options = {}) {
  const page = await open(t, { svc, search: `?game=${GAME}&hand=3`, ...options });
  await page.settled();
  await page.controller.pick(`d-3-${street}-7`, street === 'flop' ? 'minimal' : 'light', street === 'flop' ? 'flop' : null);
  await page.settled();
  if (street === 'flop') { page.$('flop-solve').click(); await page.settled(); }
  svc.stand(40);
  await page.poll();
  await page.settled();
  assert.ok(page.controller.state.mine, 'the decision is compared');
  return page;
}
const accuracies = (page) => [...page.$('lab-view').querySelectorAll('.lab-accuracy')].map((node) => node.textContent);
const heads = (page) => [...page.$('lab-view').querySelectorAll('.lab-hand-prizes')].map((node) => node.textContent);
/** Neither the line of the solve nor anything else on the page says how close it is, or how it ended. */
function saysNothing(page, what) {
  for (const [where, text] of [['view', page.view()], ['line', page.line()], ['status', page.status()], ['note', page.$('solve-note').textContent]]) assert.doesNotMatch(text, NOTHING_OF_IT, `${what}: ${where}`);
}

test('the prizes are asked for of a service that says it takes them, with any decision of a hand, and of no other', async (t) => {
  for (const [offered, sent] of [[{ labHandPrizes: 1 }, true], [{ labHandPrizes: 2 }, false], [{ labAnalysis: 2 }, false], [null, false]]) {
    for (const street of ['turn', 'flop']) {
      const page = await compared(t, street, playing(street, { offered, prizes: null, tournament: false }));
      const { decisionId, tree } = { decisionId: `d-3-${street}-7`, tree: street === 'flop' ? 'minimal' : 'light' };
      assert.deepEqual(page.svc.sent('/api/lab/hand-spot').map((request) => request.body), [{ gameId: GAME, handNo: 3, decisionId, tree, ...(street === 'flop' ? { street } : {}), ...(sent ? { prizes: true } : {}) }]);
      // What is said of every hand under its list, and in the help, is what such a service does.
      const hand = page.$('hand-panel').textContent;
      assert.deepEqual([hand.includes(LAB_HAND_PRIZES_KO), hand.includes(LAB_CHIP_EV_KO)], [sent, !sent]);
      assert.deepEqual(['help-value-chips', 'help-value-prizes', 'help-distance-prizes', 'help-gap-prizes', 'help-mine-prizes'].map((id) => page.$(id).hidden), [sent, !sent, !sent, !sent, !sent]);
    }
  }
  for (const id of ['help-value-prizes', 'help-distance-prizes', 'help-gap-prizes', 'help-mine-prizes']) assert.match(HTML, new RegExp(`<span id="${id}" hidden>`), `${id}: an older service's page says nothing of it`);
});

test('what the hand on screen was solved for is said by its own spot, whatever is known of the hand; and nothing new where the spot says nothing', async (t) => {
  for (const [basis, contested, icm] of [['icm', 6000, true], ['icm', 10000, true], ['linear', 2000, false], ['flat', 0, false], ['unsolvable', 6000, false], ['rounded', 6000, false]]) {
    const prizes = { basis, contested };
    for (const street of ['turn', 'flop']) {
      const page = await compared(t, street, playing(street, { prizes }));
      const text = prizesLine(prizes);
      assert.deepEqual(heads(page), [text], `${street} ${basis}`);
      for (const other of [LAB_MINE_CHIP_ONLY_KO, LAB_MINE_CHIP_UNKNOWN_KO]) assert.equal(page.view().includes(other), false, other);
      assert.deepEqual([page.view().includes(LAB_ICM_SPOT_KO), page.view().includes(LAB_PRIZE_SPOT_KO), page.view().includes(LAB_RANGE_CAVEAT_KO)], [icm && contested === 10000, icm && contested !== 10000, icm], `${street} ${basis}`);
      assert.equal(page.view().includes(PRIZE_UNIT_KO), icm && contested !== 10000);
    }
    // The hand's flop list refused, so that it is not known to be a tournament's: the spot still says it.
    const svc = playing('turn', { prizes });
    const base = svc.answers['/api/lab/hand'];
    svc.answers['/api/lab/hand'] = (body, query) => (query.get('street') === 'flop' ? { ok: false, code: 'LOCKED' } : base(body, query));
    const page = await compared(t, 'turn', svc);
    assert.equal(page.controller.state.flopHand?.tournament, null);
    assert.deepEqual(heads(page), [prizesLine(prizes)]);
    assert.equal(page.view().includes(LAB_MINE_CHIP_UNKNOWN_KO), false);
  }
  for (const [tournament, said] of [[true, true], [false, false]]) {
    const page = await compared(t, 'turn', playing('turn', { prizes: null, tournament }));
    assert.deepEqual([heads(page), page.view().includes(LAB_MINE_CHIP_ONLY_KO), page.view().includes(LAB_RANGE_CAVEAT_KO), accuracies(page)], [[], said, false, []]);
  }
});

test('the words of each: what is played for, and that a chip solve is one', () => {
  assert.match(prizesLine({ basis: 'icm', contested: 6000 }), /상금\(ICM\)으로 푸는 스팟입니다\. 다투는 상금은 전체의 60%이고, 나머지는 이미 정해졌습니다/);
  assert.equal(prizesLine({ basis: 'icm', contested: 10000 }), '이 게임의 상금(ICM)으로 푸는 스팟입니다.');
  assert.match(prizesLine({ basis: 'linear', contested: 2000 }), /^칩 EV로 푸는 스팟입니다\. .*전체의 20%/);
  assert.match(prizesLine({ basis: 'flat', contested: 0 }), /^칩 EV로 푸는 스팟입니다\. 남은 상금이 모두 같아 \$EV 손실이 없습니다/);
  assert.match(prizesLine({ basis: 'unsolvable', contested: 6000 }), /^칩 EV로 푸는 스팟입니다\(ICM 아님\).*칩 값뿐입니다/);
  assert.match(prizesLine({ basis: 'rounded', contested: 6000 }), /^칩 EV로 푸는 스팟입니다\(ICM 아님\).*조금 남긴 벳·레이즈.*올인으로 봅니다.*칩 값뿐입니다/);
  assert.equal(prizesLine({ basis: 'something', contested: 6000 }), null);
  assert.deepEqual([[{}, {}], [{ utility: UTILITY }, {}], [{ utility: UTILITY }, { prizes: { basis: 'icm', contested: 6000 } }], [{ utility: UTILITY }, { prizes: { basis: 'icm', contested: 10000 } }], [{}, { prizes: { basis: 'linear', contested: 2000 } }]].map((spot) => spotUnit(...spot)),
    ['BB', ICM_UNIT_KO, PRIZE_UNIT_KO, ICM_UNIT_KO, 'BB']);
});

test('the difference is said of what is played for and of the whole pool, each in its own unit', () => {
  const lines = (grade, options) => gradeView(grade, options).lines.slice(0, 2);
  const prized = (action, gap, more = {}) => gradeOf(action, { prize: { gap }, ...more });
  assert.deepEqual(lines(prized(0, 1.65), { icm: true, unit: PRIZE_UNIT_KO }), [`이 패에서 값이 가장 높은 행동: 벳 2.75. 고른 행동과의 차이: 2.75${PRIZE_UNIT_KO}(그 사람 몫의 팟 값 대비 18.0%).`, `전체 상금을 100%로 보면 그 차이는 1.65${ICM_UNIT_KO}입니다.`]);
  assert.deepEqual(lines(prized(0, 0.55)), ['이 패에서 값이 가장 높은 행동: 벳 2.75. 고른 행동과의 차이: 2.75BB(팟의 18.0%).', `전체 상금을 100%로 보면 그 차이는 0.55${ICM_UNIT_KO}입니다.`]);
  // (It was rounded to thousandths once: under a hundredth it is said in them, not rounded again.)
  for (const [gap, text] of [[0.001, '0.001'], [0.005, '0.005'], [0.009, '0.009'], [0.01, '0.01'], [0.014, '0.01'], [0.688, '0.69']]) assert.equal(lines(prized(0, gap))[1], `전체 상금을 100%로 보면 그 차이는 ${text}${ICM_UNIT_KO}입니다.`);
  // So is the difference itself of a hand solved for the prizes: where the whole pool is played for, it is the only one there is.
  for (const [gap, text] of [[0.001, '0.001'], [0.005, '0.005'], [0.01, '0.01'], [2.754, '2.75']]) assert.match(lines(gradeOf(0, { gap }), { icm: true, unit: ICM_UNIT_KO, fine: true })[0], new RegExp(`차이: ${text}${ICM_UNIT_KO}\\(`), text);
  assert.match(lines(gradeOf(0, { gap: 0 }), { icm: true, unit: ICM_UNIT_KO, fine: true })[0], new RegExp(`차이: 0\\.001${ICM_UNIT_KO} 미만\\(`));
  assert.match(lines(gradeOf(0, { gap: 0.005 }), { icm: true, unit: ICM_UNIT_KO })[0], new RegExp(`차이: 0\\.01${ICM_UNIT_KO}\\(`), 'any other spot says it as it did');
  // A loss that rounds to nothing is not one of nothing; an action that is the best has none.
  assert.equal(lines(prized(0, 0, { gap: 0.001 }))[1], `전체 상금을 100%로 보면 그 차이는 0.001${ICM_UNIT_KO} 미만입니다.`);
  for (const grade of [prized(1, 0), prized(0, 0, { alternatives: 1 }), gradeOf(0)]) assert.equal(gradeView(grade).lines.some((line) => line.includes('전체 상금')), false);
  assert.ok(gradeView(prized(0, 1.65), { icm: true, unit: PRIZE_UNIT_KO }).rows.every((row) => row.evText.endsWith(PRIZE_UNIT_KO)));
  assert.match(gradeView(prized(0, 1.65), { icm: true, unit: PRIZE_UNIT_KO, potValue: 1.84 }).lines[0], new RegExp(`팟 값 1.84${PRIZE_UNIT_KO} 대비`));
});

test('the comparison on screen says both, and a hand played for the whole pool one', async (t) => {
  const page = await compared(t, 'turn');
  assert.ok(page.view().includes(`고른 행동과의 차이: 2.75${PRIZE_UNIT_KO}`), page.view());
  assert.ok(page.view().includes(`전체 상금을 100%로 보면 그 차이는 1.65${ICM_UNIT_KO}입니다.`));
  const whole = await compared(t, 'turn', playing('turn', { prizes: { basis: 'icm', contested: 10000 } }));
  assert.ok(whole.view().includes(`고른 행동과의 차이: 2.75${ICM_UNIT_KO}`), whole.view());
  assert.equal(whole.view().includes('전체 상금을'), false);
  // (Half a hundredth is not a whole one, and a spot that is not solved yet is not said to be.)
  const small = await compared(t, 'turn', playing('turn', { prizes: { basis: 'icm', contested: 10000 }, answers: { '/api/lab/grade': (body, query, s) => ({ ok: true, grade: gradeOf(body.action, { gap: 0.005 }), solve: s.told() }) } }));
  assert.ok(small.view().includes(`고른 행동과의 차이: 0.005${ICM_UNIT_KO}`), small.view());
  // (That of a hand solved in chips is said as it always was.)
  for (const prizes of [null, { basis: 'flat', contested: 0 }]) {
    const chips = await compared(t, 'turn', playing('turn', { prizes, answers: { '/api/lab/grade': (body, query, s) => ({ ok: true, grade: gradeOf(body.action, { gap: 0.005 }), solve: s.told() }) } }));
    assert.ok(chips.view().includes('고른 행동과의 차이: 0.01BB'), chips.view());
  }
  for (const [basis, contested] of [['icm', 6000], ['linear', 2000], ['flat', 0], ['unsolvable', 6000], ['rounded', 6000]]) {
    const waits = await open(t, { svc: playing('flop', { prizes: { basis, contested } }), search: `?game=${GAME}&hand=3` });
    await waits.settled();
    await waits.controller.pick('d-3-flop-7', 'minimal', 'flop');
    await waits.settled();
    assert.deepEqual([heads(waits), waits.svc.sent('/api/lab/solve', 'POST').length], [[prizesLine({ basis, contested })], 0]);
    assert.doesNotMatch(waits.view(), /풀었습니다/, basis);
    waits.svc.refusals['/api/lab/solve'] = { ok: false, code: 'LAB_TOO_LARGE', reason: 'memory', needed: 20 * 1024 ** 3, limit: 16 * 1024 ** 3, threads: 1 };
    waits.$('flop-solve').click();
    await waits.settled();
    assert.equal(waits.svc.sent('/api/lab/solve', 'POST').length, 1);
    assert.doesNotMatch(waits.view(), /풀었습니다/, `${basis}: refused`);
  }
});

// ---- how close it is ---------------------------------------------------------------------------------------------
test('the line of such a solve says how far it got and where the rest is; the result says how it ended and how close it is', async (t) => {
  for (const [street, close, said] of [['turn', CLOSE, SAID], ['flop', CLOSE, SAID],
    ['turn', { ...CLOSE, stopped: 'target', exploitabilityShare: 0.00471 }, '반복 완료 · 균형까지 두 사람 몫의 평균 0.47%'],
    ['turn', { ...CLOSE, stopped: 'deadline', exploitabilityShare: 0.0221, converged: false }, '시간 한도 · 균형까지 두 사람 몫의 평균 2.21% · 덜 풀림'],
    ['turn', { ...CLOSE, stopped: 'target', exploitabilityShare: 0.0050016, converged: false }, '반복 완료 · 균형까지 두 사람 몫의 평균 0.50% 초과 · 덜 풀림'],
    ['turn', { ...UNTOLD, stopped: 'stopped' }, '중지함 · 균형까지의 거리는 재지 못함 · 덜 풀림']]) {
    const svc = playing(street, { close });
    const page = await open(t, { svc, search: `?game=${GAME}&hand=3` });
    await page.settled();
    await page.controller.pick(`d-3-${street}-7`, street === 'flop' ? 'minimal' : 'light', street === 'flop' ? 'flop' : null);
    await page.settled();
    if (street === 'flop') { page.$('flop-solve').click(); await page.settled(); }
    // (One that ran to its end got to what it was asked for.)
    const target = close.stopped === 'target' ? 40 : 300;
    svc.stand(20, 'running');
    svc.solve = { ...svc.solve, target };
    await page.poll();
    assert.ok(page.line().startsWith(`푸는 중 · 반복 20/${target} · 정확도는 결과와 함께 보입니다`), page.line());
    assert.equal(page.$('solve-stop').hidden, false);
    saysNothing(page, 'as it runs');
    svc.stand(40);
    svc.solve = { ...svc.solve, target };
    await page.poll();
    await page.settled();
    assert.equal(page.line(), '끝났습니다 · 반복 40 · 정확도는 결과와 함께 보입니다');
    assert.deepEqual(accuracies(page), [said], street);
    // How it stands is kept without it, a flop's as well, whose status says it.
    assert.deepEqual(Object.fromEntries(Object.keys(UNTOLD).map((name) => [name, page.controller.state.solve[name]])), UNTOLD);
    assert.equal(page.$('solve-more').hidden, false, 'it can go on');
    for (const line of page.lines) assert.doesNotMatch(line, NOTHING_OF_IT);
  }
});

test('a chip solve of a played hand, and a tournament spot from the form, say it in their line as they did', async (t) => {
  const page = await compared(t, 'turn', playing('turn', { prizes: { basis: 'linear', contested: 2000 } }));
  assert.equal(page.line(), '목표 도달 · 반복 40 · 균형까지 팟의 0.27%');
  assert.deepEqual(accuracies(page), []);
  const icm = { state: 'done', iteration: 40, ...CLOSE, icm: { gainShares: [0.002, 0.0034] } };
  assert.equal(solveLine(icm), '목표 도달 · 반복 40 · 균형까지 두 사람 몫의 평균 0.27%(각 0.20%·0.34%)');
  assert.equal(solveLine({ ...icm, state: 'failed' }, { untold: true }), '풀이가 실패했습니다.');
  assert.match(solveLine({ ...icm, state: 'running' }, { untold: true, stopping: true }), /^멈추는 중입니다/);
  assert.equal(accuracyLine({ stopped: null, exploitabilityShare: 0.002, converged: true }), '완료 · 균형까지 두 사람 몫의 평균 0.20%');
});

test('a tournament spot from the form still says how close it is in its line, as it runs and as it ends', async (t) => {
  for (const street of ['turn', 'flop']) {
    const svc = service({ presets: VIEWS, answers: {
      '/api/health': () => ({ ok: true, capabilities: { labHandPrizes: 1 } }),
      '/api/lab/spot': (body, query, s, base) => { const made = base(body, query); return { ...made, spec: { ...made.spec, utility: UTILITY } }; },
      // (A service of these views gives them with the node; a page that never gets them asks for them for ever.)
      '/api/lab/node': (body, query, s, base) => { const said = base(body, query); return said.ok && body.extra ? { ...said, extra: { classes: [], categories: { made: [], draws: [] } } } : said; } } });
    const page = await open(t, { svc });
    if (street === 'flop') { await flopSpot(page); page.$('flop-solve').click(); } else { page.pick('f-street', street); page.$('spot-form').dispatch('submit'); }
    await page.settled();
    const icm = { potValues: [1.8, 1.9], gains: [0.02, 0.04], gainShares: [0.002, 0.0034] };
    svc.at(20, 'running', { ...CLOSE, stopped: null, icm });
    await page.poll();
    assert.match(page.line(), /반복 20\/300 · 균형까지 두 사람 몫의 평균 0\.27%\(각 0\.20%·0\.34%\)/, `${street}: as it runs`);
    svc.at(40, 'done', { ...CLOSE, icm });
    await page.poll();
    await page.settled();
    assert.equal(page.line(), '목표 도달 · 반복 40 · 균형까지 두 사람 몫의 평균 0.27%(각 0.20%·0.34%)', street);
    assert.ok(page.controller.state.node, 'its node is on screen');
    assert.deepEqual([page.controller.state.accuracy, accuracies(page)], [null, []], `${street}: said once`);
  }
});

test('it leaves the screen with the result, and comes back with it: a cover, a lock, another tab, the page hidden', async (t) => {
  for (const street of ['turn', 'flop']) {
    // A minute with nothing heard of the gate; the gate then says open.
    let page = await compared(t, street);
    assert.deepEqual(accuracies(page), [SAID]);
    page.endMinute();
    saysNothing(page, `${street}: the minute is over`);
    const gate = page.svc.hold('/api/lab/gate');
    page.checkGate();
    await gate.reached;
    saysNothing(page, `${street}: covered`);
    gate.go();
    await page.settled();
    assert.deepEqual(accuracies(page), [SAID], `${street}: uncovered`);
    // Another tab, and back.
    await page.controller.setMode('spot');
    await page.settled();
    saysNothing(page, `${street}: another tab`);
    await page.controller.setMode('mine');
    await page.settled();
    assert.deepEqual(accuracies(page), [SAID], `${street}: back on the tab`);
    // A gate that cannot be asked keeps the page covered, until one can.
    page.hide();
    page.svc.refusals['/api/lab/gate'] = { ok: false, code: 'LOCKED' };
    page.back();
    await page.settled();
    assert.equal(page.controller.state.veiled, true);
    saysNothing(page, `${street}: the gate could not be asked`);
    page.checkGate();
    await page.settled();
    assert.deepEqual(accuracies(page), [SAID], `${street}: it could`);
    // Hidden; a measurement run is opened elsewhere; seen again while the gate's answer is on its way, and after it.
    page.hide();
    page.svc.locked = 'GRID_LOCKED';
    const late = page.svc.hold('/api/lab/gate');
    page.back();
    await late.reached;
    saysNothing(page, `${street}: before the gate answers`);
    late.go();
    await page.settled();
    assert.equal(page.controller.state.locked, true);
    saysNothing(page, `${street}: locked`);
    assert.equal(page.controller.state.accuracy, null);
    // (A lock lets go of a turn solve, with its line; a flop's stays the page's, and is read again once the run is over.)
    assert.equal(page.controller.state.solve === null, street === 'turn');
    page.svc.locked = null;
    page.checkGate();
    await page.settled();
    assert.equal(page.controller.state.locked, false);
    assert.deepEqual(accuracies(page), street === 'turn' ? [] : [SAID], `${street}: the run is over`);
  }
});

test('an "open" that was said before the minute was over uncovers nothing: the gate is asked again, at once', async (t) => {
  for (const street of ['turn', 'flop']) {
    const page = await compared(t, street);
    // The gate says open; before that is heard a measurement run is opened elsewhere, and the minute ends.
    const early = page.svc.hold('/api/lab/gate');
    page.checkGate();
    await early.reached;
    page.svc.locked = 'GRID_LOCKED';
    page.endMinute();
    saysNothing(page, `${street}: the minute is over`);
    const [drawn, asked] = [page.views.length, page.svc.sent('/api/lab/gate').length];
    early.go();
    await page.settled();
    for (const frame of page.views.slice(drawn)) assert.doesNotMatch(frame, NOTHING_OF_IT, `${street}: never drawn again`);
    assert.deepEqual([page.controller.state.locked, page.svc.sent('/api/lab/gate').length - asked], [true, 1], `${street}: asked again, once`);

    // Without a run it is there again with the next answer, and a slow gate does not keep it away for good.
    const slow = await compared(t, street);
    const first = slow.svc.hold('/api/lab/gate');
    slow.checkGate();
    await first.reached;
    slow.endMinute();
    const second = slow.svc.hold('/api/lab/gate');
    first.go();
    await second.reached;
    saysNothing(slow, `${street}: the first answer`);
    // (The next look at the gate comes due while that one is on its way: it is no reason to doubt it.)
    slow.checkGate();
    second.go();
    await slow.settled();
    assert.deepEqual([slow.controller.state.veiled, accuracies(slow)], [false, [SAID]], `${street}: the second`);
  }
});

test('nor does one that was said before the minute was over and found the page covered already: it was asked for as the page came back', async (t) => {
  for (const street of ['turn', 'flop']) {
    for (const run of [true, false]) {
      const page = await compared(t, street);
      // (Every minute ends for itself: the second is as the first.)
      for (const round of run ? [1] : [1, 2]) {
        const early = page.svc.hold('/api/lab/gate');
        page.hide();
        page.back();
        await early.reached;
        if (run) page.svc.locked = 'GRID_LOCKED';
        page.endMinute();
        const again = run ? null : page.svc.hold('/api/lab/gate');
        const [drawn, asked] = [page.views.length, page.svc.sent('/api/lab/gate').length];
        early.go();
        if (again) {
          await again.reached;
          saysNothing(page, `${street} ${round}: the first answer`);
          assert.equal(page.controller.state.veiled, true);
          // (A minute that is over is over once: the looks that come due meanwhile are no reason to doubt the answer on its way.)
          page.checkGate();
          again.go();
        }
        await page.settled();
        if (run) {
          for (const frame of page.views.slice(drawn)) { assert.doesNotMatch(frame, NOTHING_OF_IT, `${street}: never drawn again`); assert.doesNotMatch(frame, /다투는 상금/, `${street}: nor what it was solved for`); }
          assert.deepEqual([page.controller.state.locked, page.svc.sent('/api/lab/gate').length - asked], [true, 1], `${street}: asked again, once`);
        } else assert.deepEqual([page.controller.state.veiled, accuracies(page)], [false, [SAID]], `${street} ${round}: there again`);
      }
    }
  }
});

test('nor one that is heard once the minute is over by the clock, before its timer has come round', async (t) => {
  for (const street of ['turn', 'flop']) {
    for (const away of [true, false]) {
      let at = 0;
      const page = await compared(t, street, playing(street), { now: () => at });
      at = 59_990;
      const early = page.svc.hold('/api/lab/gate');
      if (away) { page.hide(); page.back(); } else page.checkGate();
      await early.reached;
      page.svc.locked = 'GRID_LOCKED';
      // (The list of the hand's flop decisions, read next, would not tell: somebody holds the lock.)
      page.svc.refusals['/api/lab/hand'] = { ok: false, code: 'LOCKED' };
      at = 60_010;
      const [drawn, asked] = [page.views.length, page.svc.sent('/api/lab/gate').length];
      early.go();
      await page.settled();
      for (const frame of page.views.slice(drawn)) assert.doesNotMatch(frame, NOTHING_OF_IT, `${street} ${away}: never drawn again`);
      saysNothing(page, `${street} ${away}`);
      assert.deepEqual([page.controller.state.locked, page.svc.sent('/api/lab/gate').length - asked], [true, 1], `${street} ${away}: asked again, once`);
      // Where the gate still says "open", that one more answer uncovers it, though it comes after the minute too: it was asked for after it.
      at = 0;
      const late = await compared(t, street, playing(street), { now: () => at });
      at = 59_990;
      const first = late.svc.hold('/api/lab/gate');
      if (away) { late.hide(); late.back(); } else late.checkGate();
      await first.reached;
      at = 60_010;
      const before = late.svc.sent('/api/lab/gate').length;
      const again = late.svc.hold('/api/lab/gate');
      first.go();
      await again.reached;
      assert.deepEqual([late.controller.state.veiled, accuracies(late)], [true, []], `${street} ${away}: covered as it is asked again`);
      // (Were it asked a third time, it would hear that a run is open, and stop there.)
      late.svc.refusals['/api/lab/gate'] = { ok: false, code: 'GRID_LOCKED' };
      at = 75_000;
      again.go();
      await late.settled();
      assert.deepEqual([late.controller.state.veiled, accuracies(late), late.svc.sent('/api/lab/gate').length - before], [false, [SAID], 1], `${street} ${away}: uncovered by the one more`);
      // Within the minute it does uncover the page.
      at = 0;
      const soon = await compared(t, street, playing(street), { now: () => at });
      at = 59_990;
      if (away) { soon.hide(); soon.back(); } else soon.checkGate();
      await soon.settled();
      assert.deepEqual([soon.controller.state.veiled, accuracies(soon), soon.svc.sent('/api/lab/gate').length], [false, [SAID], 1], `${street} ${away}`);
    }
  }
});

// What the large-field lane says of a small field (the service's own answer, worked out once).
const FIELD_SAID = { kind: 'field', ...estimateFieldIcm({ players: 100, totalChips: 10000, table: { stacks: [300, 150, 80, 120, 60, 90], hero: 0 }, prizes: [3000, 2000, 1200, 800, 500, 300, 200, 100] }) };

// What the answer to a check of the gate says, asked for ten milliseconds before the minute was over; and where the page's clock begins
// (one with fractions does not say the same by a subtraction as by an addition).
const GATE_SAYS = { open: null, 'ask again': { ok: true, locked: false, retry: true }, 'no answer': { ok: false, code: 'CONNECTION' } };
for (const [says, answer] of Object.entries(GATE_SAYS)) for (const from of [0, 10_000.4]) {
  // (At exactly the end of the minute it still counts: main shows what is on screen then too.)
  test(`what a check of the gate leaves on screen does not depend on the order the clock, its timer and another answer come in: "${says}", from ${from}`, async (t) => {
    const orders = (events) => (events.length < 2 ? [events] : events.flatMap((event, k) => orders([...events.slice(0, k), ...events.slice(k + 1)]).map((rest) => [event, ...rest])));
    // `gate`: that answer is heard. `timer`: that of the minute comes round (left out: it has not yet). `field`: an answer of the
    // large-field lane, which passed the gate, is heard.
    const each = [['gate'], ...orders(['gate', 'timer']), ...orders(['gate', 'field']), ...orders(['gate', 'timer', 'field'])];
    const end = from + 60_000;
    const wrong = [];
    let count = 0;
    for (const street of ['turn', 'flop']) for (const away of [true, false]) for (const run of [true, false]) for (const first of [59_995, 60_000, 60_001, 60_010]) for (const order of each) {
      count += 1;
      let at = from;
      let asked = 0;
      const page = await compared(t, street, playing(street, { answers: { '/api/lab/field-icm': () => ({ ok: true, fieldIcm: FIELD_SAID }),
        // (A page that asks without end hears that a run is open, and stops.)
        '/api/lab/gate': (body, query, svc, base) => { asked += 1; return asked > 6 ? { ok: false, code: 'GRID_LOCKED' } : base(body, query); } } }), { now: () => at });
      const { svc, controller } = page;
      let field = null;
      let heard = null;
      if (order.includes('field')) {
        await controller.setMode('fieldIcm');
        await page.settled();
        field = svc.hold('/api/lab/field-icm');
        heard = controller.icmRun(controller.FIELD_ROUTE, {}, 30_000);
        await field.reached;
      }
      at = end - 10;
      if (answer) svc.refusals['/api/lab/gate'] = answer;
      const old = svc.hold('/api/lab/gate');
      if (away) { page.hide(); page.back(); } else page.checkGate();
      await old.reached;
      // The run opens now: what was answered was answered before it. (The list of the hand's flop decisions would not tell of it.)
      if (run) { svc.locked = 'GRID_LOCKED'; svc.answers['/api/lab/hand'] = () => ({ ok: false, code: 'LOCKED' }); }
      const [before, minute] = [asked, page.minutes()];
      let [drawn, over, anew] = [0, false, false];
      at = from + first;
      for (const event of order) {
        if (event === 'timer') {
          at = Math.max(at, end);
          // (A minute that was begun anew since has a timer of its own, which is not due.)
          if (page.minutes() === minute) { page.endMinute(); over = true; }
        }
        if (event === 'field') { field.go(); await heard; }
        if (event === 'gate') { [drawn, over, anew] = [page.views.length, over || at > end, page.minutes() !== minute && !controller.state.veiled]; old.go(); await page.settled(); if (!over) drawn = null; }
        at += 10;
      }
      await page.settled();
      const again = asked - before;
      if (field) { await controller.setMode('mine'); await page.settled(); }
      const what = `${street} ${away ? 'came back' : 'stayed'} ${first} ${order.join(' ')}`;
      const seen = (since) => [...page.views.slice(since), page.view()].some((frame) => NOTHING_OF_IT.test(frame));
      // Heard after the minute, it lets nothing be seen while the run is open. (An answer that says nothing for certain leaves what is on
      // screen for a minute that a large-field answer began before it as it is; a page that is covered it leaves covered.)
      if (run && drawn !== null && !(answer && anew) && seen(drawn)) wrong.push(`${what}: seen with a run open`);
      if (again > 2) wrong.push(`${what}: asked ${again} times`);
      if (answer) {
        // What it leaves on screen goes with the minute it is of, and the next check is as good as any.
        if (!controller.state.veiled && !controller.state.locked) { page.endMinute(); await page.settled(); }
        if (accuracies(page).length) wrong.push(`${what}: on screen past its minute`);
        at += 30_000;
        page.checkGate();
        await page.settled();
        if (run && !controller.state.locked) wrong.push(`${what}: not locked by the next check`);
      }
      // Where no run is open, the page is open in the end.
      if (!run && (controller.state.locked || controller.state.veiled || accuracies(page)[0] !== SAID)) wrong.push(`${what}: stayed shut`);
    }
    assert.equal(count, 352);
    assert.deepEqual(wrong, []);
  });
}

// A check may wait in the page's queue: when it was asked for and when it was sent, in milliseconds since the gate last said "open".
const ASKED_AND_SENT = [[30_000, 30_050], [59_900, 59_990], [59_900, 60_050], [59_900, 119_000], [60_020, 60_050], [60_020, 110_000], [60_020, 125_000],
  [30_000, 30_000], [59_990, 59_990], [60_000, 60_000], [60_050, 60_050]];
for (const from of [0, 10_000.4]) {
  test(`an "open" counts by when it was asked for, not by when it was sent: from ${from}`, async (t) => {
    const wrong = [];
    for (const street of ['turn', 'flop']) for (const away of [true, false]) for (const run of [true, false]) for (const timer of ['before it is sent', 'before it is heard', 'after']) for (const [asks, sends] of ASKED_AND_SENT) for (const [says, answer] of Object.entries(GATE_SAYS)) {
      // (Any other read of a flop solve takes the comparison off the page: nothing waits behind one that leaves it there.)
      if (street === 'flop' && asks !== sends) continue;
      const late = asks > 60_000;
      // (The timer is not early. Before it is sent, for one that is sent within the minute, is not a case.)
      if (timer === 'before it is sent' && sends < 60_000) continue;
      let at = from;
      const page = await compared(t, street, playing(street), { now: () => at });
      const { svc, controller } = page;
      const minute = page.minutes();
      const comesRound = () => { if (page.minutes() === minute) page.endMinute(); };
      // What is in front of it in the queue: a read of the equities, refused for the drill's lock (it begins no minute).
      at = from + asks;
      const first = asks === sends ? null : svc.hold('/api/lab/node');
      if (first) { svc.refusals['/api/lab/node'] = { ok: false, code: 'LOCKED' }; void controller.setView('equity'); await first.reached; }
      const old = svc.hold('/api/lab/gate');
      if (answer) svc.refusals['/api/lab/gate'] = answer;
      if (away) { page.hide(); page.back(); } else page.checkGate();
      at = from + sends;
      if (timer === 'before it is sent') comesRound();
      if (first) first.go();
      await old.reached;
      delete svc.refusals['/api/lab/node'];
      const asked = svc.sent('/api/lab/gate').length;
      if (run) { svc.locked = 'GRID_LOCKED'; svc.answers['/api/lab/hand'] = () => ({ ok: false, code: 'LOCKED' }); }
      at = Math.max(at + 11, timer === 'before it is heard' ? from + 60_001 : 0);
      if (timer === 'before it is heard') comesRound();
      const heard = at - from;
      const drawn = page.views.length;
      old.go();
      await page.settled();
      const again = svc.sent('/api/lab/gate').length - asked;
      const what = `${street} ${away ? 'came back' : 'stayed'} "${says}" asked for ${asks} sent ${sends}, the timer ${timer}${run ? ', a run open' : ''}`;
      const seen = [...page.views.slice(drawn), page.view()].some((frame) => NOTHING_OF_IT.test(frame));
      // It counts until the minute it was asked for in is over, or for a minute from then where that was over.
      const counts = heard <= (late ? asks : 0) + 60_000 && timer !== 'before it is heard';
      if (!answer && again !== (counts ? 0 : 1)) wrong.push(`${what}: asked again ${again}`);
      if (answer && again) wrong.push(`${what}: asked again ${again}`);
      if (run && seen && (answer ? heard > 60_000 : !counts)) wrong.push(`${what}: seen with a run open`);
      // Whatever it said, the next check is as good as any: with a run open the page is locked, with none it is open.
      delete svc.refusals['/api/lab/gate'];
      at += 30_000;
      page.checkGate();
      await page.settled();
      if (run ? !controller.state.locked : controller.state.locked || controller.state.veiled || accuracies(page)[0] !== SAID) wrong.push(`${what}: ${run ? 'not locked' : 'stayed shut'}`);
    }
    assert.deepEqual(wrong, []);
  });
}

test('an "open" asked for after the minute counts for a minute itself: not once the machine has slept over it', async (t) => {
  for (const street of ['turn', 'flop']) for (const [run, wake, again] of [[true, 130_001, 1], [true, 400_000, 1], [false, 130_000, 0], [false, 130_001, 1], [false, 400_000, 1]]) {
    const what = `${street} ${wake}${run ? ', a run open' : ''}`;
    let at = 0;
    const page = await compared(t, street, playing(street, { answers: { '/api/lab/field-icm': () => ({ ok: true, fieldIcm: FIELD_SAID }) } }), { now: () => at });
    const { svc, controller } = page;
    await controller.setMode('fieldIcm');
    await page.settled();
    const field = svc.hold('/api/lab/field-icm');
    const heard = controller.icmRun(controller.FIELD_ROUTE, {}, 30_000);
    await field.reached;
    // The minute is over, and the page covered; an answer of the large-field lane begins another. Then the machine sleeps: neither
    // the limit of the request nor the timer of that minute has come round as it wakes.
    at = 70_000;
    const old = svc.hold('/api/lab/gate');
    page.checkGate();
    await old.reached;
    assert.equal(controller.state.veiled, true, what);
    at = 71_000;
    field.go();
    await heard;
    if (run) { svc.locked = 'GRID_LOCKED'; svc.answers['/api/lab/hand'] = () => ({ ok: false, code: 'LOCKED' }); }
    const [asked, drawn] = [svc.sent('/api/lab/gate').length, page.views.length];
    at = wake;
    old.go();
    await page.settled();
    assert.equal(svc.sent('/api/lab/gate').length - asked, again, `${what}: asked again`);
    await controller.setMode('mine');
    await page.settled();
    if (run) for (const frame of [...page.views.slice(drawn), page.view()]) assert.doesNotMatch(frame, NOTHING_OF_IT, what);
    assert.deepEqual([controller.state.locked, accuracies(page)], [run, run ? [] : [SAID]], what);
  }
});

test('an answer that says nothing for certain leaves on screen only what the minute still covers, though its timer has not come round', async (t) => {
  const UNSURE = { 'ask again': { ok: true, locked: false, retry: true }, 'no answer': { ok: false, code: 'CONNECTION' } };
  for (const street of ['turn', 'flop']) for (const [what, answer] of Object.entries(UNSURE)) for (const [heard, over] of [[60_000, false], [60_001, true], [60_010, true]]) {
    let at = 0;
    const page = await compared(t, street, playing(street), { now: () => at });
    const { svc, controller } = page;
    at = 59_990;
    svc.refusals['/api/lab/gate'] = answer;
    const old = svc.hold('/api/lab/gate');
    page.checkGate();
    await old.reached;
    svc.locked = 'GRID_LOCKED';
    at = heard;
    old.go();
    await page.settled();
    const which = `${street} ${what} ${heard}`;
    assert.deepEqual([controller.state.veiled, controller.state.gateUnknown, accuracies(page)], [over, true, over ? [] : [SAID]], which);
    if (over) saysNothing(page, which);
  }
});

test('the end of the minute is one number, whichever way it is asked for: a clock with fractions leaves the page neither covered at its very end nor uncovered past it', async (t) => {
  for (const street of ['turn', 'flop']) for (const [heard, over] of [[70_000.1, false], [70_000.100_000_1, true]]) {
    // (70000.1 is more than a minute after 10000.1 by a subtraction, and is not by an addition.)
    assert.deepEqual([70_000.1 - 10_000.1 > 60_000, 70_000.1 > 10_000.1 + 60_000], [true, false]);
    let at = 10_000.1;
    const page = await compared(t, street, playing(street), { now: () => at });
    const { svc, controller } = page;
    await controller.checkGate();
    await page.settled();
    at = 69_990;
    const old = svc.hold('/api/lab/gate');
    page.checkGate();
    await old.reached;
    svc.refusals['/api/lab/gate'] = { ok: true, locked: false, retry: true };
    const again = svc.hold('/api/lab/gate');
    at = heard;
    page.checkGate();
    assert.equal(controller.state.veiled, over, `${street} ${heard}`);
    old.go();
    await Promise.race([again.reached, page.settled()]);
    assert.deepEqual([controller.state.veiled, accuracies(page)], [over, over ? [] : [SAID]], `${street} ${heard}: as the answer is heard`);
    again.go();
    await page.settled();
    assert.deepEqual([controller.state.veiled, accuracies(page)], [over, over ? [] : [SAID]], `${street} ${heard}: in the end`);
  }
});

test('how it ended is of the solve as it stands: one that went on and got no further is read again', async (t) => {
  for (const street of ['turn', 'flop']) {
    const page = await compared(t, street);
    assert.deepEqual(accuracies(page), [SAID]);
    // Another window went on with it and stopped it before its next iteration was over.
    page.svc.close = { ...CLOSE, stopped: 'stopped' };
    page.svc.stand(40);
    page.svc.solve = { ...page.svc.solve, target: 400, elapsedMs: 40_500 };
    if (street === 'flop') await page.poll(); else await page.controller.recheck();
    await page.settled();
    assert.deepEqual([page.controller.state.solve.revision, page.controller.state.solve.target], [40, 400]);
    assert.deepEqual(accuracies(page), [SAID.replace('목표 도달', '중지함')], street);
    assert.ok(page.controller.state.mine && page.controller.state.node, `${street}: with its result`);
    if (street !== 'flop') continue;
    // A flop's status says how it ended: that is enough, were it stopped within the same tick, on its way to the same target.
    page.svc.close = { ...CLOSE, stopped: 'deadline' };
    page.svc.solve = { ...page.svc.solve, stopped: 'deadline' };
    await page.poll();
    await page.settled();
    assert.deepEqual(accuracies(page), [SAID.replace('목표 도달', '시간 한도')]);
  }
});

test('the result of a solve in chips that went on and got no further is not read again, as it was not', async (t) => {
  for (const street of ['turn', 'flop']) {
    const page = await compared(t, street, playing(street, { prizes: null }));
    const reads = () => ['/api/lab/node', '/api/lab/grade'].map((route) => page.svc.sent(route).length);
    const before = reads();
    assert.ok(before.every((count) => count > 0), street);
    page.svc.close = { ...CLOSE, stopped: 'stopped' };
    page.svc.stand(40);
    page.svc.solve = { ...page.svc.solve, target: 400, elapsedMs: 40_500 };
    // (A flop's status is read on as it stands. Of a turn's the controller is asked: the page offers no button for it.)
    if (street === 'flop') await page.poll(); else await page.controller.recheck();
    await page.settled();
    assert.equal(page.controller.state.solve.target, 400, `${street}: it was heard`);
    assert.deepEqual(reads(), before, street);
    assert.match(page.view(), /고른 행동과의 차이: 2\.75BB/, street);
  }
});

test('it is of the result on screen alone: gone as the solve goes on, is replaced or has moved, there again with what is read next', async (t) => {
  const page = await compared(t, 'turn');
  // "More of this solve": gone at the click, and the line says no more of it while it runs.
  const held = page.svc.hold((route, body) => route === '/api/lab/solve' && body !== undefined);
  const more = page.controller.more();
  await held.reached;
  saysNothing(page, 'asked to go on');
  page.svc.solve = { ...page.svc.solve, state: 'running' };
  page.svc.stand(60, 'running');
  held.go();
  await more;
  await page.settled();
  saysNothing(page, 'going on');
  page.svc.stand(80);
  await page.poll();
  await page.settled();
  assert.deepEqual([page.controller.state.accuracy?.revision, accuracies(page)], [80, [SAID]]);
  // Another window went on with it: a read finds it moved, and what was said of the revision that is gone goes.
  page.svc.stand(100, 'running');
  page.press('처음');
  await page.settled();
  saysNothing(page, 'moved on');
  // Said of another revision, it is not drawn, whatever holds it.
  const other = await compared(t, 'turn');
  other.controller.state.accuracy = { ...other.controller.state.accuracy, revision: 39 };
  other.controller.repaint();
  assert.deepEqual(accuracies(other), []);
  other.controller.state.accuracy = { ...other.controller.state.accuracy, revision: 40, solveId: 'solve-0' };
  other.controller.repaint();
  assert.deepEqual(accuracies(other), []);
});

test('over half a percent is said to be over it only where it would read as half a percent', () => {
  for (const [share, text] of [[0.004999, '0.50%'], [0.005, '0.50%'], [0.0050016, '0.50% 초과'], [0.00506, '0.51%']]) {
    const converged = share <= 0.005;
    assert.equal(accuracyLine({ stopped: 'target', exploitabilityShare: share, converged }), `반복 완료 · 균형까지 두 사람 몫의 평균 ${text}${converged ? '' : ' · 덜 풀림'}`);
  }
});

test('a comparison whose node cannot be read keeps it; what takes the comparison takes it', async (t) => {
  const refusing = (code) => {
    const svc = playing('turn');
    const base = svc.answers['/api/lab/node'];
    svc.answers['/api/lab/node'] = (body, query) => (code === null ? base(body, query) : { ok: false, code });
    return svc;
  };
  const busy = await compared(t, 'turn', refusing('LAB_BUSY'));
  assert.deepEqual([Boolean(busy.controller.state.mine), accuracies(busy)], [true, [SAID]]);
  for (const code of ['GRID_LOCKED', 'LAB_NOT_READY']) {
    const svc = playing('turn');
    const page = await compared(t, 'turn', svc);
    svc.answers['/api/lab/node'] = () => ({ ok: false, code });
    if (code === 'GRID_LOCKED') svc.locked = code; else svc.stand(60, 'running');
    page.press('처음');
    await page.settled();
    assert.deepEqual([page.controller.state.mine, page.controller.state.accuracy], [null, null], code);
    saysNothing(page, code);
  }
});

test('on a flop: another category or view puts it away with the node until it is read again, and a hand outside the range has that of the node', async (t) => {
  const page = await compared(t, 'flop');
  for (const [what, act] of [['another view', () => page.controller.setView('opponent')], ['a category', () => page.controller.setFilter({ group: 'made', id: 'overpair' })]]) {
    const held = page.svc.hold('/api/lab/grade');
    const acted = act();
    await held.reached;
    assert.equal(page.controller.state.accuracy, null, what);
    saysNothing(page, what);
    held.go();
    await acted;
    await page.settled();
    assert.deepEqual(accuracies(page), [SAID], what);
  }
  // A look at it that finds it standing as it stood reads nothing again, and draws nothing: how close it is, which its status
  // says and the page does not keep there, is no news.
  const [reads, drawn] = [page.svc.sent('/api/lab/grade').length, page.views.length];
  await page.poll();
  assert.deepEqual([page.svc.sent('/api/lab/grade').length, page.views.length, accuracies(page)], [reads, drawn, [SAID]]);
  // A read nobody waits for any more finds it moved: it goes with everything read of it.
  const stale = page.svc.hold('/api/lab/node', { answered: false });
  void page.controller.go([], []);
  await stale.reached;
  void page.controller.go([0], []);
  page.svc.stand(60, 'running');
  stale.go();
  await page.settled();
  assert.equal(page.controller.state.accuracy, null);
  saysNothing(page, 'moved on');

  const outside = playing('flop');
  outside.answers['/api/lab/grade'] = () => ({ ok: false, code: 'LAB_SPEC_INVALID', reason: 'flop-hand' });
  const refused = await open(t, { svc: outside, search: `?game=${GAME}&hand=3` });
  await refused.settled();
  await refused.controller.pick('d-3-flop-7', 'minimal', 'flop');
  await refused.settled();
  refused.$('flop-solve').click();
  await refused.settled();
  outside.stand(40);
  const node = outside.hold('/api/lab/node');
  const polled = refused.poll();
  await node.reached;
  saysNothing(refused, 'before its node is read');
  node.go();
  await polled;
  await refused.settled();
  assert.deepEqual([refused.controller.state.mine, Boolean(refused.controller.state.mineRefused), accuracies(refused)], [null, true, [SAID]]);
});

test('it goes in the turn its node goes in, before anything else is heard: a solve found moved, a comparison refused', async (t) => {
  // A read nobody waits for any more finds a turn solve moved. Where it stands now is asked next: until that is heard nothing is said.
  const page = await compared(t, 'turn');
  const stale = page.svc.hold('/api/lab/node', { answered: false });
  void page.controller.go([], []);
  await stale.reached;
  void page.controller.go([0], []);
  page.svc.stand(60, 'running');
  const looked = page.svc.hold(statusRead);
  stale.go();
  await looked.reached;
  assert.deepEqual([page.controller.state.node, page.controller.state.accuracy], [null, null]);
  saysNothing(page, 'found moved');
  looked.go();
  await page.settled();

  // The user goes to the root of a flop before its comparison is answered; the comparison, made later, is refused.
  const svc = playing('flop');
  svc.answers['/api/lab/grade'] = () => ({ ok: false, code: 'LAB_SPEC_INVALID', reason: 'flop-hand' });
  const flop = await open(t, { svc, search: `?game=${GAME}&hand=3` });
  await flop.settled();
  await flop.controller.pick('d-3-flop-7', 'minimal', 'flop');
  await flop.settled();
  flop.$('flop-solve').click();
  await flop.settled();
  svc.stand(40);
  const grade = svc.hold('/api/lab/grade');
  const first = flop.poll();
  await grade.reached;
  void flop.controller.go([], []);
  grade.go();
  await first;
  await flop.settled();
  assert.deepEqual([Boolean(flop.controller.state.node), flop.controller.state.mineRefused, accuracies(flop)], [true, null, [SAID]], 'the root is on screen, and nothing of the comparison');
  // (A look that fails once: the next one is not "nothing new", and what the tab shows is read.)
  svc.refusals['/api/lab/solve'] = { ok: false, code: 'LOCKED' };
  await flop.poll();
  const node = svc.hold('/api/lab/node');
  const again = flop.poll();
  await node.reached;
  assert.deepEqual([Boolean(flop.controller.state.mineRefused), flop.controller.state.node, flop.controller.state.accuracy], [true, null, null]);
  saysNothing(flop, 'the comparison is refused');
  node.go();
  await again;
  await flop.settled();
  assert.deepEqual(accuracies(flop), [SAID]);
});

test('a flop solve for the prizes that is told to go on says nothing of how close it was, though its answer does', async (t) => {
  const page = await compared(t, 'flop');
  const base = page.svc.answers['/api/lab/solve'];
  page.svc.answers['/api/lab/solve'] = (body, query) => { if (body !== undefined) page.svc.stand(60, 'running'); return body === undefined ? base(body, query) : { ok: true, solve: page.svc.solve }; };
  await page.controller.more();
  await page.settled();
  assert.deepEqual([page.controller.state.solve.state, page.controller.state.solve.exploitabilityShare], ['running', null]);
  assert.match(page.line(), /^푸는 중 · 반복 60\/300 · 정확도는 결과와 함께 보입니다/);
  saysNothing(page, 'going on');
  assert.ok(page.svc.sent('/api/lab/solve').some(({ body }) => body === undefined) && statusRead('/api/lab/solve', undefined));
});
