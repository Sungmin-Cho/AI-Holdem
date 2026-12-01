// The solver lab page without a browser: its words and view models (lab-format.js) and its state machine
// (createLabController in lab.js) against a scripted study service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAB_HONESTY_KO, LAB_NOTHING_SOLVED_KO, retryable, actionLabel, actionRows, actionSlots, cellBackground, decisionRow, gradeView, hidesContent, historyLine, labError, matrixModel,
  parseBoard, readLabEntry, reasonText, serviceLost, sessionSummary, solveLine, spotLines, stepLabel } from '../server/drill-public/lab-format.js';
import { createLabController } from '../server/drill-public/lab.js';

const NODE = { kind: 'decision', street: 'river', player: 1, pot: 12, toCall: 4, commit: [4, 0], board: ['Ks', '9d', '4c', '7h', '2s'], reached: true, lineShare: 0.4,
  actions: [{ kind: 'fold', to: null, supported: true }, { kind: 'call', to: 4, supported: true }, { kind: 'raise', to: 14, supported: true }, { kind: 'allin', to: 60, supported: false }],
  overall: [0.5, 0.4, 0.099, 0.001],
  classes: [{ cls: 'AKs', combos: 3, share: 0.6, freq: [0, 0.75, 0.25, 0], ev: [0, 3.2, 3.4, null] }, { cls: '72o', combos: 0.2, share: 0.0006, freq: [1, 0, 0, 0], ev: [0, -4, -9, null] }],
  opponent: [{ cls: 'QQ', share: 0.7 }, { cls: 'AKs', share: 0.3 }] };

test('actions read as what the player does, in big blinds', () => {
  assert.deepEqual(NODE.actions.map((action) => actionLabel(action, NODE)), ['폴드', '콜 4', '레이즈 14까지', '올인 60']);
  const lead = { ...NODE, player: 0, toCall: 0, commit: [0, 0], actions: [{ kind: 'check', to: null }, { kind: 'bet', to: 3.3 }, { kind: 'bet', to: 7.5 }, { kind: 'bet', to: 12.5 }, { kind: 'bet', to: 20 }] };
  assert.deepEqual(lead.actions.map((action) => actionLabel(action, lead)), ['체크', '벳 3.3', '벳 7.5', '벳 12.5', '벳 20']);
  assert.deepEqual(actionSlots(lead.actions), ['passive', 'size-1', 'size-2', 'size-3', 'size-3']);
  assert.deepEqual(actionSlots(NODE.actions), ['fold', 'passive', 'size-1', 'allin']);
  // A bet after chips already went in shows the chips added, a raise the total it raises to.
  assert.equal(actionLabel({ kind: 'bet', to: 9 }, { commit: [4, 4], player: 0, toCall: 0 }), '벳 5');
  // The tree counts chips from the start of the spot; a table counts a raise from the start of its street. After a
  // turn bet of 5 and a call, the river starts with 5 in from each: a river raise to 39 in the tree is a raise to 34
  // on the table, and the all-in of a 100 stack is 95.
  const river = { commit: [15, 5], player: 1, toCall: 10, base: 5 };
  assert.deepEqual([{ kind: 'fold', to: null }, { kind: 'call', to: 15 }, { kind: 'raise', to: 39 }, { kind: 'allin', to: 100 }].map((action) => actionLabel(action, river)),
    ['폴드', '콜 10', '레이즈 34까지', '올인 95']);
  assert.equal(actionLabel({ kind: 'bet', to: 9 }, { commit: [5, 5], player: 0, toCall: 0, base: 5 }), '벳 4');
  assert.equal(historyLine([{ player: 0, kind: 'bet', to: 5 }, { player: 1, kind: 'call', to: 5 }, { deal: '2s' }, { player: 0, kind: 'bet', to: 9 }, { player: 1, kind: 'raise', to: 39 }, { player: 0, kind: 'allin', to: 100 }], ['BB', 'BTN']),
    'BB 벳 5 → BTN 콜 5 → 2s 딜 → BB 벳 4 → BTN 레이즈 34까지 → BB 올인 95');
  assert.deepEqual([stepLabel({ kind: 'check' }), stepLabel({ kind: 'bet', to: 6.66 }), stepLabel({ kind: 'allin', to: 54.3333 })], ['체크', '벳 6.66까지', '올인 54.33까지']);
});

test('the matrix has a cell for each of the 169 classes, with shares, a weight and a label that needs no colour', () => {
  const model = matrixModel(NODE);
  assert.equal(model.cells.length, 169);
  const cell = (cls) => model.cells.find((entry) => entry.cls === cls);
  assert.deepEqual([cell('AA').row, cell('AA').col, cell('AKs').row, cell('AKs').col, cell('AKo').row, cell('AKo').col], [0, 0, 0, 1, 1, 0]);
  assert.equal(cell('AKs').present, true);
  assert.deepEqual(cell('AKs').segments, [{ slot: 'passive', share: 0.75 }, { slot: 'size-1', share: 0.25 }]);
  assert.equal(cell('AKs').label, 'AKs: 콜 4 75%, 레이즈 14까지 25%');
  assert.equal(cell('AKs').weight, 1);
  assert.ok(cell('72o').weight > 0.25 && cell('72o').weight < 0.3, 'a rare class is faint but visible');
  assert.deepEqual([cell('QQ').present, cell('QQ').label], [false, 'QQ: 이 자리에 없음']);
  assert.equal(cellBackground(cell('AKs').segments), 'linear-gradient(to right, var(--lab-passive) 0.0% 75.0%, var(--lab-size-1) 75.0% 100.0%)');
  assert.equal(cellBackground([]), '');
  const opponent = matrixModel(NODE, 'opponent');
  const queens = opponent.cells.find((entry) => entry.cls === 'QQ');
  assert.deepEqual([queens.present, queens.label, queens.segments.length], [true, 'QQ: 상대 레인지의 70.0%', 0]);
  assert.equal(opponent.cells.filter((entry) => entry.present).length, 2);
});

test('the legend lists every action with its frequency and says when one has no value', () => {
  const rows = actionRows(NODE);
  assert.deepEqual(rows.map((row) => [row.label, row.slot, row.share, row.supported]), [['폴드', 'fold', 0.5, true], ['콜 4', 'passive', 0.4, true], ['레이즈 14까지', 'size-1', 0.099, true], ['올인 60', 'allin', 0.001, false]]);
  assert.equal(rows[3].note, '모델이 거의 쓰지 않음 · 값 없음');
  assert.equal(actionRows({ ...NODE, overall: null })[0].share, null);
});

test('a solve is described by where it stands and how far it is from equilibrium, never as a verdict', () => {
  assert.equal(solveLine({ state: 'running', running: true, iteration: 40, target: 120, exploitabilityShare: 0.021 }), '푸는 중 · 반복 40/120 · 균형까지 팟의 2.10%');
  assert.equal(solveLine({ state: 'running', running: true, iteration: 0, target: 120, exploitabilityShare: null }), '푸는 중 · 반복 0/120 · 측정 전');
  assert.equal(solveLine({ state: 'done', running: false, iteration: 60, stopped: 'goal', exploitabilityShare: 0.0027, converged: true }), '목표 도달 · 반복 60 · 균형까지 팟의 0.27%');
  assert.equal(solveLine({ state: 'done', running: false, iteration: 9, stopped: 'stopped', exploitabilityShare: 0.08, converged: false }), '중지함 · 반복 9 · 균형까지 팟의 8.00% · 덜 풀림');
  assert.equal(solveLine({ state: 'done', running: false, iteration: 300, stopped: 'deadline', exploitabilityShare: 0.004, converged: true }), '시간 한도 · 반복 300 · 균형까지 팟의 0.40%');
  assert.equal(solveLine({ state: 'failed' }), '풀이가 실패했습니다.');
  assert.equal(solveLine(null), '');
});

const graded = (over = {}) => ({ node: { ...NODE, hand: { cards: ['Ah', 'Kh'], reached: true, reach: 1, freq: [0, 0.75, 0.25, 0], ev: [0, 3.2, 3.4, null] } }, action: 1, comparable: true, reason: null, outside: false,
  best: 3.4, bestAction: 2, alternatives: 3, gap: 0.2, gapShare: 0.0167, band: 'clear', frequency: 0.75, ...over });

test('a graded action: what was compared, the gap, the model\'s frequency, and the caveats that apply to this answer', () => {
  const view = gradeView(graded(), { own: '내 선택' });
  assert.equal(view.title, '내 선택: 콜 4');
  assert.deepEqual([view.comparable, view.band, view.bandText], [true, 'clear', '차이 있음']);
  assert.deepEqual(view.lines, ['이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.2BB(팟의 1.7%).', '모델이 이 패로 고른 행동을 쓰는 빈도: 75%.']);
  assert.deepEqual(view.rows.map((row) => [row.label, row.evText, row.freq, row.chosen, row.best]),
    [['폴드', '+0.00BB', 0, false, false], ['콜 4', '+3.20BB', 0.75, true, false], ['레이즈 14까지', '+3.40BB', 0.25, false, true], ['올인 60', '값 없음', 0, false, false]]);
  assert.deepEqual(view.notes, ['차이는 두 사람 모두 이 풀이의 평균 전략으로 이후를 플레이한다고 볼 때의 행동 간 차이입니다. 오차 한계가 아닙니다.']);
  assert.equal(gradeView(graded({ gap: 0, gapShare: 0, band: 'close', action: 2 })).lines[0], '이 패에서 값이 가장 높은 행동을 골랐습니다.');
  // No band: the solve is unfinished, the hand is a hypothetical, or there is nothing else to compare with.
  const unfinished = gradeView(graded({ band: null }));
  assert.deepEqual([unfinished.bandText, unfinished.notes[0]], [null, '풀이가 덜 풀려 차이의 크기를 구간으로 나누지 않았습니다(수치만 참고).']);
  const outside = gradeView(graded({ band: null, outside: true, frequency: null, node: { ...NODE, hand: { cards: ['7c', '2d'], outside: true, reached: true, reach: 0, freq: null, ev: [0, -1, -3, null] } } }));
  assert.match(outside.notes[0], /추정 레인지에 없습니다/);
  assert.equal(outside.notes.length, 1, 'one explanation of what the gap is: not "both follow the average" as well');
  assert.doesNotMatch(outside.notes[0], /두 사람 모두/);
  assert.equal(outside.lines.length, 1, 'no model frequency for a hand the model does not hold');
  assert.equal(outside.rows[1].freq, null);
  assert.equal(gradeView(graded({ alternatives: 1, gap: 0, gapShare: 0, band: null })).lines[0], '이 자리에서 값이 있는 행동이 이것뿐이라 견줄 다른 행동이 없습니다.');
  for (const [reason, word] of [['line-not-reached', '거의 나오지'], ['hand-not-possible', '가질 수 없는'], ['action-not-supported', '거의 쓰지 않아']]) {
    const view2 = gradeView({ node: NODE, action: 3, comparable: false, reason, outside: false });
    assert.deepEqual([view2.comparable, view2.band, view2.rows.length], [false, null, 0]);
    assert.ok(view2.lines[0].includes(word), reason);
  }
});

test('a training session is summed over the answers that could be compared', () => {
  assert.equal(sessionSummary([]), '문제 0개 · 견줄 수 있었던 답 0개');
  assert.equal(sessionSummary([{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: false, converged: true, gapShare: 0 }, { comparable: true, converged: true, gapShare: 0.04 }]),
    '문제 3개 · 견줄 수 있었던 답 2개 · 그 답들의 평균 차이 팟의 3.0%');
  // A gap on a solve that had not converged is not averaged with the others, however large it is.
  assert.equal(sessionSummary([{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: true, converged: false, gapShare: 0.25 }]),
    '문제 2개 · 견줄 수 있었던 답 1개 · 그 답들의 평균 차이 팟의 2.0% · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
  assert.equal(sessionSummary([{ comparable: true, converged: false, gapShare: 0.25 }]), '문제 1개 · 견줄 수 있었던 답 0개 · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
});

test('spots, lines, reasons and errors have words; unknown codes fall back to a neutral sentence', () => {
  const spec = { street: 'turn', pot: 9.1, stack: 95.7 };
  const context = { origin: 'replay', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], tree: 'light', openBb: 3.5, threeBetBb: null, ranges: { projection: ['depth', 'open-size'], depthBb: 60 } };
  assert.deepEqual(spotLines(spec, context), ['6인 · 싱글 레이즈 팟 · BB(먼저 행동) 대 BTN · 턴', '시작 팟 9.1BB · 남은 스택 95.7BB · 가벼움 · 벳 50%, 레이즈 1회',
    '레인지: 기준표 v3 + 공개 행동 휴리스틱(보정되지 않은 추정) · 스택 깊이 60BB는 기준표 범위(80~150BB) 밖이라 투영입니다 · 오픈 3.5BB는 기준표 크기(2~3BB) 밖이라 투영입니다']);
  const preset = spotLines({ street: 'river', pot: 5.5, stack: 97.5 }, { origin: 'preset', seated: 6, potType: '3bp', positions: ['CO', 'BTN'], tree: 'standard', lines: [{ street: 'flop', line: 'bet33-call' }, { street: 'turn', line: 'xx' }], ranges: { projection: [] } });
  assert.equal(preset[2], '이전 라인: 플랍 벳 33% - 콜, 턴 체크-체크');
  assert.equal(historyLine([{ player: 0, kind: 'check', to: null }, { player: 1, kind: 'bet', to: 3 }, { player: 0, kind: 'raise', to: 10 }, { player: 1, kind: 'call', to: 10 }, { deal: '7h' }, { player: 0, kind: 'allin', to: 60 }], ['BB', 'BTN']),
    'BB 체크 → BTN 벳 3 → BB 레이즈 10까지 → BTN 콜 7 → 7h 딜 → BB 올인 50');
  for (const reason of ['street', 'forced', 'multiway', 'all-in', 'no-preflop-range', 'action', 'limit', 'legacy', 'evidence']) assert.ok(reasonText(reason).length > 8, reason);
  assert.equal(reasonText('something-new'), reasonText('evidence'));
  for (const code of ['LAB_SPEC_INVALID', 'LAB_RANGE_EMPTY', 'LAB_TOO_LARGE', 'LAB_BUSY', 'LAB_NOT_FOUND', 'LAB_NOT_READY', 'LAB_STALE', 'LAB_OCCUPIED', 'LAB_FAILED', 'LAB_RECORD_FAILED', 'GRID_LOCKED', 'STUDY_BUSY', 'LOCKED',
    'USAGE', 'NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'CONNECTION', 'REPLAY_NOT_FOUND']) assert.notEqual(labError(code), labError('SOMETHING_ELSE'), code);
  assert.deepEqual(['GRID_LOCKED', 'STUDY_BUSY', 'LAB_BUSY'].map(hidesContent), [true, true, false]);
  assert.deepEqual(['CONNECTION', 'UNAUTHORIZED', 'LAB_NOT_FOUND'].map(serviceLost), [true, true, false]);
  assert.deepEqual(['LOCKED', 'LAB_BUSY', 'LAB_RECORD_FAILED', 'LAB_NO_QUESTION', 'LAB_STALE', 'GRID_LOCKED'].map(retryable), [true, true, true, true, false, false]);
  assert.notEqual(labError('LAB_NO_QUESTION'), labError('SOMETHING_ELSE'));
  // A bet beyond what the shorter stack can call: the all-in of the model, with what was recorded beside it.
  assert.equal(stepLabel({ kind: 'allin', to: 27.5, raw: 40 }), '올인 27.5까지(기록 40)');
  assert.match(LAB_HONESTY_KO, /GTO 정답·실제 수익·실력을 증명하지 않으며/);
  assert.deepEqual(decisionRow({ decisionId: 'd', street: 'turn', action: 'raise', amount: 333, eligible: true, reason: null }, 50), { decisionId: 'd', eligible: true, text: '턴 · 벳/레이즈 6.66BB까지', reason: null });
  assert.equal(decisionRow({ decisionId: 'd', street: 'river', action: 'call', amount: 40, eligible: false, reason: 'multiway' }, null).text, '리버 · 콜 40칩');
  assert.equal(decisionRow({ decisionId: 'd', street: 'flop', action: 'check', amount: 0, eligible: false, reason: 'street' }, 50).reason, reasonText('street'));
});

test('a board is typed as cards; the address keeps the token in the fragment and may name a played hand', () => {
  assert.deepEqual(parseBoard(' ks 9D,4c  7h ', 4), ['Ks', '9d', '4c', '7h']);
  for (const [text, count] of [['Ks 9d 4c', 4], ['Ks Ks 4c 7h', 4], ['Ks 9d 4c 1h', 4], ['', 4], [null, 5], ['Ks 9d 4c 7h 2s 3s', 5]]) assert.equal(parseBoard(text, count), null, String(text));
  const game = '5ff87004-4756-48be-8df1-860bc0d9b2be';
  const entry = readLabEntry({ href: `http://127.0.0.1:5000/lab.html?game=${game}&hand=12&token=old#token=abc` });
  assert.deepEqual([entry.token, entry.game, entry.hand], ['abc', game, 12]);
  assert.equal(entry.cleanUrl, `http://127.0.0.1:5000/lab.html?game=${game}&hand=12#token=abc`);
  assert.deepEqual([entry.studyUrl, entry.replayUrl], ['/drill.html#token=abc', '/replay.html#token=abc']);
  const plain = readLabEntry({ href: 'http://127.0.0.1:5000/lab.html?game=x&hand=0#token=t' });
  assert.deepEqual([plain.game, plain.hand], [null, null]);
  assert.equal(readLabEntry({ href: 'http://127.0.0.1:5000/lab.html?token=q' }).token, '', 'a token in the query (it went to the server with the request) is not taken');
  assert.equal(readLabEntry({ href: 'http://127.0.0.1:5000/lab.html?token=q' }).cleanUrl, 'http://127.0.0.1:5000/lab.html');
  assert.equal(readLabEntry({ href: 'http://127.0.0.1:5000/lab.html' }).token, '');
});

// ---- the controller ----------------------------------------------------------------------------------------------
// A scripted service: every request is recorded and answered from a table, and timers run when the test says so.
function harness(routes) {
  const requests = [];
  const timers = [];
  const states = [];
  const api = async (path, options = {}) => {
    requests.push({ path, ...options });
    const route = path.split('?')[0];
    const answer = routes[route];
    if (answer === undefined) return { ok: false, code: 'NOT_FOUND' };
    const value = typeof answer === 'function' ? await answer(options.body, path) : answer;
    if (value instanceof Error) throw value;
    return value;
  };
  let nextTimer = 0;
  const controller = createLabController({ api, onState: (state) => states.push(structuredClone({ ...state, presets: undefined, retry: Boolean(state.retry), retryContent: Boolean(state.retryContent) })),
    setTimer: (fn) => { nextTimer += 1; timers.push([nextTimer, fn]); return nextTimer; }, clearTimer: (id) => { const at = timers.findIndex(([timer]) => timer === id); if (at >= 0) timers.splice(at, 1); } });
  // Runs the oldest timer that was not cleared.
  const tick = async () => { const next = timers.shift(); if (next) await next[1](); };
  return { controller, requests, states, tick, timers };
}
const SPOT = { ok: true, spotId: 's'.repeat(24), spec: { street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 5.5, stack: 97.5 }, context: { origin: 'preset', positions: ['BB', 'BTN'] } };
const running = { solveId: 'a'.repeat(24), spotId: 's'.repeat(24), state: 'running', iteration: 0, revision: 0, target: 300, running: true };
const done = { ...running, state: 'done', iteration: 60, revision: 60, running: false, stopped: 'goal', exploitabilityShare: 0.002, converged: true };
const ROOT = { ...NODE, player: 0, toCall: 0, commit: [0, 0], actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 3, supported: true }] };

test('a spot is made, solved, and its root shown; a path is walked forward and back with the solve\'s revision', async () => {
  const h = harness({ '/api/lab/presets': { ok: true, seated: [6], limits: { maxIterations: 1000 } }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : { ok: true, solve: running }),
    '/api/lab/node': (body) => ({ ok: true, node: { ...ROOT, board: [...ROOT.board], tag: body.path.join('/') }, solve: done }) });
  await h.controller.start();
  await h.controller.build({ seated: 6, street: 'river' });
  assert.equal(h.controller.state.solve.state, 'running');
  assert.deepEqual(h.requests.map((request) => request.path), ['/api/lab/presets', '/api/lab/spot', '/api/lab/solve']);
  assert.deepEqual(h.requests[2].body, { spotId: SPOT.spotId }, 'the first solve of a page replaces nothing');
  await h.tick();
  assert.equal(h.controller.state.solve.state, 'done');
  assert.deepEqual(h.requests.at(-1).body, { solveId: done.solveId, revision: 60, path: [] });
  assert.equal(h.controller.state.node.tag, '');
  await h.controller.descend(1);
  assert.deepEqual([h.controller.state.path, h.controller.state.steps, h.controller.state.node.tag], [[1], ['벳 3'], '1']);
  await h.controller.dealCard('7h');
  assert.deepEqual(h.controller.state.steps, ['벳 3', '7h 딜']);
  await h.controller.select('AKs');
  assert.deepEqual([h.controller.state.detail, h.requests.at(-1).body.detail], ['AKs', 'AKs']);
  await h.controller.select('AKs');
  assert.equal(h.controller.state.detail, null, 'the same class again closes it');
  await h.controller.back(1);
  assert.deepEqual(h.controller.state.path, [1]);
  h.controller.setView('opponent');
  assert.equal(h.controller.state.view, 'opponent');
  // A second spot from the same page names the solve it started, so the service lets it take its place.
  await h.controller.build({ seated: 6, street: 'river' });
  assert.deepEqual(h.requests.at(-1).body, { spotId: SPOT.spotId, replace: done.solveId });
});

test('a measurement run takes the content off the screen, and a late answer does not bring it back', async () => {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/node': (body) => (body.path.length ? held.then(() => ({ ok: true, node: ROOT, solve: done })) : { ok: true, node: ROOT, solve: done }), '/api/lab/gate': { ok: true, locked: true, code: 'GRID_LOCKED' } });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.ok(h.controller.state.node);
  const late = h.controller.descend(1);
  await h.controller.checkGate();
  assert.deepEqual([h.controller.state.locked, h.controller.state.error, h.controller.state.spot, h.controller.state.node, h.controller.state.solve], [true, 'GRID_LOCKED', null, null, null]);
  release();
  await late;
  assert.equal(h.controller.state.node, null, 'the answer that was on its way is dropped');
  assert.equal(h.controller.state.locked, true);
  // The same happens when a content request itself is refused.
  const h2 = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': { ok: false, code: 'STUDY_BUSY' } });
  await h2.controller.start();
  await h2.controller.build({});
  assert.deepEqual([h2.controller.state.locked, h2.controller.state.error], [true, 'STUDY_BUSY']);
  // A gate that says nothing is wrong, or that the lock is merely busy, changes nothing.
  const h3 = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': { ok: true, solve: running }, '/api/lab/gate': { ok: true, locked: false, retry: true } });
  await h3.controller.start();
  await h3.controller.build({});
  await h3.controller.checkGate();
  assert.deepEqual([h3.controller.state.locked, h3.controller.state.spot !== null], [false, true]);
});

test('another tab\'s solve is not replaced until the user says so', async () => {
  let asked = 0;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT,
    '/api/lab/solve': (body) => { asked += 1; return body?.replace ? { ok: true, solve: running } : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: 'b'.repeat(24), state: 'done' } }; } });
  await h.controller.start();
  await h.controller.build({});
  assert.deepEqual([h.controller.state.occupied?.solveId, h.controller.state.solve, h.controller.state.error], ['b'.repeat(24), null, null]);
  assert.equal(asked, 1);
  await h.controller.solve({ replace: h.controller.state.occupied.solveId });
  assert.deepEqual(h.requests.at(-1).body, { spotId: SPOT.spotId, replace: 'b'.repeat(24) });
  assert.deepEqual([h.controller.state.occupied, h.controller.state.solve.state], [null, 'running']);
});

test('the trainer deals one decision, grades it once against the revision it came from, and keeps a session summary', async () => {
  const question = { side: 1, hand: ['Ah', 'Kh'], path: [0], history: [{ player: 0, kind: 'check', to: null }], node: { ...NODE, actions: NODE.actions.map(({ kind, to }) => ({ kind, to })) } };
  let grades = 0;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/deal': { ok: true, question, solve: done }, '/api/lab/grade': (body) => { grades += 1; return { ok: true, grade: graded({ action: body.action }), solve: done }; } });
  await h.controller.start();
  h.controller.setMode('trainer');
  h.controller.setSide(1);
  await h.controller.build({});
  await h.tick();
  assert.deepEqual(h.requests.at(-1), { path: '/api/lab/deal', method: 'POST', body: { solveId: done.solveId, revision: 60, side: 1 } });
  assert.deepEqual(h.controller.state.question, { ...question, solveId: done.solveId, revision: 60 }, 'a question remembers the solve and the revision it was dealt from');
  await h.controller.answer(1);
  assert.deepEqual(h.requests.at(-1).body, { solveId: done.solveId, revision: 60, path: [0], side: 1, hand: ['Ah', 'Kh'], action: 1 });
  assert.equal(h.controller.state.feedback.action, 1);
  await h.controller.answer(2);
  assert.equal(grades, 1, 'a question is answered once');
  assert.deepEqual(h.controller.state.results, [{ comparable: true, converged: true, gapShare: 0.0167 }]);
  await h.controller.deal();
  assert.deepEqual([h.controller.state.feedback, h.controller.state.question !== null], [null, true]);
});

test('a solve that moved on is reloaded instead of answering from the old revision', async () => {
  let stale = true;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? { ...done, revision: 120, iteration: 120 } : running }),
    '/api/lab/node': () => { if (stale) { stale = false; return { ok: false, code: 'LAB_STALE' }; } return { ok: true, node: ROOT, solve: { ...done, revision: 120, iteration: 120 } }; } });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.controller.state.error, h.controller.state.node], ['LAB_STALE', null]);
  await h.tick();
  assert.deepEqual([h.controller.state.error, h.controller.state.solve.revision, h.controller.state.node !== null], [null, 120, true]);
  assert.equal(h.requests.at(-1).body.revision, 120);
});

test('a played hand: its decisions are listed, a refused one says why, an eligible one is solved and compared', async () => {
  const hero = { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 6.66 }, path: [0], action: 2 };
  const h = harness({ '/api/lab/presets': { ok: true, limits: {}, replay: true },
    '/api/lab/hand': { ok: true, gameId: 'g', handNo: 3, bigBlind: 50, decisions: [{ decisionId: 'd1', street: 'flop', action: 'check', amount: 0, eligible: false, reason: 'street' }, { decisionId: 'd2', street: 'turn', action: 'raise', amount: 333, eligible: true, reason: null }] },
    '/api/lab/hand-spot': (body) => (body.decisionId === 'd1' ? { ok: true, eligible: false, reason: 'street' } : { ok: true, eligible: true, ...SPOT, hero }),
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }), '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }) });
  await h.controller.start();
  await h.controller.openHand('g', 3);
  assert.deepEqual([h.controller.state.mode, h.controller.state.hand.decisions.length, h.controller.state.hand.bigBlind], ['mine', 2, 50]);
  await h.controller.pick('d1');
  assert.deepEqual([h.controller.state.hand.refused, h.controller.state.spot, h.controller.state.error], ['street', null, null]);
  await h.controller.pick('d2', 'light');
  assert.deepEqual(h.requests.find((request) => request.body?.decisionId === 'd2').body, { gameId: 'g', handNo: 3, decisionId: 'd2', tree: 'light' });
  await h.tick();
  assert.deepEqual(h.requests.at(-1).body, { solveId: done.solveId, revision: 60, path: [0], side: 1, hand: ['As', 'Kd'], action: 2 });
  assert.deepEqual([h.controller.state.mine.action, h.controller.state.path, h.controller.state.steps], [2, [0], ['체크']]);
  assert.ok(h.controller.state.node);
});

test('a lost service, a failed request and a disposed page', async () => {
  const h = harness({ '/api/lab/presets': new Error('network') });
  await h.controller.start();
  assert.deepEqual([h.controller.state.error, h.controller.state.lost], ['CONNECTION', true]);
  const h2 = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: false, code: 'LAB_NOT_FOUND' } : { ok: true, solve: running }) });
  await h2.controller.start();
  await h2.controller.build({});
  await h2.tick();
  assert.deepEqual([h2.controller.state.error, h2.controller.state.solve, h2.controller.state.lost], ['LAB_NOT_FOUND', null, false]);
  assert.ok(h2.controller.state.spot, 'the spot stays on screen: only its solve expired');
  const before = h2.states.length;
  h2.controller.dispose();
  await h2.controller.build({});
  assert.equal(h2.states.length, before, 'a disposed page paints nothing');
});

// ---- answers that come back late, twice or out of order -------------------------------------------------------------
const deferred = () => { let resolve; const promise = new Promise((done2) => { resolve = done2; }); return { promise, resolve }; };
const QUESTION = { side: 1, hand: ['Ah', 'Kh'], path: [0], history: [{ player: 0, kind: 'check', to: null }], node: { ...NODE, actions: NODE.actions.map(({ kind, to }) => ({ kind, to })) } };
const later = { ...done, iteration: 120, revision: 120 };

test('a question is answered against the revision it was dealt from, even after the solve went on', async () => {
  let progress = done;
  let dealt = 0;
  const grades = [];
  const h = harness({ '/api/lab/presets': { ok: true, limits: { maxIterations: 1000 } }, '/api/lab/spot': SPOT,
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? progress : running }),
    '/api/lab/deal': () => { dealt += 1; return { ok: true, question: { ...QUESTION, hand: dealt === 1 ? ['Ah', 'Kh'] : ['Qc', 'Qd'] }, solve: progress }; },
    '/api/lab/grade': (body) => { grades.push(body); return body.revision === progress.revision ? { ok: true, grade: graded({ action: body.action }), solve: progress } : { ok: false, code: 'LAB_STALE' }; } });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  assert.equal(h.controller.state.question.revision, 60);
  // Another tab continued the solve: this page still shows the question from revision 60.
  progress = later;
  await h.controller.answer(1);
  assert.deepEqual([grades.length, grades[0].revision, grades[0].hand], [1, 60, ['Ah', 'Kh']]);
  assert.deepEqual([h.controller.state.error, h.controller.state.question, h.controller.state.feedback, h.controller.state.grading], ['LAB_STALE', null, null, false],
    'the question from the old revision is gone: it cannot be answered against the new one');
  await h.controller.answer(1);
  assert.equal(grades.length, 1, 'nothing to answer until a new question is dealt');
  await h.tick();
  assert.deepEqual([h.controller.state.solve.revision, h.controller.state.question.revision, h.controller.state.question.hand], [120, 120, ['Qc', 'Qd']]);
  await h.controller.answer(2);
  assert.deepEqual([grades.at(-1).revision, grades.at(-1).hand, h.controller.state.results.length], [120, ['Qc', 'Qd'], 1]);
});

test('a deal that comes back after "more" was pressed is dropped, and two clicks are one answer', async () => {
  const slow = deferred();
  let deals = 0;
  let grades = 0;
  const grading = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: { maxIterations: 1000 } }, '/api/lab/spot': SPOT,
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/deal': () => { deals += 1; return deals === 2 ? slow.promise : { ok: true, question: QUESTION, solve: done }; },
    '/api/lab/grade': (body) => { grades += 1; return grading.promise.then(() => ({ ok: true, grade: graded({ action: body.action }), solve: done })); } });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  // Two clicks before the first grade is back: one request, one result.
  const first = h.controller.answer(1);
  const second = h.controller.answer(2);
  assert.equal(h.controller.state.grading, true, 'the choices are off as soon as one is taken');
  grading.resolve();
  await Promise.all([first, second]);
  assert.deepEqual([grades, h.controller.state.results.length, h.controller.state.feedback.action, h.controller.state.grading], [1, 1, 1, false]);
  // The next deal is slow; "more" is pressed meanwhile; the old deal then arrives.
  const dealing = h.controller.deal();
  const continuing = h.controller.more();
  slow.resolve({ ok: true, question: { ...QUESTION, hand: ['2c', '2d'] }, solve: done });
  await Promise.all([dealing, continuing]);
  assert.deepEqual([h.controller.state.question, h.controller.state.solve.state], [null, 'running'], 'the deal of the solve as it stood is not put on screen');
});

test('of two nodes asked for, the one asked for last is shown, whichever answer comes back last', async () => {
  const slowA = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/node': (body) => { const node = { ...ROOT, tag: body.path.join('/') }; return body.path[0] === 0 ? slowA.promise.then(() => ({ ok: true, node, solve: done })) : { ok: true, node, solve: done }; } });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  const a = h.controller.descend(0);
  const b = h.controller.descend(1);
  await b;
  assert.deepEqual([h.controller.state.node.tag, h.controller.state.path, h.controller.state.steps], ['1', [1], ['벳 3']]);
  slowA.resolve();
  await a;
  assert.deepEqual([h.controller.state.node.tag, h.controller.state.path, h.controller.state.steps], ['1', [1], ['벳 3']], 'the earlier answer does not replace the later selection');
  // A mode change drops what was on its way too.
  const slow = deferred();
  const h2 = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/node': (body) => (body.path.length ? slow.promise.then(() => ({ ok: true, node: { ...ROOT, tag: 'late' }, solve: done })) : { ok: true, node: { ...ROOT, tag: 'root' }, solve: done }),
    '/api/lab/deal': { ok: true, question: QUESTION, solve: done } });
  await h2.controller.start();
  await h2.controller.build({});
  await h2.tick();
  const late = h2.controller.descend(1);
  h2.controller.setMode('trainer');
  slow.resolve();
  await late;
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([h2.controller.state.node.tag, h2.controller.state.question !== null], ['root', true], 'the late node is dropped; the place in the tree is kept for the way back');
});

test('a class picked in a trainer answer shows the combos of the answered node, not of the browser\'s', async () => {
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/deal': { ok: true, question: QUESTION, solve: done }, '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }),
    '/api/lab/node': (body) => ({ ok: true, node: { ...NODE, detail: [{ cards: ['As', 'Ks'], reached: true, freq: [0, 1, 0, 0], ev: [0, 3, 3, null], at: body.path.join('/') }] }, solve: done }) });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  await h.controller.selectFeedback('AKs');
  assert.equal(h.requests.at(-1).path, '/api/lab/deal', 'nothing to pick before an answer');
  await h.controller.answer(1);
  await h.controller.selectFeedback('AKs');
  assert.deepEqual(h.requests.at(-1).body, { solveId: done.solveId, revision: 60, path: [0], detail: 'AKs' }, 'the question\'s own path and revision');
  assert.deepEqual([h.controller.state.feedbackDetail, h.controller.state.feedbackRows[0].at, h.controller.state.node], ['AKs', '0', null]);
  await h.controller.selectFeedback('AKs');
  assert.deepEqual([h.controller.state.feedbackDetail, h.controller.state.feedbackRows], [null, null]);
  await h.controller.selectFeedback('AKs');
  await h.controller.deal();
  assert.deepEqual([h.controller.state.feedbackDetail, h.controller.state.feedbackRows], [null, null], 'a new question starts clean');
});

test('an answer on a solve that had not converged is kept out of the mean', async () => {
  const loose = { ...done, converged: false, exploitabilityShare: 0.04, stopped: 'stopped' };
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? loose : running }),
    '/api/lab/deal': { ok: true, question: QUESTION, solve: loose }, '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action, band: null, gap: 3, gapShare: 0.25 }), solve: loose }) });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  await h.controller.answer(1);
  assert.deepEqual(h.controller.state.results, [{ comparable: true, converged: false, gapShare: 0.25 }]);
  assert.equal(sessionSummary(h.controller.state.results), '문제 1개 · 견줄 수 있었던 답 0개 · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
});

test('a solve stopped before its first iteration asks for nothing and can be continued', async () => {
  const empty = { ...running, state: 'done', running: false, stopped: 'stopped', iteration: 0, revision: 0, exploitabilityShare: null, converged: false };
  const h = harness({ '/api/lab/presets': { ok: true, limits: { maxIterations: 1000 } }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? empty : running }) });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.controller.state.solve.iteration, h.controller.state.notice, h.controller.state.error], [0, LAB_NOTHING_SOLVED_KO, null]);
  assert.equal(h.requests.some((request) => /node|deal|grade/.test(request.path)), false, 'no content is asked of a solve that has none');
  await h.controller.go([], []);
  h.controller.setMode('trainer');
  assert.equal(h.requests.some((request) => /node|deal|grade/.test(request.path)), false);
  await h.controller.more();
  assert.deepEqual(h.requests.at(-1).body, { spotId: SPOT.spotId, replace: empty.solveId }, 'it goes on to the default target');
});

test('a request the service was too busy for can be made again', async () => {
  let busy = true;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/node': () => (busy ? { ok: false, code: 'LOCKED' } : { ok: true, node: ROOT, solve: done }) });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.controller.state.error, typeof h.controller.state.retryContent, h.controller.state.node, h.timers.length], ['LOCKED', 'function', null, 0],
    'the poll is over: the retry is the only way on');
  busy = false;
  h.controller.retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([h.controller.state.error, h.controller.state.retryContent, h.controller.state.node !== null], [null, null, true]);
  h.controller.retry();
  assert.equal(h.requests.filter((request) => request.path === '/api/lab/node').length, 2, 'nothing to retry any more');
});

// ---- the solve itself: started, polled and replaced whatever the tabs do ---------------------------------------------
const SPOT_B = { ...SPOT, spotId: 't'.repeat(24), spec: { ...SPOT.spec, board: ['Qs', '8d', '3c', '7h', '2s'] } };

test('a tab change while the solve is being started does not lose the solve or its poll', async () => {
  const start = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT,
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : start.promise), '/api/lab/deal': { ok: true, question: QUESTION, solve: done } });
  await h.controller.start();
  const building = h.controller.build({});
  await new Promise((resolve) => setImmediate(resolve));
  h.controller.setMode('trainer');
  start.resolve({ ok: true, solve: running });
  await building;
  assert.deepEqual([h.controller.state.solve?.state, h.timers.length], ['running', 1], 'the start was taken and its poll is scheduled');
  await h.tick();
  assert.deepEqual([h.controller.state.solve.state, h.controller.state.question !== null, h.controller.state.mode], ['done', true, 'trainer'], 'what is shown when it finishes follows the tab');
});

test('a solve of another spot is never shown under the spot on screen, and a start that was refused can be made again', async () => {
  let spots = 0;
  let busy = true;
  const asked = [];
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : SPOT_B; },
    '/api/lab/solve': (body, path) => {
      if (path.includes('?')) return { ok: true, solve: path.includes(done.solveId) ? done : { ...done, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } };
      asked.push(body);
      if (body.spotId === SPOT_B.spotId && busy) return { ok: false, code: 'LAB_BUSY' };
      return { ok: true, solve: body.spotId === SPOT_B.spotId ? { ...running, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } : running };
    },
    '/api/lab/node': { ok: true, node: ROOT, solve: done },
    '/api/lab/deal': (body) => ({ ok: true, question: QUESTION, solve: body.solveId === done.solveId ? done : { ...done, solveId: body.solveId, spotId: SPOT_B.spotId } }) });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.ok(h.controller.state.node, 'spot A is solved and shown');
  // Spot B is made; its solve cannot be started just now. Solve A is still alive on the service.
  await h.controller.build({});
  assert.deepEqual([h.controller.state.spot.spotId, h.controller.state.solve, h.controller.state.error, typeof h.controller.state.retry], [SPOT_B.spotId, null, 'LAB_BUSY', 'function']);
  assert.deepEqual(asked.at(-1), { spotId: SPOT_B.spotId, replace: done.solveId }, 'it named the solve this page started');
  const before = h.requests.length;
  h.controller.setMode('trainer');
  await h.controller.deal();
  await h.controller.go([], []);
  assert.equal(h.requests.length, before, 'no question and no node of solve A under spot B');
  busy = false;
  h.controller.retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([h.controller.state.solve.spotId, h.controller.state.solve.solveId, h.controller.state.error], [SPOT_B.spotId, 'b'.repeat(24), null]);
  await h.tick();
  assert.equal(h.controller.state.question.solveId, 'b'.repeat(24));
});

test('one failed progress request does not end the watch; a solve that is gone does', async () => {
  let polls = 0;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT,
    '/api/lab/solve': (body, path) => { if (!path.includes('?')) return { ok: true, solve: running }; polls += 1; return polls === 1 ? new Error('network') : polls === 2 ? { ok: false, code: 'LOCKED' } : { ok: true, solve: done }; },
    '/api/lab/node': { ok: true, node: ROOT, solve: done } });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.controller.state.error, h.controller.state.lost, h.controller.state.solve.state, h.timers.length], ['CONNECTION', false, 'running', 1], 'still watching');
  await h.tick();
  assert.deepEqual([h.controller.state.error, h.timers.length], ['LOCKED', 1]);
  await h.tick();
  assert.deepEqual([h.controller.state.error, h.controller.state.solve.state, h.controller.state.node !== null], [null, 'done', true]);
  // After five in a row the page stops asking by itself and offers to look again; the solve is not written off.
  let down = true;
  const h2 = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/node': { ok: true, node: ROOT, solve: done },
    '/api/lab/solve': (body, path) => (path.includes('?') ? (down ? new Error('network') : { ok: true, solve: done }) : { ok: true, solve: running }) });
  await h2.controller.start();
  await h2.controller.build({});
  for (let k = 0; k < 4; k += 1) { await h2.tick(); assert.deepEqual([h2.controller.state.lost, h2.timers.length, h2.controller.state.retry], [false, 1, null], `failure ${k + 1}`); }
  await h2.tick();
  assert.deepEqual([h2.controller.state.error, h2.controller.state.solve.state, typeof h2.controller.state.retry, h2.timers.length, h2.controller.state.busy], ['CONNECTION', 'running', 'function', 0, false]);
  down = false;
  h2.controller.retry();
  assert.equal(h2.timers.length, 1, 'looking again');
  await h2.tick();
  assert.deepEqual([h2.controller.state.error, h2.controller.state.solve.state, h2.controller.state.node !== null, h2.controller.state.retry], [null, 'done', true, null]);
});

test('the question on screen is over once the next one is asked for: no second answer, and a late grade blocks nothing', async () => {
  const nextDeal = deferred();
  const lateGrade = deferred();
  let deals = 0;
  let grades = 0;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/deal': () => { deals += 1; return deals === 1 ? { ok: true, question: QUESTION, solve: done } : nextDeal.promise; },
    '/api/lab/grade': (body) => { grades += 1; return grades === 2 ? lateGrade.promise.then(() => ({ ok: true, grade: graded({ action: body.action }), solve: done })) : { ok: true, grade: graded({ action: body.action }), solve: done }; } });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  await h.controller.answer(1);
  assert.equal(h.controller.state.results.length, 1);
  const dealing = h.controller.deal();
  assert.deepEqual([h.controller.state.question, h.controller.state.feedback], [null, null], 'the old question left the screen with the request');
  // The seat selector redraws the page while the deal is on its way: there is nothing to answer.
  h.controller.setSide(0);
  await h.controller.answer(1);
  assert.equal(grades, 1, 'the first question cannot be answered again');
  nextDeal.resolve({ ok: true, question: { ...QUESTION, hand: ['Qc', 'Qd'] }, solve: done });
  await dealing;
  assert.deepEqual([h.controller.state.question.hand, h.controller.state.grading], [['Qc', 'Qd'], false]);
  // A grade that is slow, and a new deal that overtakes it: the next question is not left disabled.
  const answering = h.controller.answer(2);
  assert.equal(h.controller.state.grading, true);
  deals = 0;
  await h.controller.deal();
  assert.deepEqual([h.controller.state.grading, h.controller.state.question !== null], [false, true]);
  lateGrade.resolve();
  await answering;
  assert.deepEqual([h.controller.state.feedback, h.controller.state.grading, h.controller.state.results.length], [null, false, 1], 'the late grade is dropped and counts for nothing');
  await h.controller.answer(0);
  assert.deepEqual([h.controller.state.feedback.action, h.controller.state.results.length], [0, 2]);
});

test('of two classes picked in a trainer answer, the one picked last is shown', async () => {
  const slow = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/deal': { ok: true, question: QUESTION, solve: done }, '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }),
    '/api/lab/node': (body) => { const answer = { ok: true, node: { ...NODE, detail: [{ cls: body.detail }] }, solve: done }; return body.detail === 'AA' ? slow.promise.then(() => answer) : answer; } });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  await h.controller.answer(1);
  const first = h.controller.selectFeedback('AA');
  await h.controller.selectFeedback('KK');
  slow.resolve();
  await first;
  assert.deepEqual([h.controller.state.feedbackDetail, h.controller.state.feedbackRows[0].cls], ['KK', 'KK']);
  // The last click wins when it closes a class, too: an answer still on its way opens nothing.
  const again = h.controller.selectFeedback('QQ');
  await h.controller.selectFeedback('KK');
  await again;
  assert.deepEqual([h.controller.state.feedbackDetail, h.controller.state.feedbackRows], [null, null]);
});

test('a sampler that came up empty is asked again by the user, not in a loop; a busy service at spot creation can be retried', async () => {
  let empty = true;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
    '/api/lab/deal': () => (empty ? { ok: false, code: 'LAB_NO_QUESTION' } : { ok: true, question: QUESTION, solve: done }) });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.controller.state.error, typeof h.controller.state.retryContent, h.timers.length], ['LAB_NO_QUESTION', 'function', 0], 'no poll, no automatic deal');
  empty = false;
  h.controller.retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([h.controller.state.error, h.controller.state.question !== null], [null, true]);
  // The drill lock was busy for the whole of a spot request.
  let locked = true;
  const h2 = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': () => (locked ? { ok: false, code: 'LOCKED' } : SPOT), '/api/lab/solve': { ok: true, solve: running },
    '/api/lab/hand': { ok: true, gameId: 'g', handNo: 3, bigBlind: 50, decisions: [] }, '/api/lab/hand-spot': () => (locked ? { ok: false, code: 'LOCKED' } : { ok: true, eligible: false, reason: 'street' }) });
  await h2.controller.start();
  await h2.controller.build({ seated: 6 });
  assert.deepEqual([h2.controller.state.error, typeof h2.controller.state.retry, h2.controller.state.busy, h2.controller.state.spot], ['LOCKED', 'function', false, null]);
  locked = false;
  h2.controller.retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([h2.controller.state.error, h2.controller.state.spot?.spotId, h2.requests.filter((request) => request.path === '/api/lab/spot').map((request) => request.body)], [null, SPOT.spotId, [{ seated: 6 }, { seated: 6 }]]);
  locked = true;
  await h2.controller.openHand('g', 3);
  await h2.controller.pick('d2', 'light');
  assert.deepEqual([h2.controller.state.error, typeof h2.controller.state.retry], ['LOCKED', 'function']);
  locked = false;
  h2.controller.retry();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h2.controller.state.hand.refused, 'street');
});

test('a spot request that comes back after the content was taken off the screen still frees the form', async () => {
  const slow = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': () => slow.promise, '/api/lab/gate': { ok: true, locked: true, code: 'GRID_LOCKED' },
    '/api/lab/solve': { ok: true, solve: running } });
  await h.controller.start();
  const first = h.controller.build({});
  await new Promise((resolve) => setImmediate(resolve));
  h.controller.state.spot = { spotId: 'x' };   // something on screen for the gate check to act on
  await h.controller.checkGate();
  assert.equal(h.controller.state.locked, true);
  slow.resolve(SPOT);
  await first;
  assert.deepEqual([h.controller.state.busy, h.states.at(-1).busy, h.controller.state.spot], [false, false, null], 'the last state painted has the form enabled again');
});

// ---- round six: one change at a time, content by identity, a poll that outlives everything but its solve ---------------
const flush = () => new Promise((resolve) => setImmediate(resolve));
const HERO = { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 6.66 }, path: [0], action: 2 };
const HAND = { ok: true, gameId: 'g', handNo: 3, bigBlind: 50, decisions: [{ decisionId: 'd1', street: 'turn', action: 'raise', amount: 333, eligible: true, reason: null }, { decisionId: 'd2', street: 'river', action: 'check', amount: 0, eligible: true, reason: null }] };

test('two submissions and two presses of "more" are one request each: a second change waits for the first one\'s answer', async () => {
  const first = deferred();
  const starts = [];
  const h = harness({ '/api/lab/presets': { ok: true, limits: { maxIterations: 1000 } }, '/api/lab/spot': SPOT, '/api/lab/node': { ok: true, node: ROOT, solve: done },
    '/api/lab/solve': (body, path) => { if (path.includes('?')) return { ok: true, solve: done }; starts.push(body); return starts.length === 1 ? first.promise : { ok: true, solve: { ...running, target: 500 } }; } });
  await h.controller.start();
  const a = h.controller.build({ seated: 6 });
  await flush();
  assert.deepEqual([h.controller.state.busy, h.controller.state.starting], [true, true], 'busy from the click to the service\'s answer');
  await h.controller.build({ seated: 7 });
  await h.controller.more();
  assert.deepEqual([h.requests.filter((request) => request.path === '/api/lab/spot').length, starts.length], [1, 1], 'nothing else was sent meanwhile');
  first.resolve({ ok: true, solve: running });
  await a;
  assert.deepEqual([h.controller.state.busy, h.controller.state.solve.state, h.timers.length], [false, 'running', 1]);
  await h.tick();
  assert.ok(h.controller.state.node);
  const once = h.controller.more();
  const twice = h.controller.more();
  await Promise.all([once, twice]);
  assert.equal(starts.length, 2, 'one continuation');
  assert.deepEqual(starts[1], { spotId: SPOT.spotId, iterations: 400, replace: done.solveId }, 'and it names the solve this page started');
  assert.deepEqual([h.controller.state.solve.state, h.timers.length], ['running', 1]);
});

test('once the solve is asked to go on, nothing of the revision that stood is shown, asked for or let back in', async () => {
  const slowNode = deferred();
  const ack = deferred();
  let nodes = 0;
  const h = harness({ '/api/lab/presets': { ok: true, limits: { maxIterations: 1000 } }, '/api/lab/spot': SPOT,
    '/api/lab/node': (body) => { nodes += 1; return body.path.length ? slowNode.promise : { ok: true, node: ROOT, solve: done }; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : body.iterations ? ack.promise : { ok: true, solve: running }) });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  // A node is asked for at revision 60 and is slow; "more" is pressed; the service answers "more" first.
  const late = h.controller.descend(1);
  const continuing = h.controller.more();
  await flush();
  assert.deepEqual([h.controller.state.node, h.controller.state.starting], [null, true], 'the old content left the screen with the request');
  await h.controller.go([], []);
  await h.controller.descend(0);
  await h.controller.dealCard('7h');
  assert.equal(nodes, 2, 'nothing can be asked of a solve that is being continued');
  ack.resolve({ ok: true, solve: { ...running, iteration: 60, revision: 60, target: 400 } });
  await continuing;
  slowNode.resolve({ ok: true, node: { ...ROOT, tag: 'old' }, solve: done });
  await late;
  assert.deepEqual([h.controller.state.solve.state, h.controller.state.solve.target, h.controller.state.node, h.timers.length], ['running', 400, null, 1],
    'the late answer neither shows its node nor sets the solve back to "done"');
});

test('a played hand\'s comparison leaves the screen when its solve is continued', async () => {
  const ack = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: { maxIterations: 1000 }, replay: true }, '/api/lab/hand': HAND, '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT, hero: HERO },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : body.iterations ? ack.promise : { ok: true, solve: running }),
    '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }) });
  await h.controller.start();
  await h.controller.openHand('g', 3);
  await h.controller.pick('d1', 'light');
  await h.tick();
  assert.ok(h.controller.state.mine);
  const continuing = h.controller.more();
  await flush();
  assert.deepEqual([h.controller.state.mine, h.controller.state.node], [null, null]);
  ack.resolve({ ok: true, solve: running });
  await continuing;
  await h.tick();
  assert.ok(h.controller.state.mine, 'and comes back from the new revision');
});

test('a decision that could not be made into a spot, or a hand listed meanwhile, does not end the watch of the running solve', async () => {
  let locked = true;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {}, replay: true }, '/api/lab/hand': HAND,
    '/api/lab/hand-spot': (body) => (body.decisionId === 'd2' && locked ? { ok: false, code: 'LOCKED' } : { ok: true, eligible: true, ...(body.decisionId === 'd2' ? SPOT_B : SPOT), hero: HERO }),
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: path.includes(done.solveId) ? done : { ...done, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } }
      : { ok: true, solve: body.spotId === SPOT_B.spotId ? { ...running, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } : running }),
    '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }) });
  await h.controller.start();
  await h.controller.openHand('g', 3);
  await h.controller.pick('d1', 'light');
  assert.deepEqual([h.controller.state.solve.state, h.timers.length], ['running', 1]);
  // Another decision is picked while the first one is being solved, and the service is too busy to make its spot.
  await h.controller.pick('d2', 'light');
  assert.deepEqual([h.controller.state.error, typeof h.controller.state.retry, h.controller.state.spot.spotId, h.controller.state.solve.state, h.timers.length, h.controller.state.busy],
    ['LOCKED', 'function', SPOT.spotId, 'running', 1, false], 'the first decision is still on screen and still watched');
  // Listing the hand again does not end the watch either.
  await h.controller.openHand('g', 3);
  assert.equal(h.timers.length, 1);
  await h.tick();
  assert.deepEqual([h.controller.state.solve.state, h.controller.state.mine !== null], ['done', true], 'it finished and was compared');
  // The retry makes the second decision's spot; its solve names the first one as the solve to replace.
  locked = false;
  h.controller.retry();
  await flush();
  assert.deepEqual([h.controller.state.spot.spotId, h.controller.state.solve.solveId, h.controller.state.mine], [SPOT_B.spotId, 'b'.repeat(24), null]);
  assert.deepEqual(h.requests.filter((request) => request.path === '/api/lab/solve' && request.method === 'POST').at(-1).body, { spotId: SPOT_B.spotId, replace: done.solveId });
});

test('a late answer to "stop" says nothing about the solve that took the stopped one\'s place', async () => {
  const stopping = deferred();
  let spots = 0;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : SPOT_B; }, '/api/lab/stop': () => stopping.promise,
    '/api/lab/solve': (body) => ({ ok: true, solve: body?.spotId === SPOT_B.spotId ? { ...running, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } : running }) });
  await h.controller.start();
  await h.controller.build({});
  const stopped = h.controller.stop();
  await h.controller.build({});
  assert.equal(h.controller.state.solve.solveId, 'b'.repeat(24));
  stopping.resolve({ ok: false, code: 'LAB_NOT_FOUND' });
  await stopped;
  assert.deepEqual([h.controller.state.solve?.solveId, h.controller.state.error, h.timers.length], ['b'.repeat(24), null, 1], 'spot B and its watch are untouched');
});

test('a retry belongs to the request that failed: another request\'s answer neither removes it nor replaces it', async () => {
  let spots = 0;
  let locked = true;
  const slowAA = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : locked ? { ok: false, code: 'LOCKED' } : SPOT_B; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : { ok: true, solve: body.spotId === SPOT_B.spotId ? { ...running, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } : running }),
    '/api/lab/node': (body) => (body.detail === 'AA' ? slowAA.promise : { ok: true, node: { ...ROOT, detail: body.detail ? [{ cls: body.detail }] : undefined }, solve: done }),
    '/api/lab/deal': { ok: true, question: QUESTION, solve: done }, '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }) });
  await h.controller.start();
  await h.controller.build({ seated: 6 });
  await h.tick();
  // Spot A is solved and on screen. Making spot B fails: the service is busy.
  await h.controller.build({ seated: 7 });
  assert.deepEqual([h.controller.state.error, typeof h.controller.state.retry, h.controller.state.spot.spotId], ['LOCKED', 'function', SPOT.spotId]);
  // The trainer deals from A, which is what is on screen: that succeeds, and B's retry is still there.
  h.controller.setMode('trainer');
  await flush();
  assert.deepEqual([h.controller.state.question?.solveId, typeof h.controller.state.retry], [done.solveId, 'function']);
  await h.controller.answer(1);
  // Class AA, then KK. KK comes back first; AA comes back last, and busy.
  const aa = h.controller.selectFeedback('AA');
  await h.controller.selectFeedback('KK');
  slowAA.resolve({ ok: false, code: 'LOCKED' });
  await aa;
  assert.deepEqual([h.controller.state.feedbackDetail, h.controller.state.retryContent, typeof h.controller.state.retry], ['KK', null, 'function'], 'the overtaken request\'s failure is nobody\'s business');
  locked = false;
  h.controller.retry();
  await flush();
  assert.deepEqual([h.controller.state.spot.spotId, h.controller.state.question, h.controller.state.feedback, h.controller.state.retry], [SPOT_B.spotId, null, null, null]);
  assert.deepEqual(h.requests.filter((request) => request.path === '/api/lab/spot').at(-1).body, { seated: 7 });
});

test('a question dealt from the spot that was on screen is gone when another spot takes its place, whatever becomes of that spot\'s solve', async () => {
  const making = deferred();
  let spots = 0;
  let grades = 0;
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : making.promise; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : body.spotId === SPOT_B.spotId ? { ok: false, code: 'LAB_BUSY' } : { ok: true, solve: running }),
    '/api/lab/node': { ok: true, node: ROOT, solve: done }, '/api/lab/deal': { ok: true, question: QUESTION, solve: done },
    '/api/lab/grade': (body) => { grades += 1; return { ok: true, grade: graded({ action: body.action }), solve: done }; } });
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  // Spot B is being made; the trainer tab is opened meanwhile and deals from A, which is still what is on screen.
  const building = h.controller.build({});
  await flush();
  h.controller.setMode('trainer');
  await flush();
  assert.deepEqual([h.controller.state.spot.spotId, h.controller.state.question?.solveId], [SPOT.spotId, done.solveId]);
  making.resolve(SPOT_B);
  await building;
  assert.deepEqual([h.controller.state.spot.spotId, h.controller.state.solve, h.controller.state.question, h.controller.state.error, typeof h.controller.state.retry],
    [SPOT_B.spotId, null, null, 'LAB_BUSY', 'function'], 'B\'s board with nothing of A under it');
  await h.controller.answer(1);
  await h.controller.deal();
  assert.deepEqual([grades, h.controller.state.results.length, typeof h.controller.state.retry], [0, 0, 'function'], 'nothing of A can be answered, and B\'s retry stays');
});

test('a gate answer that a newer content answer overtook is not acted on; one asked before a spot arrived keeps that spot off the screen', async () => {
  const gate = deferred();
  const h = harness({ '/api/lab/presets': { ok: true, limits: {} }, '/api/lab/spot': SPOT, '/api/lab/gate': () => gate.promise, '/api/lab/node': { ok: true, node: ROOT, solve: done },
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }) });
  await h.controller.start();
  await h.controller.build({});
  const checking = h.controller.checkGate();
  // While the gate question is out, a content request is let through: the run it may have seen is over.
  await h.tick();
  assert.ok(h.controller.state.node);
  gate.resolve({ ok: true, locked: true, code: 'GRID_LOCKED' });
  await checking;
  assert.deepEqual([h.controller.state.locked, h.controller.state.node !== null, h.controller.state.spot !== null], [false, true, true]);
});

test('a preset spot is not shown under "my hands", nor a played hand\'s spot under the other tabs', async () => {
  const h = harness({ '/api/lab/presets': { ok: true, limits: {}, replay: true }, '/api/lab/spot': SPOT, '/api/lab/hand': HAND, '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT_B, hero: HERO },
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? (path.includes('b'.repeat(24)) ? { ...done, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } : done)
      : body.spotId === SPOT_B.spotId ? { ...running, solveId: 'b'.repeat(24), spotId: SPOT_B.spotId } : running }),
    '/api/lab/node': { ok: true, node: ROOT, solve: done }, '/api/lab/deal': { ok: true, question: QUESTION, solve: done },
    '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }) });
  await h.controller.start();
  h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  assert.ok(h.controller.state.question);
  const before = h.requests.length;
  // "My hands" with a preset on screen: its questions and nodes are not asked for there.
  await h.controller.openHand('g', 3);
  await h.controller.go([], []);
  await h.controller.deal();
  assert.deepEqual(h.requests.slice(before).map((request) => request.path.split('?')[0]), ['/api/lab/hand']);
  assert.deepEqual([h.controller.state.mode, h.controller.state.question, h.controller.state.node], ['mine', null, null]);
  // A decision is picked and solved: its comparison shows; on the "spot" tab it is not browsed as if it were a preset.
  await h.controller.pick('d1', 'light');
  await h.tick();
  assert.ok(h.controller.state.mine);
  const then = h.requests.length;
  h.controller.setMode('spot');
  await flush();
  await h.controller.go([], []);
  h.controller.setMode('trainer');
  await flush();
  assert.equal(h.requests.length, then, 'nothing is asked of a played hand\'s solve on the preset tabs');
  h.controller.setMode('mine');
  await flush();
  assert.ok(h.controller.state.mine, 'and it is still there on its own tab');
});
