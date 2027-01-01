// The solver lab page without a browser: its words and view models (lab-format.js) and its state machine
// (createLabController in lab.js) against a scripted study service.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LAB_HONESTY_KO, LAB_NOTHING_SOLVED_KO, retryable, actionLabel, bb, actionRows, actionSlots, cellBackground, decisionRow, editorCells, gradeView, hidesContent, historyLine,
  labError, matrixModel, normalizeDraft, parseBoard, rangeSize, readLabEntry, reasonText, sameDraft, serviceLost, sessionSummary, solveLine, spotLines, stepLabel,
  weightLabel, trainerHistoryView, LAB_NOT_RECORDED_KO, LAB_TRAINER_SAVED_KO, LAB_SESSION_ONLY_KO } from '../server/drill-public/lab-format.js';
import * as words from '../server/drill-public/lab-format.js';
import { createLabController } from '../server/drill-public/lab.js';
import { summarizeTrainer } from '../tools/lab-trainer-log.js';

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

test('a training session is summed over the answers that could be compared, and named as this window\'s own', () => {
  assert.equal(sessionSummary([]), '이 창의 연습: 문제 0개 · 견줄 수 있었던 답 0개');
  assert.equal(sessionSummary([{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: false, converged: true, gapShare: 0 }, { comparable: true, converged: true, gapShare: 0.04 }]),
    '이 창의 연습: 문제 3개 · 견줄 수 있었던 답 2개 · 그 답들의 평균 차이 팟의 3.0%');
  // A gap on a solve that had not converged is not averaged with the others, however large it is.
  assert.equal(sessionSummary([{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: true, converged: false, gapShare: 0.25 }]),
    '이 창의 연습: 문제 2개 · 견줄 수 있었던 답 1개 · 그 답들의 평균 차이 팟의 2.0% · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
  assert.equal(sessionSummary([{ comparable: true, converged: false, gapShare: 0.25 }]), '이 창의 연습: 문제 1개 · 견줄 수 있었던 답 0개 · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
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
  for (const code of ['LAB_SPEC_INVALID', 'LAB_RANGE_EMPTY', 'LAB_TOO_LARGE', 'LAB_BUSY', 'LAB_NOT_FOUND', 'LAB_NOT_READY', 'LAB_STALE', 'LAB_OCCUPIED', 'LAB_FAILED', 'LAB_STUCK', 'LAB_RECORD_FAILED', 'GRID_LOCKED', 'STUDY_BUSY', 'LOCKED',
    'USAGE', 'NOT_FOUND', 'UNAUTHORIZED', 'FORBIDDEN', 'CONNECTION', 'REPLAY_NOT_FOUND']) assert.notEqual(labError(code), labError('SOMETHING_ELSE'), code);
  assert.deepEqual(['GRID_LOCKED', 'STUDY_BUSY', 'LAB_BUSY'].map(hidesContent), [true, true, false]);
  assert.deepEqual(['CONNECTION', 'UNAUTHORIZED', 'LAB_NOT_FOUND'].map(serviceLost), [true, true, false]);
  assert.deepEqual(['LOCKED', 'LAB_BUSY', 'LAB_RECORD_FAILED', 'LAB_NO_QUESTION', 'LAB_STALE', 'GRID_LOCKED'].map(retryable), [true, true, true, true, false, false]);
  assert.notEqual(labError('LAB_NO_QUESTION'), labError('SOMETHING_ELSE'));
  // A solver whose end was not confirmed: what ends it is the end of the study service, and the page says how.
  assert.match(labError('LAB_STUCK'), /학습 서비스를 다시 시작하면 풀립니다/);
  // Both commands as they are run (the store's absolute path, a placeholder here), and the idle way, with what it needs.
  assert.match(labError('LAB_STUCK'), /node tools\/study-service\.js stop '<store 절대 경로>'.*node tools\/study-service\.js open '<store 절대 경로>'/);
  assert.match(labError('LAB_STUCK'), /학습실 페이지를 모두 닫고 그 store에서 게임이 돌지 않는 채로 10분/);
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
// A scripted service: every request is recorded and answered from a table (a function may hold its answer back), and
// timers run when the test says so. Every state the page was told to paint is kept.
function harness(routes) {
  const requests = [];
  const timers = [];
  const states = [];
  let inFlight = 0;
  let most = 0;
  const api = async (path, options = {}) => {
    requests.push({ path, ...options });
    inFlight += 1;
    most = Math.max(most, inFlight);
    try {
      const route = path.split('?')[0];
      const answer = routes[route];
      if (answer === undefined) return { ok: false, code: 'NOT_FOUND' };
      const value = typeof answer === 'function' ? await answer(options.body, path) : answer;
      if (value instanceof Error) throw value;
      return value;
    } finally { inFlight -= 1; }
  };
  let nextTimer = 0;
  const paintErrors = [];
  // `fail`: the next paint throws. `during`: runs inside every paint (a painter that does something, synchronously).
  const painter = { fail: null, during: null };
  const clock = { now: 1_000_000 };
  // The cover's own timers: kept apart from the poll's. Every one that was armed and not cancelled is outstanding.
  const deadlines = new Set();
  const controller = createLabController({ api, onPaintError: (error) => paintErrors.push(error), now: () => clock.now,
    setDeadline: (fn, ms) => { const handle = { at: clock.now + ms, fn }; deadlines.add(handle); return handle; }, clearDeadline: (handle) => { deadlines.delete(handle); },
    onState: (state) => { painter.during?.(state); if (painter.fail) { const error = painter.fail; painter.fail = null; throw error; } states.push(structuredClone({ ...state, presets: undefined, retry: Boolean(state.retry), retryContent: Boolean(state.retryContent) })); },
    setTimer: (fn) => { nextTimer += 1; timers.push([nextTimer, fn]); return nextTimer; }, clearTimer: (id) => { const at = timers.findIndex(([timer]) => timer === id); if (at >= 0) timers.splice(at, 1); } });
  // Runs the oldest timer that was not cleared, to the end of everything it set going.
  const tick = async () => { const next = timers.shift(); if (next) await next[1](); await controller.settled(); };
  // Lets time pass; a cover timer fires when its time has come. `fireDeadlines` fires them whatever the clock says
  // (a timer does not ask a clock).
  const fire = (handle) => { deadlines.delete(handle); handle.fn(); };
  const elapse = (ms) => { clock.now += ms; for (const handle of [...deadlines]) if (clock.now >= handle.at) fire(handle); };
  const fireDeadlines = () => { for (const handle of [...deadlines]) fire(handle); };
  return { controller, state: controller.state, requests, states, tick, timers, painter, paintErrors, clock, elapse, fireDeadlines, deadlines, posts: (route) => requests.filter((request) => request.path === route),
    polls: () => requests.filter((request) => request.path.startsWith('/api/lab/solve?')), most: () => most };
}
const deferred = () => { let resolve; const promise = new Promise((done2) => { resolve = done2; }); return { promise, resolve }; };
const flush = async () => { for (let k = 0; k < 4; k += 1) await new Promise((resolve) => setImmediate(resolve)); };
const SPOT = { ok: true, spotId: 's'.repeat(24), spec: { street: 'river', board: ['Ks', '9d', '4c', '7h', '2s'], pot: 5.5, stack: 97.5 }, context: { origin: 'preset', positions: ['BB', 'BTN'] } };
const SPOT_B = { ...SPOT, spotId: 't'.repeat(24), spec: { ...SPOT.spec, board: ['Qs', '8d', '3c', '7h', '2s'] } };
const A = 'a'.repeat(24);
const B = 'b'.repeat(24);
const running = { solveId: A, spotId: SPOT.spotId, state: 'running', iteration: 0, revision: 0, target: 300, running: true };
const done = { ...running, state: 'done', iteration: 60, revision: 60, running: false, stopped: 'goal', exploitabilityShare: 0.002, converged: true };
const at = (revision, over = {}) => ({ ...done, iteration: revision, revision, ...over });
const runningB = { ...running, solveId: B, spotId: SPOT_B.spotId };
const doneB = { ...done, solveId: B, spotId: SPOT_B.spotId };
const ROOT = { ...NODE, player: 0, toCall: 0, commit: [0, 0], actions: [{ kind: 'check', to: null, supported: true }, { kind: 'bet', to: 3, supported: true }] };
const QUESTION = { side: 1, hand: ['Ah', 'Kh'], path: [0], history: [{ player: 0, kind: 'check', to: null }], node: { ...NODE, actions: NODE.actions.map(({ kind, to }) => ({ kind, to })) } };
const HERO = { side: 1, hand: ['As', 'Kd'], line: [{ player: 0, kind: 'check' }], chosen: { player: 1, kind: 'bet', to: 6.66 }, path: [0], action: 2 };
const HAND = { ok: true, gameId: 'g', handNo: 3, bigBlind: 50, decisions: [{ decisionId: 'd1', street: 'turn', action: 'raise', amount: 333, eligible: true, reason: null }, { decisionId: 'd2', street: 'river', action: 'check', amount: 0, eligible: true, reason: null }] };
// The usual service: one spot, its solve done at revision 60 once polled, every read answered.
const usual = (over = {}) => ({ '/api/lab/presets': { ok: true, seated: [6], limits: { maxIterations: 1000 }, replay: true }, '/api/lab/spot': SPOT,
  '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? done : running }),
  '/api/lab/node': (body) => ({ ok: true, node: { ...ROOT, tag: body.path.join('/'), detail: body.detail ? [{ cls: body.detail }] : undefined }, solve: done }),
  '/api/lab/deal': { ok: true, question: QUESTION, solve: done }, '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }), ...over });
// A page with the usual spot solved and its first content on screen.
async function solvedPage(over = {}, mode = 'spot') {
  const h = harness(usual(over));
  await h.controller.start();
  if (mode !== 'spot') await h.controller.setMode(mode);
  await h.controller.build({ seated: 6 });
  await h.tick();
  return h;
}

test('a spot is made, solved, and its root shown; a path is walked forward and back with the solve\'s revision', async () => {
  const h = harness(usual());
  await h.controller.start();
  await h.controller.build({ seated: 6, street: 'river' });
  assert.equal(h.state.solve.state, 'running');
  assert.deepEqual(h.requests.map((request) => request.path), ['/api/lab/presets', '/api/health', '/api/lab/spot', '/api/lab/solve']);
  assert.deepEqual(h.requests[3].body, { spotId: SPOT.spotId }, 'the first solve of a page replaces nothing');
  await h.tick();
  assert.equal(h.state.solve.state, 'done');
  assert.deepEqual(h.requests.at(-1).body, { solveId: A, revision: 60, path: [] });
  assert.equal(h.state.node.tag, '');
  await h.controller.descend(1);
  assert.deepEqual([h.state.path, h.state.steps, h.state.node.tag], [[1], ['벳 3'], '1']);
  await h.controller.dealCard('7h');
  assert.deepEqual(h.state.steps, ['벳 3', '7h 딜']);
  await h.controller.select('AKs');
  assert.deepEqual([h.state.detail, h.requests.at(-1).body.detail], ['AKs', 'AKs']);
  await h.controller.select('AKs');
  assert.equal(h.state.detail, null, 'the same class again closes it');
  await h.controller.back(1);
  assert.deepEqual(h.state.path, [1]);
  h.controller.setView('opponent');
  assert.equal(h.state.view, 'opponent');
  // A second spot from the same page names the solve it started, so the service lets it take its place.
  await h.controller.build({ seated: 6, street: 'river' });
  assert.deepEqual(h.requests.at(-1).body, { spotId: SPOT.spotId, replace: A });
  assert.equal(h.most(), 1, 'never two requests at once');
});

test('one request at a time: clicks made while an answer is on its way wait their turn, and only the last selection is made', async () => {
  const slow = deferred();
  const h = await solvedPage({ '/api/lab/node': (body) => { const node = { ...ROOT, tag: body.path.join('/') }; return body.path[0] === 0 ? slow.promise.then(() => ({ ok: true, node, solve: done })) : { ok: true, node, solve: done }; } });
  const before = h.posts('/api/lab/node').length;
  const a = h.controller.descend(0);
  await flush();
  // Three more clicks while the first read is out: two selections and a gate check.
  const b = h.controller.descend(1);
  const c = h.controller.back(0);
  const gate = h.controller.checkGate();
  await flush();
  assert.equal(h.posts('/api/lab/node').length, before + 1, 'nothing else was sent');
  slow.resolve();
  await Promise.all([a, b, c, gate]);
  assert.deepEqual(h.posts('/api/lab/node').slice(before).map((request) => request.body.path), [[0], []], 'the selection in between was never made');
  assert.equal(h.state.node.tag, '');
  assert.equal(h.states.some((state) => state.node?.tag === '0'), false, 'the overtaken node was never painted');
  assert.equal(h.most(), 1);
});

test('a measurement run takes the content off the screen for good: what was read just before does not come back', async () => {
  const slow = deferred();
  let locked = false;
  const h = await solvedPage({ '/api/lab/node': (body) => (body.path.length ? slow.promise.then(() => ({ ok: true, node: { ...ROOT, tag: 'deep' }, solve: done })) : { ok: true, node: ROOT, solve: done }),
    '/api/lab/gate': () => (locked ? { ok: true, locked: true, code: 'GRID_LOCKED' } : { ok: true, locked: false }) });
  assert.ok(h.state.node);
  await h.controller.checkGate();
  assert.equal(h.state.locked, false);
  // A node is read (the service let it through), then a run opens, then the gate is asked: in that order, always.
  const reading = h.controller.descend(1);
  await flush();
  const checking = h.controller.checkGate();
  locked = true;
  slow.resolve();
  await Promise.all([reading, checking]);
  assert.deepEqual([h.state.locked, h.state.error, h.state.spot, h.state.node, h.state.solve, h.timers.length], [true, 'GRID_LOCKED', null, null, null, 0]);
  await h.controller.go([], []);
  await h.controller.deal();
  assert.equal(h.requests.at(-1).path, '/api/lab/gate', 'nothing is asked of a page that was locked');
  // The same happens when a content request itself is refused.
  const h2 = harness(usual({ '/api/lab/spot': { ok: false, code: 'STUDY_BUSY' } }));
  await h2.controller.start();
  await h2.controller.build({});
  assert.deepEqual([h2.state.locked, h2.state.error, h2.state.busy], [true, 'STUDY_BUSY', false]);
  // A gate that says the drill lock is merely busy changes nothing.
  const h3 = await solvedPage({ '/api/lab/gate': { ok: true, locked: false, retry: true } });
  await h3.controller.checkGate();
  assert.deepEqual([h3.state.locked, h3.state.node !== null], [false, true]);
});

test('another tab\'s solve is not replaced until the user says so, and the offer stays with its spot', async () => {
  let spots = 0;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : { ok: false, code: 'LAB_RANGE_EMPTY' }; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : body.replace ? { ok: true, solve: running } : { ok: false, code: 'LAB_OCCUPIED', solve: { solveId: B, state: 'done' } }) }));
  await h.controller.start();
  await h.controller.build({});
  assert.deepEqual([h.state.occupied?.solveId, h.state.solve, h.state.error], [B, null, null]);
  // Another board is tried and cannot be made: the spot on screen keeps its offer.
  await h.controller.build({ board: 'x' });
  assert.deepEqual([h.state.spot.spotId, h.state.occupied?.solveId, h.state.error], [SPOT.spotId, B, 'LAB_RANGE_EMPTY']);
  await h.controller.solve({ replace: h.state.occupied.solveId });
  assert.deepEqual(h.requests.at(-1).body, { spotId: SPOT.spotId, replace: B });
  assert.deepEqual([h.state.occupied, h.state.solve.state, h.timers.length], [null, 'running', 1]);
});

test('the trainer deals one decision, grades it once against the revision it came from, and keeps a session summary', async () => {
  const grading = deferred();
  let grades = 0;
  const h = await solvedPage({ '/api/lab/grade': (body) => { grades += 1; return grading.promise.then(() => ({ ok: true, grade: graded({ action: body.action }), solve: done })); } }, 'trainer');
  h.controller.setSide(1);
  assert.deepEqual(h.requests.at(-1), { path: '/api/lab/deal', method: 'POST', body: { solveId: A, revision: 60 } });
  assert.deepEqual(h.state.question, { ...QUESTION, solveId: A, revision: 60 }, 'a question remembers the solve and the revision it was dealt from');
  // Two clicks before the first grade is back: one request, one result.
  const first = h.controller.answer(1);
  const second = h.controller.answer(2);
  assert.equal(h.state.grading, true, 'the choices are off as soon as one is taken');
  grading.resolve();
  await Promise.all([first, second]);
  assert.deepEqual(h.requests.at(-1).body, { solveId: A, revision: 60, path: [0], side: 1, hand: ['Ah', 'Kh'], action: 1 });
  assert.deepEqual([grades, h.state.feedback.action, h.state.grading], [1, 1, false]);
  await h.controller.answer(2);
  assert.equal(grades, 1, 'a question is answered once');
  assert.deepEqual(h.state.results, [{ comparable: true, converged: true, gapShare: 0.0167, icm: false }]);
  await h.controller.deal();
  assert.deepEqual([h.state.feedback, h.state.question !== null, h.requests.at(-1).body], [null, true, { solveId: A, revision: 60, side: 1 }]);
});

test('a solve that moved on is looked at again and read from where it stands', async () => {
  let revision = 60;
  const reads = [];
  const h = harness(usual({ '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? at(revision) : running }),
    '/api/lab/node': (body) => { reads.push(body.revision); return body.revision === revision ? { ok: true, node: { ...ROOT, tag: `r${revision}` }, solve: at(revision) } : { ok: false, code: 'LAB_STALE' }; } }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.equal(h.state.node.tag, 'r60');
  // Another tab continued the solve.
  revision = 120;
  await h.controller.descend(1);
  await h.controller.settled();
  assert.deepEqual([reads, h.state.readError, h.state.solve.revision, h.state.node.tag, h.state.path], [[60, 60, 120], null, 120, 'r120', []],
    'the stale read is not shown; the solve is asked where it stands, and its root is read from there');
  assert.equal(h.states.some((state) => state.node && state.solve && state.node.tag !== `r${state.solve.revision}`), false, 'no node was ever painted beside another revision');
});

test('a question is answered against the revision it was dealt from; when that is gone the question goes with it', async () => {
  let revision = 60;
  let dealt = 0;
  const grades = [];
  const h = harness(usual({ '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? at(revision) : running }),
    '/api/lab/deal': (body) => { dealt += 1; return { ok: true, question: { ...QUESTION, hand: dealt === 1 ? ['Ah', 'Kh'] : ['Qc', 'Qd'] }, solve: at(body.revision) }; },
    '/api/lab/grade': (body) => { grades.push(body); return body.revision === revision ? { ok: true, grade: graded({ action: body.action }), solve: at(revision) } : { ok: false, code: 'LAB_STALE' }; } }));
  await h.controller.start();
  await h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  assert.equal(h.state.question.revision, 60);
  revision = 120;
  await h.controller.answer(1);
  await h.controller.settled();
  assert.deepEqual([grades.length, grades[0].revision, grades[0].hand], [1, 60, ['Ah', 'Kh']], 'asked of the revision the question came from');
  assert.deepEqual([h.state.results.length, h.state.feedback, h.state.grading, h.state.solve.revision, h.state.question.revision, h.state.question.hand],
    [0, null, false, 120, 120, ['Qc', 'Qd']], 'nothing was graded; a new question was dealt from the revision that stands');
  await h.controller.answer(2);
  assert.deepEqual([grades.at(-1).revision, grades.at(-1).hand, h.state.results.length], [120, ['Qc', 'Qd'], 1]);
});

test('the question on screen is over at the click on "next": it cannot be answered, and a grade still on its way counts for nothing', async () => {
  const slowGrade = deferred();
  let grades = 0;
  let deals = 0;
  const h = await solvedPage({ '/api/lab/deal': () => { deals += 1; return { ok: true, question: { ...QUESTION, hand: deals === 1 ? ['Ah', 'Kh'] : ['Qc', 'Qd'] }, solve: done }; },
    '/api/lab/grade': (body) => { grades += 1; const answer = { ok: true, grade: graded({ action: body.action }), solve: done }; return grades === 2 ? slowGrade.promise.then(() => answer) : answer; } }, 'trainer');
  await h.controller.answer(1);
  assert.equal(h.state.results.length, 1);
  const dealing = h.controller.deal();
  assert.deepEqual([h.state.question, h.state.feedback], [null, null], 'gone with the click');
  h.controller.setSide(0);
  await h.controller.answer(1);
  await dealing;
  assert.deepEqual([grades, h.state.question.hand, h.state.grading], [1, ['Qc', 'Qd'], false]);
  // A grade that is slow, and "next" pressed meanwhile.
  const answering = h.controller.answer(2);
  await flush();
  const next = h.controller.deal();
  slowGrade.resolve();
  await Promise.all([answering, next]);
  assert.deepEqual([h.state.feedback, h.state.grading, h.state.results.length, h.state.question !== null], [null, false, 1, true], 'the late grade is dropped; the new question can be answered');
  await h.controller.answer(0);
  assert.deepEqual([h.state.feedback.action, h.state.results.length], [0, 2]);
});

test('a class picked in a trainer answer shows the combos of the answered node; the click made last wins, a closing click too', async () => {
  const slow = deferred();
  let busy = false;
  const h = await solvedPage({ '/api/lab/node': (body) => {
    const answer = busy && body.detail === 'QQ' ? { ok: false, code: 'LOCKED' } : { ok: true, node: { ...NODE, detail: [{ cls: body.detail, at: body.path.join('/') }] }, solve: done };
    return body.detail === 'AA' ? slow.promise.then(() => answer) : answer;
  } }, 'trainer');
  await h.controller.selectFeedback('AKs');
  assert.equal(h.requests.at(-1).path, '/api/lab/deal', 'nothing to pick before an answer');
  await h.controller.answer(1);
  await h.controller.selectFeedback('AKs');
  assert.deepEqual(h.requests.at(-1).body, { solveId: A, revision: 60, path: [0], detail: 'AKs' }, 'the question\'s own path and revision');
  assert.deepEqual([h.state.feedbackDetail, h.state.feedbackRows[0].at, h.state.node], ['AKs', '0', null]);
  await h.controller.selectFeedback('AKs');
  assert.deepEqual([h.state.feedbackDetail, h.state.feedbackRows], [null, null]);
  // AA is slow; KK is clicked meanwhile.
  const aa = h.controller.selectFeedback('AA');
  await flush();
  const kk = h.controller.selectFeedback('KK');
  slow.resolve();
  await Promise.all([aa, kk]);
  assert.deepEqual([h.state.feedbackDetail, h.state.feedbackRows[0].cls], ['KK', 'KK']);
  assert.equal(h.states.some((state) => state.feedbackDetail === 'AA'), false, 'AA was never painted');
  // QQ cannot be read just now: it can be tried again, until another click says otherwise.
  busy = true;
  await h.controller.selectFeedback('QQ');
  assert.deepEqual([h.state.readError, h.state.retryContent !== null, h.state.feedbackDetail], ['LOCKED', true, 'KK']);
  await h.controller.selectFeedback('KK');
  assert.deepEqual([h.state.feedbackDetail, h.state.retryContent], [null, null], 'closing KK takes QQ\'s retry with it');
  h.controller.retryRead();
  await flush();
  assert.equal(h.state.feedbackDetail, null);
  // A new question starts clean.
  busy = false;
  await h.controller.selectFeedback('QQ');
  await h.controller.deal();
  assert.deepEqual([h.state.feedbackDetail, h.state.feedbackRows], [null, null]);
});

test('an answer on a solve that had not converged is kept out of the mean', async () => {
  const loose = { ...done, converged: false, exploitabilityShare: 0.04, stopped: 'stopped' };
  const h = await solvedPage({ '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? loose : running }),
    '/api/lab/grade': (body) => ({ ok: true, grade: graded({ action: body.action, band: null, gap: 3, gapShare: 0.25 }), solve: loose }) }, 'trainer');
  await h.controller.answer(1);
  assert.deepEqual(h.state.results, [{ comparable: true, converged: false, gapShare: 0.25, icm: false }]);
  assert.equal(sessionSummary(h.state.results), '이 창의 연습: 문제 1개 · 견줄 수 있었던 답 0개 · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
});

test('a solve stopped before its first iteration asks for nothing and can be continued', async () => {
  const empty = { ...running, state: 'done', running: false, stopped: 'stopped', iteration: 0, revision: 0, exploitabilityShare: null, converged: false };
  const h = await solvedPage({ '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? empty : running }) });
  assert.deepEqual([h.state.solve.iteration, h.state.error, h.state.node], [0, null, null]);
  await h.controller.go([], []);
  await h.controller.setMode('trainer');
  await h.controller.deal();
  assert.equal(h.requests.some((request) => /node|deal|grade/.test(request.path)), false, 'no content is asked of a solve that has none');
  await h.controller.more();
  assert.deepEqual(h.requests.at(-1).body, { spotId: SPOT.spotId, replace: A }, 'it goes on to the default target');
});

test('a read the service was too busy for can be made again; so can a question the sampler did not find', async () => {
  let busy = true;
  const h = await solvedPage({ '/api/lab/node': () => (busy ? { ok: false, code: 'LOCKED' } : { ok: true, node: ROOT, solve: done }) });
  assert.deepEqual([h.state.readError, h.state.retryContent !== null, h.state.node, h.timers.length], ['LOCKED', true, null, 0]);
  busy = false;
  h.controller.retryRead();
  await flush();
  assert.deepEqual([h.state.readError, h.state.retryContent, h.state.node !== null], [null, null, true]);
  h.controller.retryRead();
  h.controller.retryChange();
  await flush();
  assert.equal(h.posts('/api/lab/node').length, 2, 'nothing to retry any more');
  // The sampler came up empty: asked again by the user, not in a loop.
  let empty = true;
  const t = await solvedPage({ '/api/lab/deal': () => (empty ? { ok: false, code: 'LAB_NO_QUESTION' } : { ok: true, question: QUESTION, solve: done }) }, 'trainer');
  assert.deepEqual([t.state.readError, t.state.retryContent !== null, t.timers.length, t.posts('/api/lab/deal').length], ['LAB_NO_QUESTION', true, 0, 1]);
  empty = false;
  t.controller.retryRead();
  await flush();
  assert.deepEqual([t.state.readError, t.state.question !== null], [null, true]);
});

test('a tab change while the solve is being started does not lose the solve or its poll', async () => {
  const start = deferred();
  const h = harness(usual({ '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : start.promise) }));
  await h.controller.start();
  const building = h.controller.build({});
  await flush();
  assert.deepEqual([h.state.busy, h.state.starting], [true, true]);
  const switching = h.controller.setMode('trainer');
  start.resolve({ ok: true, solve: running });
  await Promise.all([building, switching]);
  assert.deepEqual([h.state.solve.state, h.timers.length, h.state.busy], ['running', 1, false], 'the start was taken and its poll is scheduled');
  await h.tick();
  assert.deepEqual([h.state.solve.state, h.state.question !== null, h.state.mode], ['done', true, 'trainer'], 'what is shown when it finishes follows the tab');
});

test('changes go one at a time: a second submission, a second "more", a change during another are not sent', async () => {
  const first = deferred();
  const starts = [];
  const h = harness(usual({ '/api/lab/solve': (body, path) => { if (path.includes('?')) return { ok: true, solve: done }; starts.push(body); return starts.length === 1 ? first.promise : { ok: true, solve: { ...running, target: 400 } }; } }));
  await h.controller.start();
  const a = h.controller.build({ seated: 6 });
  await flush();
  await h.controller.build({ seated: 7 });
  await h.controller.more();
  await h.controller.solve({});
  assert.deepEqual([h.posts('/api/lab/spot').length, starts.length], [1, 1], 'nothing else was sent meanwhile');
  first.resolve({ ok: true, solve: running });
  await a;
  assert.deepEqual([h.state.busy, h.state.solve.state, h.timers.length], [false, 'running', 1]);
  await h.tick();
  const once = h.controller.more();
  const twice = h.controller.more();
  await Promise.all([once, twice]);
  assert.deepEqual(starts.slice(1), [{ spotId: SPOT.spotId, iterations: 400, replace: A }], 'one continuation, naming the solve this page started');
  assert.deepEqual([h.state.solve.state, h.timers.length], ['running', 1]);
});

test('once the solve is asked to go on, nothing of the revision that stood is shown or let back in', async () => {
  const slowNode = deferred();
  const h = await solvedPage({ '/api/lab/node': (body) => (body.path.length ? slowNode.promise.then(() => ({ ok: true, node: { ...ROOT, tag: 'old' }, solve: done })) : { ok: true, node: { ...ROOT, tag: 'root' }, solve: done }),
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: at(400) } : { ok: true, solve: body.iterations ? { ...running, iteration: 60, revision: 60, target: 400 } : running }) });
  // The solve was polled once more by `solvedPage`: it stands at 400. Read its root there.
  assert.deepEqual([h.state.solve.revision, h.state.node.tag], [400, 'root']);
  // A node is asked for and is slow; "more" is pressed while it is out.
  const late = h.controller.descend(1);
  await flush();
  const continuing = h.controller.more();
  await flush();
  slowNode.resolve();
  await Promise.all([late, continuing]);
  assert.deepEqual([h.state.solve.state, h.state.solve.target, h.state.node, h.timers.length], ['running', 400, null, 1]);
  assert.equal(h.states.some((state) => state.node?.tag === 'old'), false, 'the node read before the continuation was never painted');
  assert.equal(h.states.some((state) => state.solve?.state === 'running' && (state.node || state.question || state.mine)), false, 'nothing is shown beside a running solve');
  await h.controller.go([], []);
  await h.controller.descend(0);
  assert.equal(h.posts('/api/lab/node').length, 2, 'nothing can be asked of a solve that is running');
});

test('a poll that was on its way when "more" was pressed cannot set the solve back', async () => {
  // A stale read sends the page to look at the solve; that look is slow. Meanwhile "more" is pressed, and the
  // service, which has long passed the target, answers it with the finished solve at once.
  const slowPoll = deferred();
  let polls = 0;
  let stale = true;
  const grades = [];
  const h = harness(usual({ '/api/lab/solve': (body, path) => {
    if (!path.includes('?')) return { ok: true, solve: body.iterations ? at(500) : running };
    polls += 1;
    return polls === 1 ? { ok: true, solve: done } : slowPoll.promise;
  },
  '/api/lab/deal': (body) => ({ ok: true, question: QUESTION, solve: at(body.revision) }),
  '/api/lab/grade': (body) => { grades.push(body.revision); if (stale) { stale = false; return { ok: false, code: 'LAB_STALE' }; } return { ok: true, grade: graded({ action: body.action }), solve: at(body.revision) }; } }));
  await h.controller.start();
  await h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  const answering = h.controller.answer(1);
  await flush();
  const continuing = h.controller.more();
  slowPoll.resolve({ ok: true, solve: at(400) });
  await Promise.all([answering, continuing]);
  // The look came back first (it was asked first): the solve stands at 400. Then "more" has its turn: it was about
  // this solve, wherever it stands, and the service, long past the target, answers with the finished solve.
  assert.deepEqual([h.state.solve.revision, h.state.question.revision, h.state.grading, h.timers.length], [500, 500, false, 0], 'the solve and the question on screen are of one revision');
  assert.deepEqual(h.posts('/api/lab/solve').filter((request) => request.body?.iterations).map((request) => request.body.iterations), [800], 'the target was counted from where the poll found the solve');
  await h.controller.answer(1);
  assert.deepEqual([grades, h.state.feedback !== null, h.state.grading], [[60, 500], true, false]);
  assert.equal(h.states.some((state) => state.question && state.solve && state.question.revision !== state.solve.revision), false, 'never a question beside another revision');
});

test('a continuation whose answer was lost is found out by asking where the solve stands', async () => {
  let lost = true;
  const h = await solvedPage({ '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: lost ? done : { ...running, iteration: 80, revision: 80, target: 400 } }
    : body.iterations ? (lost = false, new Error('network')) : { ok: true, solve: running }) }, 'trainer');
  assert.ok(h.state.question);
  await h.controller.more();
  assert.deepEqual([h.state.solve.state, h.state.solve.iteration, h.timers.length, h.state.question, h.state.lost], ['running', 80, 1, null, false],
    'the service had taken it: the page follows the solve it finds');
});

test('one failed progress request does not end the watch; several in a row offer to look again, and nothing takes that offer away', async () => {
  let polls = 0;
  const h = harness(usual({ '/api/lab/solve': (body, path) => { if (!path.includes('?')) return { ok: true, solve: running }; polls += 1; return polls === 1 ? new Error('network') : polls === 2 ? { ok: false, code: 'LOCKED' } : { ok: true, solve: done }; } }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.state.progressError, h.state.lost, h.state.solve.state, h.timers.length], ['CONNECTION', false, 'running', 1], 'still watching');
  await h.tick();
  assert.deepEqual([h.state.progressError, h.timers.length], ['LOCKED', 1]);
  await h.tick();
  assert.deepEqual([h.state.progressError, h.state.solve.state, h.state.node !== null], [null, 'done', true]);
  // Five in a row: the page stops asking by itself and says so.
  let down = true;
  let spots = 0;
  const h2 = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : { ok: false, code: spots === 2 ? 'LAB_RANGE_EMPTY' : 'LOCKED' }; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? (down ? new Error('network') : { ok: true, solve: done }) : { ok: true, solve: running }) }));
  await h2.controller.start();
  await h2.controller.build({});
  for (let k = 0; k < 4; k += 1) { await h2.tick(); assert.deepEqual([h2.state.stalled, h2.timers.length], [false, 1], `failure ${k + 1}`); }
  await h2.tick();
  assert.deepEqual([h2.state.progressError, h2.state.solve.state, h2.state.stalled, h2.timers.length, h2.state.busy, h2.state.lost], ['CONNECTION', 'running', true, 0, false, false]);
  // Another spot is tried and cannot be made, once for good and once "try again": the offer for the running solve stays.
  await h2.controller.build({ board: 'x' });
  assert.deepEqual([h2.state.error, h2.state.progressError, h2.state.stalled, h2.state.retry, h2.state.solve.state], ['LAB_RANGE_EMPTY', 'CONNECTION', true, null, 'running']);
  await h2.controller.build({ board: 'y' });
  assert.deepEqual([h2.state.error, h2.state.progressError, h2.state.stalled, h2.state.retry !== null], ['LOCKED', 'CONNECTION', true, true], 'the two offers, and the two notices, do not share a slot');
  down = false;
  await h2.controller.recheck();
  assert.deepEqual([h2.state.stalled, h2.state.solve.state, h2.state.node !== null, h2.state.retry !== null], [false, 'done', true, true]);
  // A solve that is gone ends the watch and leaves nothing to look at again.
  const h3 = harness(usual({ '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: false, code: 'LAB_NOT_FOUND' } : { ok: true, solve: running }) }));
  await h3.controller.start();
  await h3.controller.build({});
  await h3.tick();
  assert.deepEqual([h3.state.error, h3.state.progressError, h3.state.solve, h3.state.stalled, h3.timers.length, h3.state.spot !== null], ['LAB_NOT_FOUND', null, null, false, 0, true],
    'what is left to say is about the spot (solve it again), not about a solve that is gone');
  const asked = h3.polls().length;
  await h3.controller.recheck();
  assert.equal(h3.polls().length, asked, 'no solve, nothing to look at');
});

test('a solve of another spot is never shown under the spot on screen, and a start that was refused can be made again', async () => {
  let spots = 0;
  let busy = true;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : SPOT_B; },
    '/api/lab/solve': (body, path) => {
      if (path.includes('?')) return { ok: true, solve: path.includes(A) ? done : doneB };
      if (body.spotId === SPOT_B.spotId) return busy ? { ok: false, code: 'LAB_BUSY' } : { ok: true, solve: runningB };
      return { ok: true, solve: running };
    },
    '/api/lab/deal': (body) => ({ ok: true, question: QUESTION, solve: body.solveId === A ? done : doneB }) }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.ok(h.state.node, 'spot A is solved and shown');
  // Spot B is being made; the trainer tab is opened meanwhile. Then B's solve cannot be started just now.
  const building = h.controller.build({});
  const switching = h.controller.setMode('trainer');
  await Promise.all([building, switching]);
  assert.deepEqual([h.state.spot.spotId, h.state.solve, h.state.question, h.state.node, h.state.error, h.state.retry !== null], [SPOT_B.spotId, null, null, null, 'LAB_BUSY', true]);
  assert.deepEqual(h.posts('/api/lab/solve').filter((request) => request.method === 'POST').at(-1).body, { spotId: SPOT_B.spotId, replace: A }, 'it named the solve this page started');
  const before = h.requests.length;
  await h.controller.deal();
  await h.controller.answer(1);
  await h.controller.go([], []);
  await h.controller.setMode('spot');
  await h.controller.setMode('trainer');
  assert.equal(h.requests.length, before, 'no question, no grade and no node of solve A under spot B; the retry outlives the tabs');
  assert.equal(h.states.some((state) => state.spot?.spotId === SPOT_B.spotId && (state.question || state.node)), false);
  busy = false;
  h.controller.retryRead();
  await flush();
  assert.equal(h.state.solve, null, 'the read button is not the change\'s retry');
  h.controller.retryChange();
  await flush();
  assert.deepEqual([h.state.solve.spotId, h.state.solve.solveId, h.state.error, h.state.retry], [SPOT_B.spotId, B, null, null]);
  await h.tick();
  assert.equal(h.state.question.solveId, B);
});

test('a retry belongs to the change that failed: a read of what is on screen neither removes it nor is offered in its place', async () => {
  let spots = 0;
  let locked = true;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : locked ? { ok: false, code: 'LOCKED' } : SPOT_B; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : { ok: true, solve: body.spotId === SPOT_B.spotId ? runningB : running }) }));
  await h.controller.start();
  await h.controller.build({ seated: 6 });
  await h.tick();
  await h.controller.build({ seated: 7 });
  assert.deepEqual([h.state.error, h.state.retry !== null, h.state.spot.spotId, h.state.node !== null], ['LOCKED', true, SPOT.spotId, true], 'spot A is still there, with the offer to make B again');
  // The trainer deals from A, which is what is on screen: that succeeds, and B's retry is still there.
  await h.controller.setMode('trainer');
  await h.controller.answer(1);
  assert.deepEqual([h.state.question.solveId, h.state.feedback !== null, h.state.retry !== null], [A, true, true]);
  locked = false;
  h.controller.retryChange();
  await flush();
  assert.deepEqual([h.state.spot.spotId, h.state.question, h.state.feedback, h.state.retry, h.posts('/api/lab/spot').at(-1).body], [SPOT_B.spotId, null, null, null, { seated: 7 }]);
});

test('a played hand: its decisions are listed, a refused one says why at its row, an eligible one is solved and compared', async () => {
  const h = harness(usual({ '/api/lab/hand': { ...HAND, decisions: [{ decisionId: 'd0', street: 'flop', action: 'check', amount: 0, eligible: false, reason: 'street' }, ...HAND.decisions] },
    '/api/lab/hand-spot': (body) => (body.decisionId === 'd2' ? { ok: true, eligible: false, reason: 'limit' } : { ok: true, eligible: true, ...SPOT, hero: HERO }) }));
  await h.controller.start();
  await h.controller.openHand('g', 3);
  assert.deepEqual([h.state.mode, h.state.hand.decisions.length, h.state.hand.bigBlind], ['mine', 3, 50]);
  await h.controller.pick('d2');
  assert.deepEqual([h.state.hand.refusedAt, h.state.hand.refused, h.state.hand.attempt, h.state.spot, h.state.error], ['d2', 'limit', null, null, null]);
  await h.controller.pick('d1', 'light');
  assert.deepEqual(h.posts('/api/lab/hand-spot').at(-1).body, { gameId: 'g', handNo: 3, decisionId: 'd1', tree: 'light' });
  assert.deepEqual([h.state.spot.origin, h.state.hand.refusedAt], [{ gameId: 'g', handNo: 3, decisionId: 'd1' }, null]);
  await h.tick();
  assert.deepEqual(h.requests.at(-1).body, { solveId: A, revision: 60, path: [0], side: 1, hand: ['As', 'Kd'], action: 2 });
  assert.deepEqual([h.state.mine.action, h.state.path, h.state.steps, h.state.node !== null], [2, [0], ['체크'], true]);
});

test('a decision that could not be made into a spot leaves the one on screen current, compared and watched; its retry is for that hand only', async () => {
  let locked = true;
  const h = harness(usual({ '/api/lab/hand': (body, path) => ({ ...HAND, gameId: path.includes('game=g2') ? 'g2' : 'g' }),
    '/api/lab/hand-spot': (body) => (body.decisionId === 'd2' && locked ? { ok: false, code: 'LOCKED' } : { ok: true, eligible: true, ...(body.decisionId === 'd2' ? SPOT_B : SPOT), hero: HERO }),
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: path.includes(A) ? done : doneB } : { ok: true, solve: body.spotId === SPOT_B.spotId ? runningB : running }) }));
  await h.controller.start();
  await h.controller.openHand('g', 3);
  await h.controller.pick('d1', 'light');
  assert.deepEqual([h.state.solve.state, h.timers.length], ['running', 1]);
  // Another decision is picked while the first one is being solved, and the service is too busy to make its spot.
  const picking = h.controller.pick('d2', 'light');
  assert.equal(h.state.hand.attempt, 'd2', 'the row being tried is marked while it is tried');
  await picking;
  assert.deepEqual([h.state.error, h.state.retry !== null, h.state.spot.origin.decisionId, h.state.hand.attempt, h.state.solve.state, h.timers.length, h.state.busy],
    ['LOCKED', true, 'd1', null, 'running', 1, false], 'the first decision is still the current one, and still watched');
  await h.tick();
  assert.deepEqual([h.state.solve.state, h.state.mine !== null, h.state.spot.origin.decisionId], ['done', true, 'd1'], 'it finished and was compared');
  // The same hand listed again: the watch, the comparison and the retry are untouched.
  locked = false;
  h.controller.retryChange();
  await flush();
  assert.deepEqual([h.state.spot.spotId, h.state.spot.origin.decisionId, h.state.solve.solveId, h.state.mine], [SPOT_B.spotId, 'd2', B, null]);
  assert.deepEqual(h.posts('/api/lab/solve').filter((request) => request.method === 'POST').at(-1).body, { spotId: SPOT_B.spotId, replace: A });
  // A retry that was for one hand is not made for another.
  locked = true;
  await h.controller.pick('d2', 'light');
  assert.equal(h.state.retry !== null, true);
  await h.controller.openHand('g2', 3);
  assert.deepEqual([h.state.hand.gameId, h.state.retry], ['g2', null]);
  const before = h.posts('/api/lab/hand-spot').length;
  h.controller.retryChange();
  h.controller.retryRead();
  await flush();
  assert.equal(h.posts('/api/lab/hand-spot').length, before, 'nothing of the old hand is asked under the new one');
});

test('a played hand\'s comparison leaves the screen when its solve is continued, and comes back from the new revision', async () => {
  let revision = 60;
  const h = harness(usual({ '/api/lab/hand': HAND, '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT, hero: HERO },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: at(revision) } : body.iterations ? (revision = 400, { ok: true, solve: { ...running, iteration: 60, revision: 60, target: 400 } }) : { ok: true, solve: running }),
    '/api/lab/grade': (body) => ({ ok: true, grade: { ...graded({ action: body.action }), from: body.revision }, solve: at(body.revision) }) }));
  await h.controller.start();
  await h.controller.openHand('g', 3);
  await h.controller.pick('d1', 'light');
  await h.tick();
  assert.equal(h.state.mine.from, 60);
  await h.controller.more();
  assert.deepEqual([h.state.mine, h.state.node, h.state.solve.state], [null, null, 'running']);
  await h.tick();
  assert.deepEqual([h.state.mine.from, h.state.solve.revision], [400, 400]);
});

test('"stop" and what follows it go in order: a refusal of the stop is about the solve that was stopped', async () => {
  const stopping = deferred();
  let spots = 0;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : SPOT_B; }, '/api/lab/stop': () => stopping.promise,
    '/api/lab/solve': (body) => ({ ok: true, solve: body?.spotId === SPOT_B.spotId ? runningB : running }) }));
  await h.controller.start();
  await h.controller.build({});
  const stopped = h.controller.stop();
  await flush();
  const building = h.controller.build({});
  await flush();
  assert.equal(h.posts('/api/lab/spot').length, 1, 'the next spot waits for the stop\'s answer');
  stopping.resolve({ ok: false, code: 'LAB_NOT_FOUND' });
  await Promise.all([stopped, building]);
  assert.deepEqual([h.state.spot.spotId, h.state.solve.solveId, h.state.error, h.timers.length], [SPOT_B.spotId, B, null, 1], 'spot B and its watch are untouched');
});

test('a preset spot is not shown under "my hands", nor a played hand\'s spot under the other tabs', async () => {
  const h = await solvedPage({ '/api/lab/hand': HAND, '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT_B, hero: HERO },
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? (path.includes(B) ? doneB : done) : body.spotId === SPOT_B.spotId ? runningB : running }) }, 'trainer');
  assert.ok(h.state.question);
  const before = h.requests.length;
  // "My hands" with a preset on screen: its questions and nodes are not asked for there.
  await h.controller.openHand('g', 3);
  await h.controller.go([], []);
  await h.controller.deal();
  assert.deepEqual(h.requests.slice(before).map((request) => request.path.split('?')[0]), ['/api/lab/hand']);
  assert.deepEqual([h.state.mode, h.state.question, h.state.node], ['mine', null, null]);
  // A decision is picked and solved: its comparison shows; on the "spot" tab it is not browsed as if it were a preset.
  await h.controller.pick('d1', 'light');
  await h.tick();
  assert.ok(h.state.mine);
  const then = h.requests.length;
  await h.controller.setMode('spot');
  await h.controller.go([], []);
  await h.controller.setMode('trainer');
  await h.controller.deal();
  assert.equal(h.requests.length, then, 'nothing is asked of a played hand\'s solve on the preset tabs');
  await h.controller.setMode('mine');
  assert.ok(h.state.mine, 'and it is still there on its own tab');
});

test('a service that could not be reached is "lost" until it answers again; a page that was left sends nothing more', async () => {
  let down = true;
  const h = harness(usual({ '/api/lab/presets': () => (down ? new Error('network') : { ok: true, limits: {} }) }));
  await h.controller.start();
  assert.deepEqual([h.state.error, h.state.lost], ['CONNECTION', true]);
  down = false;
  await h.controller.start();
  assert.deepEqual([h.state.lost, h.state.presets !== null], [false, true], 'one answer and the banner is gone');
  // Leaving while the spot is being made: its answer starts no solve and no poll.
  const making = deferred();
  const h2 = harness(usual({ '/api/lab/spot': () => making.promise }));
  await h2.controller.start();
  const building = h2.controller.build({});
  await flush();
  const painted = h2.states.length;
  h2.controller.dispose();
  making.resolve(SPOT);
  await building;
  await h2.controller.build({});
  await h2.controller.checkGate();
  assert.deepEqual([h2.posts('/api/lab/solve').length, h2.timers.length, h2.states.length, h2.requests.length], [0, 0, painted, 3], 'nothing sent, nothing scheduled, nothing painted');
  // Leaving while the solve is being started: its answer schedules no poll.
  const starting = deferred();
  const h3 = harness(usual({ '/api/lab/solve': () => starting.promise }));
  await h3.controller.start();
  const begun = h3.controller.build({});
  await flush();
  h3.controller.dispose();
  starting.resolve({ ok: true, solve: running });
  await begun;
  assert.equal(h3.timers.length, 0);
});

test('a service that keeps saying "the solve moved on" neither holds the queue nor is read from for ever', async () => {
  let sane = true;
  const order = [];
  const h = await solvedPage({ '/api/lab/node': () => { order.push('node'); return sane ? { ok: true, node: ROOT, solve: done } : { ok: false, code: 'LAB_STALE' }; },
    '/api/lab/gate': () => { order.push('gate'); return { ok: true, locked: false }; } });
  order.length = 0;
  sane = false;
  // A read, and behind it a gate check.
  const reading = h.controller.descend(1);
  const gate = h.controller.checkGate();
  await Promise.all([reading, gate]);
  await h.controller.settled();
  assert.deepEqual(order, ['node', 'gate', 'node'], 'the gate check had its turn right after the first stale read; the second stale read is the last');
  assert.deepEqual([h.state.readError, h.state.stalled, h.state.node, h.state.busy, h.timers.length], ['LAB_STALE', true, null, false, 0]);
  // Stopped means stopped: tabs, timers and a gate answer start nothing.
  await h.controller.setMode('trainer');
  await h.controller.setMode('spot');
  await h.controller.checkGate();
  await h.tick();
  assert.deepEqual([order.filter((step) => step === 'node').length, h.posts('/api/lab/deal').length, h.state.stalled, h.timers.length], [2, 0, true, 0]);
  sane = true;
  await h.controller.recheck();
  assert.deepEqual([h.state.readError, h.state.stalled, h.state.node !== null], [null, false, true]);
  // A start that is answered with a finished solve, every read of which says "moved on": two reads, not more.
  let reads = 0;
  const h2 = harness(usual({ '/api/lab/solve': { ok: true, solve: done }, '/api/lab/node': () => { reads += 1; return { ok: false, code: 'LAB_STALE' }; } }));
  await h2.controller.start();
  await h2.controller.build({});
  await h2.controller.settled();
  assert.deepEqual([reads, h2.state.stalled, h2.timers.length, h2.state.busy], [2, true, 0, false]);
  // Progress that cannot be read while recovering leaves no timer behind once the page has stopped.
  let polls = 0;
  let nodeReads = 0;
  const h3 = await solvedPage({ '/api/lab/node': () => { nodeReads += 1; return nodeReads === 1 ? { ok: true, node: ROOT, solve: done } : { ok: false, code: 'LAB_STALE' }; },
    '/api/lab/solve': (body, path) => { if (!path.includes('?')) return { ok: true, solve: running }; polls += 1; return polls === 1 ? { ok: true, solve: done } : new Error('network'); } });
  await h3.controller.descend(1);
  await h3.controller.settled();
  for (let k = 0; k < 8; k += 1) await h3.tick();
  assert.deepEqual([h3.state.stalled, h3.timers.length], [true, 0], 'whichever way it stopped, nothing is scheduled');
  const asked = h3.requests.length;
  await h3.tick();
  assert.equal(h3.requests.length, asked);
});

test('content shows only while the gate has said "open", conclusively, for the view the page is in', async () => {
  let answer = { ok: true, locked: false };
  let gates = 0;
  const slow = deferred();
  const h = await solvedPage({ '/api/lab/node': (body) => (body.path.length ? slow.promise : { ok: true, node: ROOT, solve: done }), '/api/lab/gate': () => { gates += 1; return answer; } });
  // Checks do not pile up behind something slow.
  const reading = h.controller.descend(1);
  await flush();
  const first = h.controller.checkGate();
  const second = h.controller.checkGate();
  assert.deepEqual([first === second, h.state.veiled], [true, false]);
  slow.resolve({ ok: true, node: { ...ROOT, tag: 'deep' }, solve: done });
  await Promise.all([reading, first]);
  assert.deepEqual([gates, h.state.veiled, h.state.node.tag], [1, false, 'deep']);
  // "Ask again" and a failed check are not "open". Within the minute the content stays; past it, it is covered.
  answer = { ok: true, locked: false, retry: true };
  h.clock.now += 30_000;
  await h.controller.checkGate();
  assert.deepEqual([h.state.veiled, h.state.gateUnknown], [false, true]);
  answer = new Error('network');
  h.clock.now += 31_000;
  const overdue = h.controller.checkGate();
  assert.equal(h.state.veiled, true, 'covered at the tick that finds the minute over, before the answer');
  await overdue;
  assert.deepEqual([h.state.veiled, h.state.gateUnknown, h.state.node !== null], [true, true, true]);
  await h.controller.descend(0);
  assert.equal(h.requests.at(-1).path, '/api/lab/gate', 'nothing is read under the cover');
  answer = { ok: true, locked: false };
  await h.controller.checkGate();
  assert.deepEqual([h.state.veiled, h.state.gateUnknown, h.state.node !== null], [false, false, true]);
});

test('back in view: covered at once, and uncovered only by a conclusive answer to a check made since', async () => {
  const held = [];
  const h = await solvedPage({ '/api/lab/gate': () => { const gate = deferred(); held.push(gate); return gate.promise; } });
  // A periodic check is out when the page goes out of view and comes back.
  const periodic = h.controller.checkGate();
  await flush();
  const returning = h.controller.resume();
  assert.equal(h.state.veiled, true);
  held[0].resolve({ ok: true, locked: false });
  await periodic;
  await flush();
  assert.equal(h.state.veiled, true, 'the answer to the check from before does not uncover');
  // The check made on return could not get the drill lock: not an answer.
  held[1].resolve({ ok: true, locked: false, retry: true });
  await returning;
  assert.deepEqual([h.state.veiled, h.state.gateUnknown], [true, true]);
  const again = h.controller.checkGate();
  await flush();
  held[2].resolve({ ok: true, locked: true, code: 'GRID_LOCKED' });
  await again;
  assert.deepEqual([h.state.locked, h.state.veiled, h.state.spot, h.state.node], [true, true, null, null], 'locked, and the cover is not what a lock takes off');
  const from = h.states.findIndex((state) => state.veiled);
  assert.equal(h.states.slice(from).some((state) => !state.veiled), false, 'from the return on, nothing was uncovered');
  // Coming back while the first spot is still being made: it is installed under the cover.
  const making = deferred();
  const gate = deferred();
  const h2 = harness(usual({ '/api/lab/spot': () => making.promise, '/api/lab/solve': { ok: true, solve: done }, '/api/lab/gate': () => gate.promise }));
  await h2.controller.start();
  const building = h2.controller.build({});
  await flush();
  const back = h2.controller.resume();
  assert.equal(h2.state.veiled, true, 'covered although nothing is on screen yet');
  making.resolve(SPOT);
  await building;
  assert.deepEqual([h2.state.spot !== null, h2.state.veiled, h2.state.node, h2.posts('/api/lab/node').length], [true, true, null, 0], 'nothing is read for a covered page');
  gate.resolve({ ok: true, locked: false });
  await back;
  await h2.controller.settled();
  assert.deepEqual([h2.state.veiled, h2.state.node !== null], [false, true]);
  assert.equal(h2.states.some((state) => state.spot && !state.veiled && state.node === null && state.solve?.state === 'done' && state.readError), false);
});

test('a retry on offer is always one that still applies; a notice goes with what it was about', async () => {
  // The trainer's deal comes up empty; then a different spot is tried and cannot be made.
  let spots = 0;
  let deals = 0;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : { ok: false, code: 'LAB_RANGE_EMPTY' }; },
    '/api/lab/deal': () => { deals += 1; return deals === 1 ? { ok: false, code: 'LAB_NO_QUESTION' } : { ok: true, question: QUESTION, solve: done }; } }));
  await h.controller.start();
  await h.controller.setMode('trainer');
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.state.readError, h.state.retryContent !== null], ['LAB_NO_QUESTION', true]);
  await h.controller.build({ board: 'x' });
  await h.controller.settled();
  assert.deepEqual([h.state.error, h.state.readError, h.state.retryContent, h.state.question !== null, deals], ['LAB_RANGE_EMPTY', null, null, true, 2],
    'the change voided the old retry, and the tab was read again: no button left that does nothing');
  // A deal whose answer was lost keeps its retry when the connection is back.
  let down = true;
  const t = await solvedPage({ '/api/lab/deal': () => (down ? new Error('network') : { ok: true, question: QUESTION, solve: done }), '/api/lab/gate': { ok: true, locked: false } }, 'trainer');
  assert.deepEqual([t.state.readError, t.state.lost, t.state.retryContent !== null, t.state.question], ['CONNECTION', true, true, null]);
  down = false;
  await t.controller.checkGate();
  assert.deepEqual([t.state.lost, t.state.readError, t.state.retryContent !== null], [false, null, true], 'the banner goes; the way to get the question stays');
  t.controller.retryRead();
  await flush();
  assert.deepEqual([t.state.question !== null, t.state.retryContent], [true, null]);
  // A trainer notice does not follow the user to the spot tab; a hand's notice does not outlive the next hand.
  let empty = true;
  let locked = true;
  const n = await solvedPage({ '/api/lab/deal': () => (empty ? { ok: false, code: 'LAB_NO_QUESTION' } : { ok: true, question: QUESTION, solve: done }),
    '/api/lab/hand': () => (locked ? { ok: false, code: 'LOCKED' } : HAND) });
  await n.controller.setMode('trainer');
  assert.equal(n.state.readError, 'LAB_NO_QUESTION');
  await n.controller.setMode('spot');
  assert.deepEqual([n.state.readError, n.state.retryContent, n.state.node !== null], [null, null, true]);
  await n.controller.openHand('gA', 3);
  assert.deepEqual([n.state.error, n.state.retry !== null], ['LOCKED', true]);
  locked = false;
  await n.controller.openHand('gB', 3);
  assert.deepEqual([n.state.error, n.state.retry, n.state.hand.gameId], [null, null, 'gB']);
});

test('a read that was left behind and comes back "the solve moved on" says nothing on the tab that is open', async () => {
  const slow = deferred();
  let revision = 60;
  const h = await solvedPage({ '/api/lab/node': (body) => (body.path.length ? slow.promise : { ok: true, node: ROOT, solve: at(revision) }),
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? at(revision) : running }),
    '/api/lab/deal': (body) => ({ ok: true, question: QUESTION, solve: at(body.revision) }) });
  const reading = h.controller.descend(1);
  await flush();
  const leaving = h.controller.setMode('trainer');
  revision = 120;
  slow.resolve({ ok: false, code: 'LAB_STALE' });
  await Promise.all([reading, leaving]);
  await h.controller.settled();
  assert.equal(h.states.some((state) => state.mode === 'trainer' && state.readError), false, 'no notice of the abandoned read');
  assert.deepEqual([h.state.solve.revision, h.state.question.revision, h.state.stalled], [120, 120, false], 'the solve was looked at, and the trainer has a question of the revision that stands');
  assert.equal(h.states.some((state) => state.question && state.solve && state.question.revision !== state.solve.revision), false);
});

test('"more" belongs to the tab and the hand that show the solve', async () => {
  const h = harness(usual({ '/api/lab/hand': (body, path) => ({ ...HAND, gameId: path.includes('game=gB') ? 'gB' : 'gA' }), '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT, hero: HERO } }));
  await h.controller.start();
  await h.controller.openHand('gA', 3);
  await h.controller.pick('d1', 'light');
  await h.tick();
  assert.deepEqual([h.controller.onItsTab(), h.state.mine !== null], [true, true]);
  const starts = () => h.posts('/api/lab/solve').filter((request) => request.method === 'POST').length;
  const before = starts();
  await h.controller.openHand('gB', 3);
  assert.equal(h.controller.onItsTab(), false);
  await h.controller.more();
  await h.controller.setMode('spot');
  await h.controller.more();
  assert.equal(starts(), before, 'hand gA\'s solve is not continued from under hand gB, nor from a preset tab');
  await h.controller.openHand('gA', 3);
  await h.controller.more();
  assert.equal(starts(), before + 1);
});

test('two failures, two buttons: the read\'s retry reads, the change\'s retry changes', async () => {
  let spots = 0;
  let deals = 0;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : spots === 2 ? { ok: false, code: 'LOCKED' } : SPOT_B; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : { ok: true, solve: body.spotId === SPOT_B.spotId ? runningB : running }),
    '/api/lab/deal': () => { deals += 1; return deals === 1 ? { ok: false, code: 'LAB_NO_QUESTION' } : { ok: true, question: QUESTION, solve: done }; } }));
  await h.controller.start();
  await h.controller.build({ seated: 6 });
  await h.tick();
  // Spot B cannot be made just now; then a question on A, which is still on screen, does not come up.
  await h.controller.build({ seated: 7 });
  await h.controller.setMode('trainer');
  assert.deepEqual([h.state.error, h.state.readError, h.state.retry !== null, h.state.retryContent !== null, h.state.spot.spotId], ['LOCKED', 'LAB_NO_QUESTION', true, true, SPOT.spotId]);
  const before = h.requests.length;
  h.controller.retryRead();
  await flush();
  assert.deepEqual(h.requests.slice(before).map((request) => [request.path, request.body]), [['/api/lab/deal', { solveId: A, revision: 60 }]], 'the question on A, and nothing else: no spot, no replacement');
  assert.deepEqual([h.state.question.solveId, h.state.retry !== null, h.state.retryContent, h.state.spot.spotId, h.state.error, h.state.readError], [A, true, null, SPOT.spotId, 'LOCKED', null],
    'the change\'s notice stays with the change\'s retry');
  h.controller.retryChange();
  await flush();
  assert.deepEqual([h.state.spot.spotId, h.posts('/api/lab/spot').at(-1).body, h.state.retry], [SPOT_B.spotId, { seated: 7 }, null]);
});

test('a read made for a tab that was left says nothing on the tab that was opened', async () => {
  const slow = deferred();
  const h = await solvedPage({ '/api/lab/node': (body) => (body.path.length ? slow.promise : { ok: true, node: ROOT, solve: done }) });
  const reading = h.controller.descend(1);
  await flush();
  const leaving = h.controller.setMode('trainer');
  slow.resolve({ ok: false, code: 'LOCKED' });
  await Promise.all([reading, leaving]);
  assert.deepEqual([h.state.mode, h.state.readError, h.state.retryContent, h.state.question !== null], ['trainer', null, null, true], 'no error and no retry of the node on the trainer tab');
  assert.equal(h.states.some((state) => state.mode === 'trainer' && (state.error || state.readError || state.retryContent)), false);
  // A question dealt by itself for the trainer tab is not put there if the tab was left and come back to meanwhile.
  const firstDeal = deferred();
  let deals = 0;
  const t = harness(usual({ '/api/lab/deal': () => { deals += 1; return deals === 1 ? firstDeal.promise : { ok: true, question: { ...QUESTION, hand: ['Qc', 'Qd'] }, solve: done }; } }));
  await t.controller.start();
  await t.controller.setMode('trainer');
  await t.controller.build({});
  const polling = t.tick();
  await flush();
  const away = t.controller.setMode('spot');
  const back = t.controller.setMode('trainer');
  firstDeal.resolve({ ok: true, question: QUESTION, solve: done });
  await Promise.all([polling, away, back]);
  assert.deepEqual([t.state.question.hand, deals], [['Qc', 'Qd'], 2]);
  assert.equal(t.states.some((state) => state.question?.hand[0] === 'Ah'), false, 'the abandoned question was never painted');
});

test('a hand asked for while another list is on its way: only the last one is listed, and a spot is shown under its own hand only', async () => {
  const slowA = deferred();
  const h = harness(usual({ '/api/lab/hand': (body, path) => (path.includes('game=gA') ? slowA.promise : { ...HAND, gameId: 'gB' }),
    '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT, hero: HERO } }));
  await h.controller.start();
  const a = h.controller.openHand('gA', 3);
  await flush();
  const b = h.controller.openHand('gB', 3);
  slowA.resolve({ ...HAND, gameId: 'gA' });
  await Promise.all([a, b]);
  assert.equal(h.state.hand.gameId, 'gB');
  assert.equal(h.states.some((state) => state.hand?.gameId === 'gA'), false, 'the overtaken list was never painted');
  // A decision of gB is solved and compared; then another hand is listed: the comparison is not shown under it.
  await h.controller.pick('d1', 'light');
  await h.tick();
  assert.ok(h.state.mine);
  const grades = h.posts('/api/lab/grade').length;
  slowA.resolve();
  await h.controller.openHand('gC', 3);
  await h.controller.settled();
  assert.deepEqual([h.state.hand.gameId, h.state.spot.origin.gameId, h.posts('/api/lab/grade').length], ['gC', 'gB', grades], 'no comparison is read for a spot of another hand');
  await h.controller.openHand('gB', 3);
  await h.controller.settled();
  assert.ok(h.state.mine, 'under its own hand it is there');
});

test('a first start whose answer was lost can be made again for the same spot; "more" on a refreshed solve is not lost; a failed change gives the tab back', async () => {
  let lost = true;
  const h = harness(usual({ '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: done } : lost ? (lost = false, new Error('network')) : { ok: true, solve: running }) }));
  await h.controller.start();
  await h.controller.build({});
  assert.deepEqual([h.state.error, h.state.lost, h.state.retry !== null, h.state.solve, h.state.spot.spotId], ['CONNECTION', true, true, null, SPOT.spotId]);
  h.controller.retryChange();
  await flush();
  assert.deepEqual([h.state.solve.state, h.state.lost, h.state.error, h.posts('/api/lab/spot').length, h.posts('/api/lab/solve').at(-1).body], ['running', false, null, 1, { spotId: SPOT.spotId }],
    'the same spot, started again: the service finds the solve it may already have begun');
  // A failed change that voided a selection: the tab reads again.
  let spots = 0;
  const nextDeal = deferred();
  let deals = 0;
  const t = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : { ok: false, code: 'LAB_RANGE_EMPTY' }; },
    '/api/lab/deal': () => { deals += 1; return deals === 2 ? nextDeal.promise : { ok: true, question: { ...QUESTION, hand: deals === 1 ? ['Ah', 'Kh'] : ['Qc', 'Qd'] }, solve: done }; } }));
  await t.controller.start();
  await t.controller.setMode('trainer');
  await t.controller.build({});
  await t.tick();
  await t.controller.answer(1);
  const next = t.controller.deal();
  await flush();
  const building = t.controller.build({ board: 'x' });
  nextDeal.resolve({ ok: true, question: { ...QUESTION, hand: ['2c', '2d'] }, solve: done });
  await Promise.all([next, building]);
  await t.controller.settled();
  assert.deepEqual([t.state.error, t.state.spot.spotId, t.state.question.hand, t.state.busy], ['LAB_RANGE_EMPTY', SPOT.spotId, ['Qc', 'Qd'], false],
    'the deal the change voided is not shown; the tab has a question again');
});

test('a painter that throws does not leave the page stuck', async () => {
  const h = harness(usual());
  await h.controller.start();
  h.painter.fail = new Error('paint');
  await h.controller.build({});
  assert.deepEqual([h.paintErrors.length, h.state.busy, h.state.starting, h.state.solve.state], [1, false, false, 'running']);
  await h.tick();
  assert.ok(h.state.node);
  // Leaving between an answer and its use schedules nothing.
  const starting = deferred();
  const h2 = harness(usual({ '/api/lab/solve': () => starting.promise.then((answer) => { h2.controller.dispose(); return answer; }) }));
  await h2.controller.start();
  const begun = h2.controller.build({});
  await flush();
  starting.resolve({ ok: true, solve: running });
  await begun;
  assert.equal(h2.timers.length, 0);
});

// ---- round ten ---------------------------------------------------------------------------------------------------
test('the cover comes a minute after the gate last said "open", whenever the checks happen to come round', async () => {
  const h = await solvedPage({ '/api/lab/gate': { ok: true, locked: false, retry: true } });
  // The root came through the gate at this moment. Checks come every 30 s, the first one a second from now, and
  // every one of them is answered "ask again".
  h.elapse(1_000);
  await h.controller.checkGate();
  h.elapse(30_000);
  await h.controller.checkGate();
  assert.equal(h.state.veiled, false, '31 seconds: still within the minute');
  h.elapse(28_999);
  assert.equal(h.state.veiled, false, 'a millisecond short of the minute');
  h.elapse(1);
  assert.equal(h.state.veiled, true, 'at the minute, not at the next check (which would be at 61 s, or 91 s)');
  assert.equal(h.states.at(-1).veiled, true, 'and it was painted');
  // A content answer moves the minute.
  const t = await solvedPage({ '/api/lab/gate': { ok: true, locked: false } });
  t.elapse(50_000);
  await t.controller.descend(1);
  t.elapse(50_000);
  assert.equal(t.state.veiled, false, '50 s after the last content that came through');
  t.elapse(10_000);
  assert.equal(t.state.veiled, true);
  await t.controller.checkGate();
  assert.equal(t.state.veiled, false);
  // One timer is armed at a time, and none is left behind by a page that was left.
  assert.equal(t.deadlines.size, 1);
  const d = await solvedPage();
  assert.equal(d.deadlines.size, 1, 'each answer through the gate re-arms the one timer; the one before it is cancelled');
  d.controller.dispose();
  assert.equal(d.deadlines.size, 0, 'cancelled on leaving');
  // The timer is the minute: when it fires it covers, whatever a clock would say (a wall clock can be set back).
  const w = await solvedPage({ '/api/lab/gate': { ok: true, locked: false, retry: true } });
  w.clock.now -= 10_000;
  w.fireDeadlines();
  assert.deepEqual([w.state.veiled, w.states.at(-1).veiled, w.deadlines.size], [true, true, 0]);
});

test('a lock that arrives after the page came back does not take the cover off what is made next', async () => {
  const held = [];
  let spots = 0;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : SPOT_B; }, '/api/lab/gate': () => { const gate = deferred(); held.push(gate); return gate.promise; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: path.includes(A) ? done : doneB } : { ok: true, solve: body.spotId === SPOT_B.spotId ? doneB : running }) }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  // An old check is out; another spot is queued; the page goes out of view and comes back.
  const old = h.controller.checkGate();
  await flush();
  const building = h.controller.build({});
  const returning = h.controller.resume();
  assert.equal(h.state.veiled, true);
  // The old check found a run open. The run ends; the queued spot is made (the service lets it through).
  held[0].resolve({ ok: true, locked: true, code: 'GRID_LOCKED' });
  await old;
  await building;
  assert.deepEqual([h.state.veiled, h.state.locked, h.state.spot?.spotId, h.state.node], [true, false, SPOT_B.spotId, null], 'the new spot is there, under the cover, unread');
  // The check made on return could not get the drill lock: the cover stays.
  await flush();
  held[1].resolve({ ok: true, locked: false, retry: true });
  await returning;
  assert.deepEqual([h.state.veiled, h.state.gateUnknown, h.state.node], [true, true, null]);
  const from = h.states.findIndex((state) => state.veiled);
  assert.equal(h.states.slice(from).some((state) => !state.veiled), false, 'from the return on, nothing was uncovered');
  const next = h.controller.checkGate();
  await flush();
  held[2].resolve({ ok: true, locked: false });
  await next;
  await h.controller.settled();
  assert.deepEqual([h.state.veiled, h.state.node !== null], [false, true]);
});

test('a continuation that is refused leaves a running solve watched, however often it is tried', async () => {
  let state = 'done';
  let polls = 0;
  const h = harness(usual({ '/api/lab/solve': (body, path) => {
    if (path.includes('?')) { polls += 1; return { ok: true, solve: state === 'done' ? done : state === 'running' ? { ...running, iteration: 80, revision: 80, target: 400 } : at(400) }; }
    return body.iterations ? { ok: false, code: 'LAB_BUSY' } : { ok: true, solve: running };
  }, '/api/lab/node': () => (state === 'done' ? { ok: true, node: ROOT, solve: done } : state === 'running' ? { ok: false, code: 'LAB_NOT_READY' } : { ok: true, node: { ...ROOT, tag: 'r400' }, solve: at(400) }) }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  // "More" is refused; a retry is on offer. Another tab then continues the solve.
  await h.controller.more();
  await h.controller.settled();
  assert.deepEqual([h.state.error, h.state.retry !== null, h.state.node !== null], ['LAB_BUSY', true, true]);
  state = 'running';
  await h.controller.descend(1);
  await h.controller.settled();
  assert.deepEqual([h.state.solve.state, h.timers.length], ['running', 1], 'the read found the solve running: it is watched');
  // The retry is pressed and refused again: the solve is still running and still watched.
  h.controller.retryChange();
  await h.controller.settled();
  assert.deepEqual([h.state.solve.state, h.state.stalled, h.timers.length, h.state.error], ['running', false, 1, 'LAB_BUSY']);
  state = 'finished';
  await h.tick();
  assert.deepEqual([h.state.solve.revision, h.state.node.tag], [400, 'r400'], 'the watch saw it finish');
});

test('an abandoned read that found the solve moved on: the solve is looked at before the open tab reads from it, and says nothing if that look fails', async () => {
  // The worker's rule: a read of another revision than the one the solve is at is refused.
  const service = (h, revisionOf, lookFails) => ({
    '/api/lab/node': (body) => (body.path.length ? h.slow.promise : { ok: true, node: ROOT, solve: at(revisionOf()) }),
    '/api/lab/solve': (body, path) => (!path.includes('?') ? { ok: true, solve: running } : lookFails() ? new Error('network') : { ok: true, solve: at(revisionOf()) }),
    '/api/lab/deal': (body) => (body.revision === revisionOf() ? { ok: true, question: QUESTION, solve: at(body.revision) } : { ok: false, code: 'LAB_STALE' }) });
  const run = async (lookFails) => {
    let revision = 60;
    let failing = false;
    const box = { slow: deferred() };
    const h = harness(usual(service(box, () => revision, () => failing)));
    await h.controller.start();
    await h.controller.build({});
    await h.tick();
    const reading = h.controller.descend(1);
    await flush();
    const leaving = h.controller.setMode('trainer');
    revision = 120;
    failing = lookFails;
    box.slow.resolve({ ok: false, code: 'LAB_STALE' });
    await Promise.all([reading, leaving]);
    await h.controller.settled();
    return h;
  };
  const h = await run(false);
  assert.deepEqual(h.posts('/api/lab/deal').map((request) => request.body.revision), [120], 'the trainer never read from the revision that was gone');
  assert.deepEqual([h.state.solve.revision, h.state.question.revision, h.state.stalled], [120, 120, false]);
  assert.equal(h.states.some((state) => state.mode === 'trainer' && (state.readError || state.progressError)), false, 'no notice of any of it on the trainer tab');
  // The quiet look fails: nothing is said about that; the trainer's own read then finds out, in the open.
  const f = await run(true);
  assert.deepEqual(f.posts('/api/lab/deal').map((request) => request.body.revision), [60, 60], 'it read with what it had, was told "moved on" twice, and stopped');
  assert.deepEqual([f.state.stalled, f.state.readError, f.timers.length], [true, 'LAB_STALE', 0]);
  assert.equal(f.states.some((state) => state.mode === 'trainer' && state.progressError && !state.readError), false,
    'the failed look on the side was never the first thing the trainer tab said: its own read was');
});

test('a progress failure stays with the solve across tabs; a class\'s retry does not follow to the opponent view; a different failure is not "moved on" twice', async () => {
  let polls = 0;
  const h = harness(usual({ '/api/lab/solve': (body, path) => { if (!path.includes('?')) return { ok: true, solve: running }; polls += 1; return polls === 1 ? new Error('network') : { ok: true, solve: done }; } }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.deepEqual([h.state.progressError, h.timers.length], ['CONNECTION', 1]);
  await h.controller.setMode('trainer');
  await h.controller.setMode('spot');
  assert.equal(h.state.progressError, 'CONNECTION', 'the solve\'s progress is still unread, whatever tab is open');
  await h.tick();
  assert.deepEqual([h.state.progressError, h.state.node !== null], [null, true]);
  // A class's combos could not be read; the other view has no use for them.
  let busy = true;
  const v = await solvedPage({ '/api/lab/node': (body) => (body.detail && busy ? { ok: false, code: 'LOCKED' } : { ok: true, node: ROOT, solve: done }) });
  await v.controller.select('AKs');
  assert.deepEqual([v.state.readError, v.state.retryContent !== null], ['LOCKED', true]);
  v.controller.setView('opponent');
  assert.deepEqual([v.state.readError, v.state.retryContent, v.state.view], [null, null, 'opponent']);
  // "Moved on", then "busy", then the user's retry answered "moved on": one in a row, not two.
  const answers = ['LAB_STALE', 'LOCKED', 'LAB_STALE'];
  let reads = 0;
  const c = await solvedPage({ '/api/lab/node': (body) => { if (!body.path.length && reads === 0) { reads += 1; return { ok: true, node: ROOT, solve: done }; } const code = answers.shift(); return code ? { ok: false, code } : { ok: true, node: { ...ROOT, tag: 'ok' }, solve: done }; } });
  await c.controller.descend(1);
  await c.controller.settled();
  assert.deepEqual([c.state.stalled, c.state.readError, c.state.retryContent !== null], [false, 'LOCKED', true]);
  c.controller.retryRead();
  await c.controller.settled();
  assert.deepEqual([c.state.stalled, c.state.readError, c.state.node?.tag], [false, null, 'ok'], 'the page did not give up: the reads were not two "moved on" in a row');
});

// ---- round eleven ------------------------------------------------------------------------------------------------
test('what was read from a revision that is gone leaves the screen at once, and the solve is looked at until the service has been heard', async () => {
  // The spot tab holds the root of revision 60. The trainer's deal is out when the user goes back to the spot tab;
  // the solve has moved on, the deal comes back "moved on", and the look on the side fails.
  const slowDeal = deferred();
  let revision = 60;
  let down = false;
  const roots = [];
  const h = harness(usual({ '/api/lab/solve': (body, path) => (!path.includes('?') ? { ok: true, solve: running } : down ? new Error('network') : { ok: true, solve: at(revision) }),
    '/api/lab/node': (body) => { roots.push(body.revision); return body.revision === revision ? { ok: true, node: { ...ROOT, tag: `r${body.revision}` }, solve: at(revision) } : { ok: false, code: 'LAB_STALE' }; },
    '/api/lab/deal': () => slowDeal.promise, '/api/lab/gate': { ok: true, locked: false } }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.equal(h.state.node.tag, 'r60');
  const toTrainer = h.controller.setMode('trainer');
  await flush();
  const toSpot = h.controller.setMode('spot');
  revision = 120;
  down = true;
  slowDeal.resolve({ ok: false, code: 'LAB_STALE' });
  await Promise.all([toTrainer, toSpot]);
  await h.controller.settled();
  const from = h.states.length;
  // The spot tab read its root again with what it had, was told "moved on" twice (its looks at the solve failing
  // too), and stopped: nothing of revision 60 is on screen, and the way on is "look again".
  assert.deepEqual([h.state.node, h.state.stalled, h.state.readError, h.timers.length], [null, true, 'LAB_STALE', 0]);
  // The connection is back. Gate checks come and go, tabs are opened: none of that brings revision 60 back.
  down = false;
  await h.controller.checkGate();
  await h.controller.setMode('trainer');
  await h.controller.setMode('spot');
  await h.controller.settled();
  assert.deepEqual([h.state.node, h.state.stalled], [null, true]);
  await h.controller.recheck();
  assert.deepEqual([h.state.solve.revision, h.state.node?.tag, h.state.stalled], [120, 'r120', false], 'the root of the revision that stands');
  const afterStale = h.states.slice(h.states.findIndex((state, k) => k > 0 && state.node === null && h.states[k - 1].node?.tag === 'r60'));
  assert.equal(afterStale.some((state) => state.node?.tag === 'r60'), false, 'once it was known to be stale, the revision-60 root was never painted again');
  assert.ok(from > 0);
});

test('a lock found on return is lifted, notice and all, by the check that finds the run over', async () => {
  let answer = { ok: true, locked: true, code: 'GRID_LOCKED' };
  const h = harness(usual({ '/api/lab/gate': () => answer }));
  await h.controller.start();
  await h.controller.resume();
  assert.deepEqual([h.state.locked, h.state.veiled, h.state.error], [true, true, 'GRID_LOCKED']);
  // The periodic check keeps asking although nothing is on screen; then the run is over.
  await h.controller.checkGate();
  assert.equal(h.requests.filter((request) => request.path === '/api/lab/gate').length, 2);
  answer = { ok: true, locked: false };
  await h.controller.checkGate();
  assert.deepEqual([h.state.locked, h.state.veiled, h.state.error], [false, false, null]);
  // An ordinary lock, found while the page was in view, ends the same way; a change's own notice is not touched.
  const g = await solvedPage({ '/api/lab/gate': () => answer });
  answer = { ok: true, locked: true, code: 'GRID_LOCKED' };
  await g.controller.checkGate();
  assert.deepEqual([g.state.locked, g.state.spot], [true, null]);
  answer = { ok: true, locked: false };
  await g.controller.checkGate();
  assert.deepEqual([g.state.locked, g.state.error, g.state.spot], [false, null, null]);
});

test('a class\'s combos are read for the strategy view: an answer that comes after the view was changed leaves nothing there', async () => {
  const slow = deferred();
  const h = await solvedPage({ '/api/lab/node': (body) => (body.detail ? slow.promise : { ok: true, node: ROOT, solve: done }) });
  const reading = h.controller.select('AA');
  await flush();
  h.controller.setView('opponent');
  slow.resolve({ ok: false, code: 'LOCKED' });
  await reading;
  assert.deepEqual([h.state.readError, h.state.retryContent, h.state.detail], [null, null, null], 'no notice and no retry on the opponent view');
  // The same in a trainer answer.
  const slow2 = deferred();
  const t = await solvedPage({ '/api/lab/node': () => slow2.promise }, 'trainer');
  await t.controller.answer(1);
  const detail = t.controller.selectFeedback('KK');
  await flush();
  t.controller.setView('opponent');
  slow2.resolve({ ok: true, node: { ...NODE, detail: [{ cls: 'KK' }] }, solve: done });
  await detail;
  assert.deepEqual([t.state.feedbackDetail, t.state.readError, t.state.retryContent], [null, null, null]);
});

test('a poll that was queued for a watch that was since restarted is not made; a finished solve is not polled', async () => {
  const gate = deferred();
  let progress = 'running';
  let more = 0;
  const h = harness(usual({ '/api/lab/gate': () => gate.promise,
    '/api/lab/solve': (body, path) => { if (path.includes('?')) return { ok: true, solve: progress === 'running' ? running : done }; if (body.iterations) { more += 1; return { ok: false, code: 'LAB_BUSY' }; } return { ok: true, solve: running }; } }));
  await h.controller.start();
  await h.controller.build({});
  assert.deepEqual([h.state.solve.state, h.timers.length], ['running', 1]);
  // Something slow holds the queue; a change is queued behind it; then the old poll timer fires and queues its poll.
  const checking = h.controller.checkGate();
  await flush();
  const again = h.controller.solve({ iterations: 500 });
  const oldPoll = h.tick();
  progress = 'done';
  gate.resolve({ ok: true, locked: false });
  await Promise.all([checking, again, oldPoll]);
  await h.controller.settled();
  // The change was refused and restarted the watch; the old poll, queued behind it, was not made.
  assert.deepEqual([more, h.polls().length, h.timers.length, h.state.solve.state], [1, 0, 1, 'running']);
  await h.tick();
  assert.deepEqual([h.polls().length, h.state.solve.state, h.timers.length, h.state.node !== null], [1, 'done', 0, true], 'one poll saw it finish, and nothing is scheduled after that');
});

test('"moved on", then a failure of a read nobody waits for, then "moved on": one in a row', async () => {
  const slowNode = deferred();
  let nodes = 0;
  let deals = 0;
  const h = await solvedPage({ '/api/lab/node': () => { nodes += 1; return nodes === 1 ? { ok: true, node: ROOT, solve: done } : nodes === 2 ? { ok: false, code: 'LAB_STALE' } : slowNode.promise; },
    '/api/lab/deal': () => { deals += 1; return deals === 1 ? { ok: false, code: 'LAB_STALE' } : { ok: true, question: QUESTION, solve: done }; } });
  // A node read is answered "moved on"; the read that follows it is still out when the tab is changed, and fails.
  const reading = h.controller.descend(1);
  await flush();
  await flush();
  const leaving = h.controller.setMode('trainer');
  slowNode.resolve({ ok: false, code: 'LOCKED' });
  await Promise.all([reading, leaving]);
  await h.controller.settled();
  assert.deepEqual([h.state.stalled, h.state.question !== null, deals], [false, true, 2], 'the trainer\'s first "moved on" is not the second in a row');
});

// ---- round twelve ------------------------------------------------------------------------------------------------
// A service that holds the worker's rule: a read of another revision than the one the solve is at is refused.
function movingService(box) {
  const stale = () => ({ ok: false, code: box.state === 'running' ? 'LAB_NOT_READY' : 'LAB_STALE' });
  const fresh = (body) => body.revision === box.revision && box.state === 'done';
  return { '/api/lab/solve': (body, path) => (!path.includes('?') ? { ok: true, solve: running } : { ok: true, solve: box.state === 'running' ? { ...running, iteration: box.revision, revision: box.revision } : at(box.revision) }),
    '/api/lab/node': (body) => { const answer = fresh(body) ? { ok: true, node: { ...ROOT, tag: `r${body.revision}`, detail: body.detail ? [{ cls: body.detail }] : undefined }, solve: at(box.revision) } : stale();
      return body.detail && box.hold ? box.hold.promise.then(() => (fresh(body) ? answer : stale())) : answer; },
    '/api/lab/deal': (body) => (fresh(body) ? { ok: true, question: { ...QUESTION, tag: `q${body.revision}` }, solve: at(box.revision) } : stale()),
    '/api/lab/grade': (body) => (fresh(body) ? { ok: true, grade: { ...graded({ action: body.action }), from: body.revision }, solve: at(box.revision) } : stale()),
    '/api/lab/gate': { ok: true, locked: false } };
}
// No state painted after `from` shows content beside a solve of another revision.
const neverStale = (h, from) => h.states.slice(from).every((state) => !state.solve || ((!state.node || state.node.tag === `r${state.solve.revision}`)
  && (!state.question || state.question.revision === state.solve.revision) && (!state.mine || state.mine.from === state.solve.revision)
  && (!state.feedback || state.feedback.from === state.solve.revision)));
// The first state painted after `from` shows nothing that was read from a solve.
const emptiedAt = (h, from) => { const state = h.states[from]; return state.node === null && state.question === null && state.feedback === null && state.mine === null && state.feedbackRows === null; };

test('a tab emptied because its revision was gone is read again by itself: another class clicked, the view changed, a solve that runs on', async () => {
  // Class AA is being read when KK is clicked; another tab has continued the solve to 120.
  const box = { revision: 60, state: 'done', hold: deferred() };
  const h = harness(usual(movingService(box)));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  assert.equal(h.state.node.tag, 'r60');
  const aa = h.controller.select('AA');
  await flush();
  const kk = h.controller.select('KK');
  box.revision = 120;
  const from = h.states.length;
  box.hold.resolve();
  await Promise.all([aa, kk]);
  await h.controller.settled();
  assert.deepEqual([h.state.solve.revision, h.state.node?.tag, h.state.stalled, h.state.readError], [120, 'r120', false, null], 'the root of the revision that stands, with no click needed');
  assert.equal(neverStale(h, from), true);
  assert.equal(h.states[from].node, null, 'the revision-60 root was gone at the first paint after the answer');
  // The same click sequence when the solve is still running elsewhere: the page watches it, and reads when it stands.
  const run = { revision: 60, state: 'done', hold: deferred() };
  const r = harness(usual(movingService(run)));
  await r.controller.start();
  await r.controller.build({});
  await r.tick();
  const first = r.controller.select('AA');
  await flush();
  r.controller.setView('opponent');
  run.state = 'running';
  run.revision = 80;
  const emptied = r.states.length;
  run.hold.resolve();
  await first;
  await r.controller.settled();
  assert.equal(emptiedAt(r, emptied), true, 'the revision-60 root was gone at the first paint after the answer');
  assert.deepEqual([r.state.node, r.state.solve.state, r.timers.length, r.state.stalled], [null, 'running', 1, false], 'emptied, and watched: not left "loading" with nothing going on');
  run.state = 'done';
  run.revision = 400;
  await r.tick();
  assert.deepEqual([r.state.solve.revision, r.state.node?.tag], [400, 'r400']);
  // A trainer answer: a class's combos are being read when the view is changed.
  const tr = { revision: 60, state: 'done', hold: null };
  const t = harness(usual(movingService(tr)));
  await t.controller.start();
  await t.controller.setMode('trainer');
  await t.controller.build({});
  await t.tick();
  await t.controller.answer(1);
  assert.equal(t.state.feedback.from, 60);
  tr.hold = deferred();
  const detail = t.controller.selectFeedback('KK');
  await flush();
  t.controller.setView('opponent');
  tr.revision = 120;
  const mark = t.states.length;
  tr.hold.resolve();
  await detail;
  await t.controller.settled();
  assert.equal(emptiedAt(t, mark), true, 'the answered question and its feedback were gone at the first paint after the answer');
  assert.deepEqual([t.state.feedback, t.state.question?.tag, t.state.solve.revision, t.state.stalled], [null, 'q120', 120, false], 'a new question from the revision that stands');
  assert.equal(neverStale(t, mark), true);
});

test('the look that is owed after an abandoned "moved on" is made before the next read, until the service has been heard', async () => {
  const box = { revision: 60, state: 'done', hold: deferred() };
  let polls = 0;
  const failing = new Set([2, 3]);  // the first quiet look fails, and so does the look after the first refused read
  const service = movingService(box);
  const solve = service['/api/lab/solve'];
  const order = [];
  const h = harness(usual({ ...service,
    '/api/lab/solve': (body, path) => { if (!path.includes('?')) return solve(body, path); polls += 1; order.push('status'); return failing.has(polls) ? new Error('network') : solve(body, path); },
    '/api/lab/node': (body) => { if (!body.detail) order.push(`node@${body.revision}`); return service['/api/lab/node'](body); },
    '/api/lab/deal': (body) => { order.push(`deal@${body.revision}`); return service['/api/lab/deal'](body); } }));
  await h.controller.start();
  await h.controller.build({});
  await h.tick();
  order.length = 0;
  // A class is being read; the trainer tab is opened; the solve has moved on.
  const reading = h.controller.select('AA');
  await flush();
  const leaving = h.controller.setMode('trainer');
  box.revision = 120;
  box.hold.resolve();
  await Promise.all([reading, leaving]);
  await h.controller.settled();
  // The look failed once: the trainer read with what it had and was refused; the look was owed again and made
  // before the next read, which then used the revision that stands.
  assert.deepEqual(order, ['status', 'deal@60', 'status', 'status', 'deal@120'], 'a look before each read until one was heard');
  assert.deepEqual([h.state.question.tag, h.state.solve.revision, h.state.stalled], ['q120', 120, false]);
  // The look that failed after the refused read had armed a poll; the look that then found the solve standing
  // cancelled it: a finished solve is not polled.
  assert.equal(h.states.some((state) => state.progressError === 'CONNECTION'), true, 'the failed look in the open was said');
  assert.equal(h.timers.length, 0, 'no poll is left armed for a solve that stands');
});

// ---- round thirteen ----------------------------------------------------------------------------------------------
test('a read made to recover never goes ahead of a gate check that was waiting', async () => {
  // "More" whose answer is lost: the solve is asked about at once (the write is in doubt), the gate has its turn,
  // then the tab is read.
  const order = [];
  let lost = true;
  const h = await solvedPage({ '/api/lab/solve': (body, path) => { if (path.includes('?')) { order.push('status'); return { ok: true, solve: done }; } if (body.iterations) { order.push('more'); if (lost) { lost = false; return new Error('network'); } } return { ok: true, solve: running }; },
    '/api/lab/node': () => { order.push('node'); return { ok: true, node: ROOT, solve: done }; }, '/api/lab/gate': () => { order.push('gate'); return { ok: true, locked: false }; } });
  order.length = 0;
  const continuing = h.controller.more();
  const checking = h.controller.checkGate();
  await Promise.all([continuing, checking]);
  await h.controller.settled();
  assert.deepEqual(order, ['more', 'status', 'gate', 'node']);
  assert.ok(h.state.node);
  // A class is being read when another is clicked and a gate check queued; the solve has moved on.
  const box = { revision: 60, state: 'done', hold: deferred() };
  const service = movingService(box);
  const seen = [];
  const g = harness(usual({ ...service, '/api/lab/solve': (body, path) => { if (path.includes('?')) seen.push('status'); return service['/api/lab/solve'](body, path); },
    '/api/lab/node': (body) => { if (!body.detail) seen.push(`node@${body.revision}`); return service['/api/lab/node'](body); }, '/api/lab/gate': () => { seen.push('gate'); return { ok: true, locked: false }; } }));
  await g.controller.start();
  await g.controller.build({});
  await g.tick();
  seen.length = 0;
  const aa = g.controller.select('AA');
  await flush();
  const kk = g.controller.select('KK');
  const gate = g.controller.checkGate();
  box.revision = 120;
  box.hold.resolve();
  await Promise.all([aa, kk, gate]);
  await g.controller.settled();
  assert.deepEqual(seen, ['status', 'gate', 'node@120'], 'the look, the gate check that was waiting, then the read');
});

test('one click on "next" is one question, whatever else reads the tab meanwhile', async () => {
  let spots = 0;
  const gate = deferred();
  const order = [];
  const h = await solvedPage({ '/api/lab/spot': () => { spots += 1; order.push('spot'); return spots === 1 ? SPOT : { ok: false, code: 'LAB_RANGE_EMPTY' }; },
    '/api/lab/gate': () => { order.push('gate'); return gate.promise; }, '/api/lab/deal': () => { order.push('deal'); return { ok: true, question: QUESTION, solve: done }; } }, 'trainer');
  await h.controller.answer(1);
  order.length = 0;
  // A spot that cannot be made (its failure queues a read of the tab), a gate check behind it, and "next" pressed
  // while the gate check is out.
  const building = h.controller.build({ board: 'x' });
  const checking = h.controller.checkGate();
  await flush();
  const next = h.controller.deal();
  gate.resolve({ ok: true, locked: false });
  await Promise.all([building, checking, next]);
  await h.controller.settled();
  assert.deepEqual(order, ['spot', 'gate', 'deal'], 'the read of the tab left the question to the click that was waiting');
  assert.ok(h.state.question);
  // A click that loses its premise (the solve was found to have moved on first) still ends in a question.
  const box = { revision: 60, state: 'done', hold: null };
  const t = harness(usual(movingService(box)));
  await t.controller.start();
  await t.controller.setMode('trainer');
  await t.controller.build({});
  await t.tick();
  await t.controller.answer(1);
  const hold = deferred();
  const service = movingService(box);
  box.hold = hold;
  const detail = t.controller.selectFeedback('KK');
  await flush();
  const pressed = t.controller.deal();
  box.revision = 120;
  hold.resolve();
  await Promise.all([detail, pressed]);
  await t.controller.settled();
  assert.deepEqual([t.state.question?.tag, t.state.solve.revision, t.posts('/api/lab/deal').filter((request) => request.body.revision === 120).length], ['q120', 120, 1]);
  assert.equal(typeof service, 'object');
});

test('"the solve is gone" beside a change that waits to be retried; a class queued behind something slow is not read on the other view', async () => {
  let spots = 0;
  let gone = false;
  const h = harness(usual({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : spots === 2 ? { ok: false, code: 'LAB_RECORD_FAILED' } : SPOT_B; },
    '/api/lab/solve': (body, path) => (path.includes('?') ? (gone ? { ok: false, code: 'LAB_NOT_FOUND' } : { ok: true, solve: running }) : { ok: true, solve: body.spotId === SPOT_B.spotId ? runningB : running }) }));
  await h.controller.start();
  await h.controller.build({ seated: 6 });
  await h.controller.build({ seated: 7 });
  assert.deepEqual([h.state.error, h.state.retry !== null, h.state.solve.state, h.timers.length], ['LAB_RECORD_FAILED', true, 'running', 1]);
  gone = true;
  await h.tick();
  assert.deepEqual([h.state.error, h.state.readError, h.state.retry !== null, h.state.solve, h.timers.length], ['LAB_RECORD_FAILED', 'LAB_NOT_FOUND', true, null, 0],
    'each notice in its own place: the button still says what it retries');
  h.controller.retryChange();
  await h.controller.settled();
  assert.deepEqual([h.state.spot.spotId, h.posts('/api/lab/spot').at(-1).body], [SPOT_B.spotId, { seated: 7 }]);
  // A class clicked while a gate check holds the queue, then the opponent view: its combos are never asked for.
  const gate = deferred();
  const v = await solvedPage({ '/api/lab/gate': () => gate.promise });
  const checking = v.controller.checkGate();
  await flush();
  const clicked = v.controller.select('AA');
  v.controller.setView('opponent');
  gate.resolve({ ok: true, locked: false });
  await Promise.all([checking, clicked]);
  await v.controller.settled();
  assert.equal(v.posts('/api/lab/node').filter((request) => request.body.detail).length, 0);
});

// ---- round fourteen ----------------------------------------------------------------------------------------------
test('follow-ups of the last round: one request after a refused "next", a gate check before the read that the uncovering makes, no read while the solve cannot be asked about', async () => {
  // The token has expired: one click on "next" is one request, and the page says so.
  let expired = false;
  const h = await solvedPage({ '/api/lab/deal': () => (expired ? { ok: false, code: 'UNAUTHORIZED' } : { ok: true, question: QUESTION, solve: done }) }, 'trainer');
  await h.controller.answer(1);
  expired = true;
  const before = h.posts('/api/lab/deal').length;
  await h.controller.deal();
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/deal').length - before, h.state.readError, h.state.lost, h.state.question], [1, 'UNAUTHORIZED', true, null]);
  // The cover comes off while another gate check is waiting: that check goes before the read the uncovering makes.
  const gates = [];
  const order = [];
  const g = harness(usual({ '/api/lab/node': () => { order.push('node'); return { ok: true, node: ROOT, solve: done }; },
    '/api/lab/gate': () => { order.push('gate'); const gate = deferred(); gates.push(gate); return gate.promise; } }));
  await g.controller.start();
  // Back in view; the first check cannot get the drill lock. A spot is made and solved under the cover.
  const returning = g.controller.resume();
  await flush();
  gates[0].resolve({ ok: true, locked: false, retry: true });
  await returning;
  await g.controller.build({});
  await g.tick();
  assert.deepEqual([g.state.veiled, g.state.solve.state, g.state.node, order], [true, 'done', null, ['gate']]);
  // A check is out; another one comes round and waits; the first is answered "open".
  const first = g.controller.checkGate();
  await flush();
  const second = g.controller.checkGate();
  gates[1].resolve({ ok: true, locked: false });
  await first;
  await flush();
  gates[2].resolve({ ok: true, locked: false });
  await second;
  await g.controller.settled();
  assert.deepEqual([order, g.state.veiled, g.state.node !== null], [['gate', 'gate', 'gate', 'node'], false, true], 'the check that was waiting went before the read');
  // "More" loses its answer and the look at the solve fails too: nothing is read until the poll has heard the service.
  const seen = [];
  let step = 0;
  const t = await solvedPage({ '/api/lab/solve': (body, path) => {
    if (!path.includes('?')) { if (body.iterations) { seen.push('more'); return new Error('network'); } return { ok: true, solve: running }; }
    step += 1; seen.push('status'); return step === 2 ? new Error('network') : { ok: true, solve: done };
  }, '/api/lab/deal': () => { seen.push('deal'); return { ok: true, question: QUESTION, solve: done }; } }, 'trainer');
  seen.length = 0;
  await t.controller.more();
  await t.controller.settled();
  assert.deepEqual([seen, t.state.question, t.timers.length, t.state.retryContent], [['more', 'status'], null, 1, null], 'no deal on a guess; the watch is armed');
  await t.tick();
  assert.deepEqual([seen, t.state.question !== null, t.state.retryContent], [['more', 'status', 'status', 'deal'], true, null], 'the poll heard the service, and the question is back without a click');
});

// ---- #364: the range editor -----------------------------------------------------------------------------------
test('#364: the editor\'s weights, as they are shown and sent', () => {
  assert.deepEqual([weightLabel(1), weightLabel(0.25), weightLabel(0.0046), weightLabel(0.0001), weightLabel(0)], ['100%', '25%', '0.46%', '0.01%', '0%']);
  // What the service keeps: four decimals, zeros (and what rounds to zero) left out, nothing above 1.
  assert.deepEqual(normalizeDraft({ AA: 1, KK: 0, QQ: 0.00004, JJ: 0.00005, TT: 0.123456, '99': 3 }), { AA: 1, JJ: 0.0001, TT: 0.1235, '99': 1 });
  assert.equal(sameDraft({ AA: 1, KK: 0 }, { AA: 1 }), true);
  assert.equal(sameDraft({ AA: 1 }, { AA: 0.5 }), false);
  assert.equal(sameDraft({ AA: 1 }, { AA: 1, KK: 0.25 }), false);
  assert.equal(rangeSize({ AA: 1, AKs: 1, AKo: 0.5 }), (6 + 4 + 6) / 1326);
  const cells = editorCells({ AA: 1, AKs: 0.25 });
  assert.equal(cells.length, 169);
  assert.deepEqual([cells[0].cls, cells[1].cls, cells[13].cls, cells[168].cls], ['AA', 'AKs', 'AKo', '22']);
  assert.deepEqual([cells[0].weight, cells[1].weight, cells[13].weight], [1, 0.25, 0]);
  assert.equal(cells[1].text, 'AKs 25%');
  assert.match(cells[1].label, /AKs: 가중치 25%/);
  // The summary card says which side's range was edited by hand.
  const lines = (edited) => spotLines({ street: 'river', pot: 5.5, stack: 97.5 }, { origin: 'preset', seated: 6, potType: 'srp', positions: ['BB', 'BTN'], tree: 'standard', lines: [], ranges: { projection: [] }, edited });
  const estimated = '기준표 v3 + 공개 행동 휴리스틱(보정되지 않은 추정)';
  assert.ok(lines(undefined).includes(`레인지: ${estimated}`));
  assert.ok(lines([false, false]).includes(`레인지: ${estimated}`));
  assert.ok(lines([true, false]).includes(`레인지: BB 직접 고침 · BTN ${estimated}`));
  assert.ok(lines([false, true]).includes(`레인지: BB ${estimated} · BTN 직접 고침`));
  assert.ok(lines([true, true]).includes('레인지: 두 쪽 모두 직접 고침'));
  assert.match(labError('LAB_RANGE_EMPTY'), /레인지를 바꿔/);
  assert.match(labError('LAB_TOO_LARGE'), /레인지를 줄이거나/);
  assert.match(LAB_HONESTY_KO, /레인지 편집으로 고쳤다면 직접 고친 값/);
});

const R0 = { AA: 1, KK: 1, AKs: 0.5 };
const R1 = { QQ: 1, AQs: 0.75 };
const E = 'e'.repeat(24);
// The usual service, its preset spot editable: the ranges read through the gate, an edit made a spot of its own.
const editing = (over = {}) => usual({
  '/api/lab/presets': { ok: true, seated: [6], limits: { maxIterations: 1000 }, replay: true, edit: true },
  '/api/lab/spot-ranges': (body) => ({ ok: true, spotId: body.spotId, ranges: [R0, R1], defaults: [R0, R1] }),
  '/api/lab/spot-edit': (body) => ({ ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }),
  '/api/lab/gate': { ok: true, locked: false },
  ...over });

test('#364: the editor is opened by one read through the gate; painting is the page\'s own; the draft is solved as a spot of its own', async () => {
  const h = await solvedPage(editing());
  assert.equal(h.controller.editorOffered(), true);
  await h.controller.openEditor();
  assert.deepEqual(h.posts('/api/lab/spot-ranges').map((request) => request.body), [{ spotId: SPOT.spotId }]);
  assert.deepEqual([h.state.editor.open, h.state.editor.shown, h.state.editor.draft, h.state.editor.defaults], [true, true, [R0, R1], [R0, R1]]);
  assert.equal(h.controller.draftChanged(), false);
  const asked = h.requests.length;
  h.controller.setBrush(0.5);
  h.controller.paintClass('QQ');
  h.controller.setEditorSide(1);
  h.controller.setBrush(0);
  h.controller.paintClass('AQs');
  h.controller.paintClass('not a class');
  h.controller.setBrush(0.3);
  assert.equal(h.requests.length, asked, 'painting, the side and the brush ask nothing');
  assert.deepEqual([h.state.editor.draft, h.state.editor.brush], [[{ ...R0, QQ: 0.5 }, { QQ: 1 }], 0], 'a brush outside the five is not taken');
  h.controller.resetSide();
  assert.deepEqual(h.state.editor.draft, [{ ...R0, QQ: 0.5 }, R1], 'this side back to its defaults');
  assert.equal(h.controller.draftChanged(), true);
  await h.controller.submitEdit();
  assert.deepEqual(h.posts('/api/lab/spot-edit').map((request) => request.body), [{ spotId: SPOT.spotId, ranges: [{ ...R0, QQ: 0.5 }, R1] }]);
  // The edit's spot takes the screen and its solve replaces the one that stood; the editor goes with the old spot.
  assert.deepEqual([h.state.spot.spotId, h.state.spot.context.edited, h.state.editor, h.state.busy], [E, [true, false], null, false]);
  assert.deepEqual(h.requests.at(-1), { path: '/api/lab/solve', method: 'POST', body: { spotId: E, replace: A } });
  // A spot made by an edit is edited further from its own ranges.
  assert.equal(h.controller.editorOffered(), true);
  await h.controller.openEditor();
  assert.deepEqual(h.posts('/api/lab/spot-ranges').at(-1).body, { spotId: E });
});

test('#364: an editor request is sent only while it is still the one wanted, and lets go only of its own wait', async () => {
  const held = deferred();
  let reads = 0;
  let nodeHold = null;
  let nodeEntered = null;
  const h = await solvedPage(editing({
    '/api/lab/spot-ranges': async (body) => { reads += 1; if (reads === 1) await held.promise; return { ok: true, spotId: body.spotId, ranges: [R0, R1], defaults: [R0, R1] }; },
    '/api/lab/node': async (body) => { nodeEntered?.resolve(); if (nodeHold) await nodeHold.promise; return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }; } }));
  // Opened twice while the first read waits: one read. Closed before its answer: the answer paints nothing.
  const first = h.controller.openEditor();
  void h.controller.openEditor();
  await flush();
  assert.equal(reads, 1);
  h.controller.closeEditor();
  held.resolve();
  await first;
  assert.deepEqual([h.state.editor.shown, h.state.editor.open, h.state.editor.draft, h.state.editor.waiting], [false, false, null, null]);
  // Opened again: read again (a grant of its own).
  await h.controller.openEditor();
  assert.equal(reads, 2);
  h.controller.paintClass('22');
  // A submit queued behind a read the user asked for first (in flight: its request has reached the service), the
  // editor closed before its turn: nothing is sent, and the read is the user's.
  nodeHold = deferred();
  nodeEntered = deferred();
  const nodes = h.posts('/api/lab/node').length;
  const read = h.controller.descend(1);
  await nodeEntered.promise;
  const submit = h.controller.submitEdit();
  assert.equal(h.state.editor.waiting?.kind, 'submit');
  // While it waits nothing in the editor changes what it will send.
  h.controller.setEditorSide(1);
  h.controller.setBrush(0.5);
  h.controller.paintClass('33');
  h.controller.resetAll();
  assert.deepEqual([h.state.editor.side, h.state.editor.brush, h.state.editor.draft[0]['33'], h.state.editor.draft[0]['22']], [0, 1, undefined, 1]);
  h.controller.closeEditor();
  nodeHold.resolve();
  nodeHold = null;
  nodeEntered = null;
  await Promise.all([read, submit]);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/spot-edit').length, h.state.spot.spotId, h.state.busy], [0, SPOT.spotId, false]);
  assert.deepEqual(h.posts('/api/lab/node').slice(nodes).map((request) => request.body.path), [[1]]);
  assert.deepEqual([h.state.path, h.state.node.tag], [[1], '1']);
  // The draft stays with its spot: opened again (read again), it is there.
  await h.controller.openEditor();
  assert.deepEqual([reads, h.state.editor.draft[0]['22']], [3, 1]);
});

test('#364: a refused edit, in order — the whole page first, then the spot, then the editor\'s own notice', async () => {
  const cases = [
    ['LAB_RANGE_EMPTY', (h) => {
      assert.deepEqual([h.state.editor.error, h.state.editor.open, h.state.editor.shown, h.state.editor.draft[0]['22']], ['LAB_RANGE_EMPTY', true, true, 1], 'the notice, the draft kept');
      assert.deepEqual([h.state.spot.spotId, h.state.solve.solveId], [SPOT.spotId, A]);
    }, true],
    ...['LAB_BUSY', 'LOCKED', 'LAB_RECORD_FAILED', 'CONNECTION', 'LAB_TOO_LARGE'].map((code) => [code, (h) => {
      assert.deepEqual([h.state.editor.error, h.state.editor.waiting, h.state.editor.draft[0]['22'], h.state.error, h.state.retry], [code, null, 1, null, null], code);
      assert.equal(h.controller.draftChanged(), true);
    }, true]),
    ['LAB_NOT_FOUND', (h) => {
      // The spot is gone from the service: no editor for it any more; the solve on screen stays.
      assert.deepEqual([h.state.editor, h.state.spot.editable, h.state.solve.solveId, h.controller.editorOffered()], [null, false, A, false]);
    }, true],
    ['GRID_LOCKED', (h) => assert.deepEqual([h.state.locked, h.state.spot, h.state.editor], [true, null, null]), false],
    // A lost authorization: nothing the service gave stays (the spot, its solve, the editor), and no retry.
    ['UNAUTHORIZED', (h) => assert.deepEqual([h.state.lost, h.state.editor, h.state.spot, h.state.solve, h.state.retryContent, h.state.error], [true, null, null, null, null, 'UNAUTHORIZED']), false],
  ];
  for (const [code, check, readAgain] of cases) {
    // The tab's first read was refused as busy: a retry is on offer, and nothing of the solve is on screen.
    let nodes = 0;
    let refusing = true;
    const h = await solvedPage(editing({ '/api/lab/spot-edit': (body) => (refusing ? { ok: false, code }
      : { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }),
      '/api/lab/node': (body) => { nodes += 1; return nodes === 1 ? { ok: false, code: 'LAB_BUSY' } : { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }; } }));
    assert.deepEqual([nodes, h.state.node, Boolean(h.state.retryContent)], [1, null, true]);
    await h.controller.openEditor();
    h.controller.paintClass('22');
    await h.controller.submitEdit();
    await h.controller.settled();
    check(h);
    assert.equal(h.state.busy, false, code);
    // The submit took nothing from the tab: the read that failed still waits for its own button, and nothing is
    // read behind the user's back; the button reads it while the page may still ask.
    assert.equal(nodes, 1, code);
    if (readAgain) {
      assert.equal(Boolean(h.state.retryContent), true, code);
      h.controller.retryRead();
      await h.controller.settled();
      assert.deepEqual([nodes, h.state.node !== null], [2, true], code);
    }
    // Where the editor is still there (every refusal but the spot's, a lock and a lost authorization), the same click
    // again sends the same draft once more.
    const stays = !['LAB_NOT_FOUND', 'GRID_LOCKED', 'UNAUTHORIZED'].includes(code);
    assert.equal(Boolean(h.controller.editorOffered() && h.state.editor?.shown), stays, code);
    if (stays) {
      refusing = false;
      await h.controller.submitEdit();
      assert.deepEqual([h.posts('/api/lab/spot-edit').length, h.state.spot.spotId], [2, E], code);
    }
  }
  // A lost authorization on the read that opens the editor: no weight is shown.
  const h = await solvedPage(editing({ '/api/lab/spot-ranges': { ok: false, code: 'FORBIDDEN' } }));
  await h.controller.openEditor();
  assert.deepEqual([h.state.lost, h.state.editor, h.state.spot], [true, null, null]);
  // And one on any other request takes the grant back too.
  let reads = 0;
  const g = await solvedPage(editing({ '/api/lab/node': (body) => { reads += 1; return reads === 1 ? { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done } : { ok: false, code: 'UNAUTHORIZED' }; } }));
  await g.controller.openEditor();
  assert.deepEqual([g.state.lost, g.state.editor.shown], [false, true]);
  await g.controller.descend(1);
  assert.equal(reads, 2);
  assert.deepEqual([g.state.lost, g.state.editor, g.state.spot], [true, null, null]);
});

test('#364: leaving the tab, a cover or another spot takes the grant back; only the user opens the editor again', async () => {
  let spots = 0;
  const h = await solvedPage(editing({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : SPOT_B; } }));
  await h.controller.openEditor();
  h.controller.paintClass('22');
  await h.controller.setMode('trainer');
  assert.deepEqual([h.state.editor.open, h.state.editor.shown, h.controller.editorOffered()], [false, false, false]);
  h.controller.paintClass('33');
  await h.controller.setMode('spot');
  assert.equal(h.state.editor.shown, false, 'not opened again behind the user\'s back');
  await h.controller.openEditor();
  assert.equal(h.posts('/api/lab/spot-ranges').length, 2);
  assert.deepEqual([h.state.editor.draft[0]['22'], h.state.editor.draft[0]['33']], [1, undefined], 'the draft stayed with its spot; nothing was painted closed');
  // The minute the gate's answer covers is over: covered, and the grant goes with it.
  h.elapse(61_000);
  assert.deepEqual([h.state.veiled, h.state.editor.shown, h.controller.editorOffered()], [true, false, false]);
  await h.controller.checkGate();
  assert.deepEqual([h.state.veiled, h.state.editor.shown], [false, false]);
  // Another spot: the editor and its draft belonged to the one before.
  await h.controller.build({ seated: 6 });
  assert.equal(h.state.editor, null);
  await h.controller.openEditor();
  assert.deepEqual([h.posts('/api/lab/spot-ranges').at(-1).body, h.state.editor.draft], [{ spotId: SPOT_B.spotId }, [R0, R1]]);
  // A played hand's spot is not edited, nor is anything while the service does not offer it.
  const plain = await solvedPage(usual());
  assert.equal(plain.controller.editorOffered(), false);
  await plain.controller.openEditor();
  assert.equal(plain.posts('/api/lab/spot-ranges').length, 0);
});

test('#364: an open whose ticket no longer holds at its turn is not sent (so no chart view is on record)', async () => {
  // Behind a gate check: closed, or the tab left, before its turn.
  for (const leave of [(h) => h.controller.closeEditor(), (h) => { void h.controller.setMode('trainer'); }]) {
    const gate = deferred();
    const h = await solvedPage(editing({ '/api/lab/gate': async () => { await gate.promise; return { ok: true, locked: false }; } }));
    const check = h.controller.checkGate();
    const open = h.controller.openEditor();
    assert.equal(h.state.editor.waiting?.kind, 'open');
    leave(h);
    gate.resolve();
    await Promise.all([check, open]);
    await h.controller.settled();
    assert.deepEqual([h.posts('/api/lab/spot-ranges').length, h.state.editor.waiting, h.state.editor.shown], [0, null, false]);
  }
  // Behind the making of another spot: the open was for the spot that went.
  const made = deferred();
  let spots = 0;
  const h = await solvedPage(editing({ '/api/lab/spot': async () => { spots += 1; if (spots === 1) return SPOT; await made.promise; return SPOT_B; } }));
  const building = h.controller.build({ seated: 6 });
  const open = h.controller.openEditor();
  made.resolve();
  await Promise.all([building, open]);
  await h.controller.settled();
  assert.deepEqual([h.state.spot.spotId, h.state.editor, h.posts('/api/lab/spot-ranges').length], [SPOT_B.spotId, null, 0]);
  // Behind a read whose answer says the authorization is gone: the editor's wait is void with it.
  const node = deferred();
  let reads = 0;
  const g = await solvedPage(editing({ '/api/lab/node': async (body) => {
    reads += 1;
    if (reads === 1) return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done };
    await node.promise;
    return { ok: false, code: 'UNAUTHORIZED' };
  } }));
  const read = g.controller.descend(1);
  const opening = g.controller.openEditor();
  node.resolve();
  await Promise.all([read, opening]);
  await g.controller.settled();
  assert.deepEqual([g.state.lost, g.posts('/api/lab/spot-ranges').length, g.state.editor, g.state.spot], [true, 0, null, null]);
});

test('#364: a late answer to an open paints nothing once its grant is gone; a late lock still locks; a spot unknown to the service is not edited', async () => {
  for (const between of ['tab', 'cover', 'close']) {
    const held = deferred();
    const h = await solvedPage(editing({ '/api/lab/spot-ranges': async (body) => { await held.promise; return { ok: true, spotId: body.spotId, ranges: [R0, R1], defaults: [R0, R1] }; } }));
    const open = h.controller.openEditor();
    await flush();
    assert.equal(h.posts('/api/lab/spot-ranges').length, 1, between);
    if (between === 'tab') { void h.controller.setMode('trainer'); void h.controller.setMode('spot'); }
    else if (between === 'cover') h.elapse(61_000);
    else h.controller.closeEditor();
    held.resolve();
    await open;
    await h.controller.settled();
    assert.deepEqual([h.state.editor.shown, h.state.editor.open, h.state.editor.draft, h.state.editor.installed], [false, false, null, null], between);
  }
  const held = deferred();
  const h = await solvedPage(editing({ '/api/lab/spot-ranges': async () => { await held.promise; return { ok: false, code: 'GRID_LOCKED' }; } }));
  const open = h.controller.openEditor();
  await flush();
  h.controller.closeEditor();
  held.resolve();
  await open;
  assert.deepEqual([h.state.locked, h.state.spot, h.state.editor], [true, null, null]);
  // The editor's read finds no such spot: no editor for it any more, and the solve and its node stay on screen.
  const n = await solvedPage(editing({ '/api/lab/spot-ranges': { ok: false, code: 'LAB_NOT_FOUND' } }));
  const root = n.state.node;
  await n.controller.openEditor();
  assert.deepEqual([n.state.editor, n.state.spot.editable, n.state.solve.solveId, n.state.node === root, n.state.error, n.controller.editorOffered()], [null, false, A, true, null, false]);
  // Any other refusal of the read: a notice, closed, and the user opens it again.
  let busy = true;
  const b = await solvedPage(editing({ '/api/lab/spot-ranges': (body) => (busy ? { ok: false, code: 'LAB_BUSY' } : { ok: true, spotId: body.spotId, ranges: [R0, R1], defaults: [R0, R1] }) }));
  await b.controller.openEditor();
  assert.deepEqual([b.state.editor.error, b.state.editor.open, b.state.editor.shown, b.state.editor.waiting, b.state.error], ['LAB_BUSY', false, false, null, null]);
  busy = false;
  await b.controller.openEditor();
  assert.deepEqual([b.state.editor.error, b.state.editor.shown], [null, true]);
});

test('#364: another change that gets ahead of a submit leaves the editor and its draft for another try', async () => {
  // A read held; the submit queued behind it; "more" clicked meanwhile takes `busy` at the click.
  let hold = null;
  let entered = null;
  const h = await solvedPage(editing({ '/api/lab/node': async (body) => { entered?.resolve(); if (hold) await hold.promise; return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }; } }));
  await h.controller.openEditor();
  h.controller.paintClass('22');
  hold = deferred();
  entered = deferred();
  const nodes = h.posts('/api/lab/node').length;
  const read = h.controller.descend(1);
  await entered.promise;
  const submit = h.controller.submitEdit();
  const more = h.controller.more();
  assert.equal(h.state.busy, true, '"more" holds the change slot from its click, with the read still in flight');
  const release = hold;
  hold = null;
  entered = null;
  release.resolve();
  await Promise.all([read, submit, more]);
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/node').slice(nodes, nodes + 1).map((request) => request.body.path), [[1]], 'the held read was the one clicked');
  assert.deepEqual([h.posts('/api/lab/spot-edit').length, h.posts('/api/lab/solve').length], [0, 2], 'no edit; the solve went on');
  assert.deepEqual([h.state.editor.waiting, h.state.editor.draft[0]['22'], h.state.busy, h.controller.draftChanged()], [null, 1, false, true]);
  await h.tick();
  await h.controller.submitEdit();
  assert.deepEqual([h.posts('/api/lab/spot-edit').length, h.state.spot.spotId], [1, E]);
  // A submit, then the making of a spot that is refused: no edit; the editor and the draft are still there.
  let spots = 0;
  const g = await solvedPage(editing({ '/api/lab/spot': () => { spots += 1; return spots === 1 ? SPOT : { ok: false, code: 'LOCKED' }; } }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  const sent = g.controller.submitEdit();
  const building = g.controller.build({ seated: 6 });
  await Promise.all([sent, building]);
  await g.controller.settled();
  assert.deepEqual([g.posts('/api/lab/spot-edit').length, g.state.error, g.state.editor.waiting, g.state.editor.shown, g.state.editor.draft[0]['22']], [0, 'LOCKED', null, true, 1]);
  await g.controller.submitEdit();
  assert.deepEqual([g.posts('/api/lab/spot-edit').length, g.state.spot.spotId], [1, E]);
});

test('#364: the answer to a submit sent before the editor was closed and opened again leaves the new open\'s wait alone', async () => {
  const edit = deferred();
  const second = deferred();
  let reads = 0;
  const h = await solvedPage(editing({ '/api/lab/spot-edit': async () => { await edit.promise; return { ok: false, code: 'LAB_RANGE_EMPTY' }; },
    '/api/lab/spot-ranges': async (body) => { reads += 1; if (reads === 2) await second.promise; return { ok: true, spotId: body.spotId, ranges: [R0, R1], defaults: [R0, R1] }; } }));
  await h.controller.openEditor();
  h.controller.paintClass('22');
  const submit = h.controller.submitEdit();
  await flush();
  assert.equal(h.posts('/api/lab/spot-edit').length, 1);
  h.controller.closeEditor();
  const reopen = h.controller.openEditor();
  edit.resolve();
  await submit;
  await flush();
  // The submit's refusal was for an editor that was closed: no notice, and the new open still waits for its answer.
  assert.deepEqual([h.state.editor.error, h.state.editor.waiting?.kind, reads], [null, 'open', 2]);
  second.resolve();
  await reopen;
  await h.controller.settled();
  assert.deepEqual([h.state.editor.shown, h.state.editor.waiting, h.state.editor.draft[0]['22']], [true, null, 1]);
});

// ---- #364, implementation review round one ------------------------------------------------------------------------
test('#364: a selection made after a submit was clicked is still made when the submit is refused', async () => {
  const gate = deferred();
  let holding = false;
  const h = await solvedPage(editing({ '/api/lab/spot-edit': { ok: false, code: 'LAB_RANGE_EMPTY' },
    '/api/lab/node': (body) => ({ ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }),
    '/api/lab/gate': async () => { if (holding) await gate.promise; return { ok: true, locked: false }; } }));
  await h.controller.openEditor();
  h.controller.paintClass('22');
  const before = h.requests.length;
  holding = true;
  const check = h.controller.checkGate();
  const submit = h.controller.submitEdit();
  const click = h.controller.descend(1);
  gate.resolve();
  await Promise.all([check, submit, click]);
  await h.controller.settled();
  assert.deepEqual(h.requests.slice(before).map((request) => request.path), ['/api/lab/gate', '/api/lab/spot-edit', '/api/lab/node']);
  assert.deepEqual(h.posts('/api/lab/node').at(-1).body.path, [1]);
  assert.deepEqual([h.state.path, h.state.node.tag, h.state.editor.error, h.state.editor.shown, h.state.editor.draft[0]['22']], [[1], '1', 'LAB_RANGE_EMPTY', true, 1]);
});

test('#364: once an authorization is refused — by any answer, one its caller no longer wants, or the keepalive — the weights go and nothing more is sent', async () => {
  // A submit refused, then a gate check queued behind it refused for its authorization: nothing is read after it.
  let first = true;
  let denied = false;
  const held = deferred();
  const h = await solvedPage(editing({
    '/api/lab/node': (body) => { if (first) { first = false; return { ok: false, code: 'LAB_BUSY' }; } return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }; },
    '/api/lab/spot-edit': async () => { await held.promise; return { ok: false, code: 'LAB_RANGE_EMPTY' }; },
    '/api/lab/gate': () => (denied ? { ok: false, code: 'UNAUTHORIZED' } : { ok: true, locked: false }) }));
  assert.equal(Boolean(h.state.retryContent), true, 'the first read was refused as busy');
  await h.controller.openEditor();
  h.controller.paintClass('22');
  const before = h.requests.length;
  const submit = h.controller.submitEdit();
  await flush();
  const check = h.controller.checkGate();
  denied = true;
  held.resolve();
  await Promise.all([submit, check]);
  await h.controller.settled();
  assert.deepEqual(h.requests.slice(before).map((request) => request.path), ['/api/lab/spot-edit', '/api/lab/gate']);
  assert.deepEqual([h.state.lost, h.state.editor, h.state.spot], [true, null, null]);
  // Not a retry, a click, a check or an open: the same credentials would be refused again.
  h.controller.retryRead();
  await h.controller.checkGate();
  await h.controller.openEditor();
  await h.controller.settled();
  assert.equal(h.requests.length, before + 2);
  assert.equal(h.state.editor, null);

  // An answer its caller drops (the selection moved on while it was on its way) still takes the grant back.
  const node = deferred();
  let entered = null;
  let reads = 0;
  const g = await solvedPage(editing({ '/api/lab/node': async (body) => {
    reads += 1;
    if (reads === 1) return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done };
    entered?.resolve();
    await node.promise;
    return { ok: false, code: 'FORBIDDEN' };
  } }));
  await g.controller.openEditor();
  entered = deferred();
  const read = g.controller.descend(1);
  await entered.promise;
  const back = g.controller.back(0);
  const sent = g.requests.length;
  node.resolve();
  await Promise.all([read, back]);
  await g.controller.settled();
  assert.deepEqual([g.state.lost, g.state.editor, g.state.spot, g.requests.length], [true, null, null, sent]);

  // The keepalive's refusal: at once, with no request of the lab's in flight. Its other failures change nothing.
  const k = await solvedPage(editing());
  await k.controller.openEditor();
  k.controller.heard('CONNECTION');
  k.controller.heard('NOT_FOUND');
  assert.deepEqual([k.state.lost, k.state.editor.shown], [false, true]);
  k.controller.heard('UNAUTHORIZED');
  assert.deepEqual([k.state.lost, k.state.editor, k.state.spot], [true, null, null]);
  const asked = k.requests.length;
  await k.controller.descend(1);
  await k.controller.openEditor();
  await k.controller.settled();
  assert.equal(k.requests.length, asked);
});

test('#364: a submit sent before the editor was closed still makes its spot once; disposing takes the grant and any wait back', async () => {
  const edit = deferred();
  const h = await solvedPage(editing({ '/api/lab/spot-edit': async (body) => { await edit.promise; return { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }; } }));
  await h.controller.openEditor();
  h.controller.paintClass('22');
  const submit = h.controller.submitEdit();
  await flush();
  assert.equal(h.posts('/api/lab/spot-edit').length, 1);
  h.controller.closeEditor();
  edit.resolve();
  await submit;
  await h.controller.settled();
  assert.deepEqual([h.state.spot.spotId, h.state.editor, h.posts('/api/lab/spot-edit').length, h.posts('/api/lab/solve').filter((request) => request.body.spotId === E).length], [E, null, 1, 1]);
  // Disposed while open: the grant goes with the page.
  const d = await solvedPage(editing());
  await d.controller.openEditor();
  const gen = d.state.editor.gen;
  d.controller.dispose();
  assert.deepEqual([d.state.editor.open, d.state.editor.shown, d.state.editor.waiting, d.state.editor.gen > gen], [false, false, null, true]);
  // Disposed with an open waiting in the queue: its wait goes too, and nothing is sent.
  const gate = deferred();
  let holding = false;
  const w = await solvedPage(editing({ '/api/lab/gate': async () => { if (holding) await gate.promise; return { ok: true, locked: false }; } }));
  holding = true;
  const check = w.controller.checkGate();
  const open = w.controller.openEditor();
  assert.equal(w.state.editor.waiting?.kind, 'open');
  w.controller.dispose();
  assert.equal(w.state.editor.waiting, null);
  gate.resolve();
  await Promise.all([check, open]);
  assert.deepEqual([w.posts('/api/lab/spot-ranges').length, w.state.editor.shown], [0, false]);
});

// ---- #363: the trainer record ------------------------------------------------------------------------------------
const QID = 'f'.repeat(24);
// The trends as the service sums them up (here: of an empty record).
const summaryOf = (period) => ({ ok: true, ...summarizeTrainer({ status: 'absent' }, { now: Date.parse('2026-12-01T12:00:00.000Z'), period, current: { chart: () => null } }) });
// The usual service, keeping the trainer record: its questions carry an id, answered by it.
const recording = (over = {}) => usual({
  '/api/lab/presets': { ok: true, seated: [6], limits: { maxIterations: 1000 }, replay: true, trainerLog: true },
  '/api/lab/deal': { ok: true, question: { ...QUESTION, questionId: QID }, solve: done },
  '/api/lab/answer': (body) => ({ ok: true, grade: graded({ action: body.action }), recorded: true, solve: done }),
  '/api/lab/trainer-history': (body) => summaryOf(body.period),
  '/api/lab/gate': { ok: true, locked: false },
  ...over });

test('#363: the trends in words: what was compared, what was left out and why, the rows with answers, what the record holds', () => {
  const empty = summaryOf('7d');
  assert.deepEqual(trainerHistoryView(empty), { unavailable: null, headline: '이 기간에 기록된 답이 없습니다.', excluded: null, kinds: [], trees: [], days: [], retention: '남아 있는 답 0개' });
  const ipRiver = (cell) => cell.street === 'river' && cell.potType === 'srp' && cell.seat === 'ip';
  const view = trainerHistoryView({ ...empty,
    totals: { answers: 3, comparable: 2, excluded: { otherVersion: 0, edited: 1, incomparable: 0, unconverged: 0 } },
    metrics: { answers: 2, meanGapShare: 0.02, closeShare: 0.5, bands: { close: 1, clear: 1, wide: 0 } },
    byKind: empty.byKind.map((cell) => (ipRiver(cell) ? { ...cell, answers: 3, comparable: 2, closeShare: 0.5, meanGapShare: 0.02 } : cell)),
    retention: { kept: 5, dropped: 2, lastDroppedAt: '2026-11-01T00:00:00.000Z', oldestKeptAt: '2026-11-20T03:00:00.000Z', skippedRows: 1 } });
  assert.match(view.headline, /^견줄 수 있었던 답 2개 · /);
  assert.match(view.headline, /거의 같음 1 · 차이 있음 1 · 큰 차이 0$/);
  assert.equal(view.excluded, '기록된 답 3개 중 빠진 답: 직접 고친 레인지 1');
  assert.equal(view.kinds.length, 1);
  assert.match(view.kinds[0].text, /^답 3개, 견줄 수 있었던 답 2개 · /);
  // (Five rows kept, one of them unreadable: four answers. Without the service's date, the time's own.)
  assert.match(view.retention, /^남아 있는 답 4개 · 오래되어 지운 행 2개 · 가장 오래된 답 2026-11-\d\d · 읽지 못한 행 1개$/);
  // The service's local date when it gives one, whatever the browser's zone says of the time (a date no zone gives this
  // instant — every zone from -12:00 to +14:00 puts it on 12-01 or 12-02 — so the browser's own date cannot pass).
  const dated = trainerHistoryView({ ...empty, retention: { kept: 1, dropped: 0, lastDroppedAt: null, oldestKeptAt: '2026-12-01T12:00:00.000Z', oldestKeptDate: '2026-11-30', skippedRows: 0 } });
  assert.equal(dated.retention, '남아 있는 답 1개 · 가장 오래된 답 2026-11-30');
  assert.equal(trainerHistoryView({ ...empty, totals: { ...empty.totals, answers: 2 } }).headline, '이 기간에 견줄 수 있었던 답이 없습니다.');
  for (const reason of ['newer', 'corrupt', 'unavailable', 'something else']) assert.ok(trainerHistoryView({ available: false, reason }).unavailable.length > 0, reason);
  assert.notEqual(trainerHistoryView({ available: false, reason: 'newer' }).unavailable, trainerHistoryView({ available: false, reason: 'corrupt' }).unavailable);
  // What the page says about where answers go.
  assert.ok(LAB_TRAINER_SAVED_KO.includes('별개의 집계') && LAB_SESSION_ONLY_KO.includes('저장하지 않습니다') && LAB_NOT_RECORDED_KO.includes('채점은 그대로'));
});

test('#363: a service that keeps no record (an older one) offers no trends, and its questions are graded by the old route', async () => {
  const h = await solvedPage({ '/api/lab/deal': { ok: true, question: { ...QUESTION, questionId: QID }, solve: done } }, 'trainer');
  assert.ok(h.state.question);
  await h.controller.answer(1);
  assert.deepEqual([h.posts('/api/lab/answer').length, h.posts('/api/lab/grade').length, h.state.recorded, h.state.feedback?.action], [0, 1, null, 1]);
  await h.controller.loadHistory();
  assert.deepEqual([h.posts('/api/lab/trainer-history').length, h.state.history, h.state.historyLoading], [0, null, false]);
});

test('#363: an issued question is answered by its id alone; a row that was not kept is said; a refused answer closes the question and is not sent again', async () => {
  let reply = (body) => ({ ok: true, grade: graded({ action: body.action }), recorded: true, solve: done });
  const h = await solvedPage(recording({ '/api/lab/answer': (body) => reply(body) }), 'trainer');
  await h.controller.answer(1);
  assert.deepEqual(h.posts('/api/lab/answer').map((request) => request.body), [{ questionId: QID, action: 1 }]);
  assert.deepEqual([h.posts('/api/lab/grade').length, h.state.recorded, h.state.feedback?.action, h.state.results.length], [0, true, 1, 1]);
  await h.controller.deal();
  reply = (body) => ({ ok: true, grade: graded({ action: body.action }), recorded: false, solve: done });
  await h.controller.answer(0);
  assert.deepEqual([h.state.recorded, h.state.feedback?.action, h.state.results.length], [false, 0, 2]);
  for (const code of ['LAB_ANSWERED', 'LAB_QUESTION_GONE']) {
    await h.controller.deal();
    reply = () => ({ ok: false, code });
    const asked = h.posts('/api/lab/answer').length;
    await h.controller.answer(1);
    await h.controller.settled();
    assert.deepEqual([h.state.questionClosed, h.state.feedback, h.state.solve?.solveId, h.state.retryContent, h.state.locked], [code, null, A, null, false], code);
    await h.controller.answer(2);
    await h.controller.settled();
    assert.equal(h.posts('/api/lab/answer').length, asked + 1, `${code}: asked once, and a closed question takes no answer`);
    assert.ok(labError(code).length > 0);
  }
  // The next question is what is left, and it is answered as usual.
  reply = (body) => ({ ok: true, grade: graded({ action: body.action }), recorded: true, solve: done });
  await h.controller.deal();
  assert.deepEqual([h.state.questionClosed, h.state.recorded, Boolean(h.state.question)], [null, null, true]);
  await h.controller.answer(1);
  assert.deepEqual([h.state.recorded, h.state.results.length], [true, 3]);
});

test('#363: the trends are asked for on the trainer tab with no spot, keep the gate\'s minute, and a late answer is never shown', async () => {
  const held = [];
  const h = harness(recording({ '/api/lab/trainer-history': (body) => { const wait = deferred(); held.push({ period: body.period, wait }); return wait.promise.then((answer) => answer ?? summaryOf(body.period)); } }));
  await h.controller.start();
  await h.controller.setMode('trainer');
  assert.equal(h.state.spot, null);
  const first = h.controller.loadHistory();
  await flush();
  assert.deepEqual([held.length, held[0].period, h.state.historyLoading], [1, '7d', true]);
  held[0].wait.resolve();
  await first;
  assert.deepEqual([h.state.history?.period, h.state.historyLoading, h.deadlines.size], ['7d', false, 1]);
  // With only the record on screen the page still asks the gate, and a minute without an "open" covers it.
  await h.controller.checkGate();
  assert.equal(h.posts('/api/lab/gate').length, 1);
  h.elapse(61_000);
  assert.deepEqual([h.state.history, h.state.veiled], [null, true]);
  await h.controller.checkGate();
  assert.deepEqual([h.state.veiled, h.state.history, held.length], [false, null, 1], 'uncovered, the trends are asked for again only by the user');
  // Another period while an answer is on its way: the late answer is dropped, the period picked is shown.
  const late = h.controller.loadHistory();
  await flush();
  const switching = h.controller.setHistoryPeriod('30d');
  assert.deepEqual([h.state.history, h.state.historyPeriod], [null, '30d']);
  held[1].wait.resolve();
  await late;
  await flush();
  assert.deepEqual([h.state.history, held.length, held[2].period], [null, 3, '30d']);
  held[2].wait.resolve();
  await switching;
  assert.equal(h.state.history?.period, '30d');
  assert.ok(h.states.every((state) => state.history === null || state.history.period === state.historyPeriod), 'never the trends of a period not picked');
  // A tab round trip while an answer is on its way: the late success is neither shown nor given the minute.
  const armed = [...h.deadlines];
  const pending = h.controller.loadHistory();
  await flush();
  const away = h.controller.setMode('spot');
  const back = h.controller.setMode('trainer');
  held[3].wait.resolve();
  await Promise.all([pending, away, back]);
  await h.controller.settled();
  assert.equal(h.state.history, null);
  assert.ok(h.deadlines.size === armed.length && armed.every((handle) => h.deadlines.has(handle)), 'no minute armed for it');
  // The same with a late GRID_LOCKED: that is about the whole page, the new tab included.
  const locking = h.controller.loadHistory();
  await flush();
  const away2 = h.controller.setMode('spot');
  const back2 = h.controller.setMode('trainer');
  held[4].wait.resolve({ ok: false, code: 'GRID_LOCKED' });
  await Promise.all([locking, away2, back2]);
  await h.controller.settled();
  assert.deepEqual([h.state.locked, h.state.error, h.state.history, h.state.mode], [true, 'GRID_LOCKED', null, 'trainer']);
  await h.controller.loadHistory();
  assert.equal(held.length, 5, 'nothing is asked for while locked');
});

test('#363: a refused authorization takes the trends off at once, from an answer or a deal; so do a cover, a lock and closing the page', async () => {
  for (const [route, code] of [['/api/lab/answer', 'FORBIDDEN'], ['/api/lab/deal', 'UNAUTHORIZED']]) {
    let refuse = false;
    const routes = { '/api/lab/answer': (body) => (refuse ? { ok: false, code } : { ok: true, grade: graded({ action: body.action }), recorded: true, solve: done }),
      '/api/lab/deal': () => (refuse ? { ok: false, code } : { ok: true, question: { ...QUESTION, questionId: QID }, solve: done }) };
    const h = await solvedPage(recording({ [route]: routes[route] }), 'trainer');
    await h.controller.loadHistory();
    assert.equal(h.state.history?.period, '7d');
    refuse = true;
    if (route === '/api/lab/answer') await h.controller.answer(1); else await h.controller.deal();
    await h.controller.settled();
    assert.deepEqual([h.state.history, h.state.lost], [null, true], code);
    await h.controller.loadHistory();
    await h.controller.settled();
    assert.deepEqual([h.posts('/api/lab/trainer-history').length, h.state.history], [1, null], `${code}: nothing more is asked`);
  }
  let locked = false;
  const h = await solvedPage(recording({ '/api/lab/gate': () => (locked ? { ok: true, locked: true, code: 'GRID_LOCKED' } : { ok: true, locked: false }) }), 'trainer');
  await h.controller.loadHistory();
  h.fireDeadlines();
  assert.deepEqual([h.state.history, h.state.veiled], [null, true], 'a cover');
  await h.controller.checkGate();
  await h.controller.loadHistory();
  assert.equal(h.state.history?.period, '7d');
  locked = true;
  await h.controller.checkGate();
  assert.deepEqual([h.state.history, h.state.locked], [null, true], 'a lock');
  locked = false;
  await h.controller.checkGate();
  await h.controller.loadHistory();
  assert.equal(h.state.history?.period, '7d');
  h.controller.dispose();
  assert.equal(h.state.history, null, 'closing the page');
});

test('#364: a refused authorization heard while a request is on its way is final: neither that request\'s failure nor a late success undoes it', async () => {
  // A node read is on its way when the keepalive is refused; the read then fails as a lost connection.
  const read = deferred();
  let holdRead = false;
  const h = await solvedPage(editing({ '/api/lab/node': async (body) => {
    if (holdRead) { await read.promise; return new Error('timed out'); }
    return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done };
  } }));
  await h.controller.openEditor();
  assert.equal(h.state.editor.shown, true);
  holdRead = true;
  const click = h.controller.descend(1);
  await flush();
  h.controller.heard('UNAUTHORIZED');
  assert.deepEqual([h.state.lost, h.state.editor, h.state.spot, h.state.node], [true, null, null, null]);
  read.resolve();
  await click;
  await h.controller.settled();
  assert.deepEqual([h.state.lost, h.state.retry, h.state.retryContent, h.controller.editorOffered()], [true, null, null, false], 'still lost for its authorization; no retry and no editor on offer');
  // Nothing more is sent: not a retry, a check, an open or a click.
  holdRead = false;
  const before = h.requests.length;
  h.controller.retryRead();
  h.controller.retryChange();
  await h.controller.checkGate();
  await h.controller.openEditor();
  await h.controller.descend(0);
  await h.controller.settled();
  assert.equal(h.requests.length, before);
  assert.equal(h.state.editor?.shown ?? false, false);

  // A submit on its way when the authorization is refused: its success is not used.
  const edit = deferred();
  const g = await solvedPage(editing({ '/api/lab/spot-edit': async (body) => { await edit.promise; return { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }; } }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  const solves = g.posts('/api/lab/solve').length;
  const submit = g.controller.submitEdit();
  await flush();
  g.controller.heard('FORBIDDEN');
  edit.resolve();
  await submit;
  await g.controller.settled();
  assert.deepEqual([g.state.spot, g.state.lost, g.posts('/api/lab/solve').length], [null, true, solves], 'the made spot did not take the screen (nothing does, after a refusal)');
});

test('#364: a refused edit leaves the retry and the notice of the spot on screen as they were; a made spot replaces them', async () => {
  const page = async () => {
    const box = { busy: true, refuse: true };
    const h = harness(editing({
      '/api/lab/solve': (body, path) => (path.includes('?') ? { ok: true, solve: h.state.spot?.spotId === E ? { ...done, spotId: E } : done }
        : box.busy ? { ok: false, code: 'LAB_BUSY' } : { ok: true, solve: body.spotId === E ? { ...running, spotId: E } : running }),
      '/api/lab/spot-edit': (body) => (box.refuse ? { ok: false, code: 'LOCKED' }
        : { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }) }));
    await h.controller.start();
    await h.controller.build({ seated: 6 });
    assert.deepEqual([h.state.error, Boolean(h.state.retry), h.state.solve], ['LAB_BUSY', true, null], 'the spot could not be solved just now');
    await h.controller.openEditor();
    h.controller.paintClass('22');
    await h.controller.submitEdit();
    await h.controller.settled();
    assert.deepEqual([h.state.editor.error, h.state.error, Boolean(h.state.retry), h.state.spot.spotId], ['LOCKED', 'LAB_BUSY', true, SPOT.spotId], 'the refused edit left them');
    return { h, box };
  };
  // The spot's retry still solves that spot.
  const first = await page();
  first.box.busy = false;
  first.h.controller.retryChange();
  await first.h.controller.settled();
  assert.deepEqual(first.h.posts('/api/lab/solve').filter((request) => request.body).map((request) => request.body.spotId), [SPOT.spotId, SPOT.spotId]);
  assert.deepEqual([first.h.state.error, first.h.state.retry, first.h.state.solve?.spotId], [null, null, SPOT.spotId]);
  // A made spot replaces them.
  const second = await page();
  Object.assign(second.box, { busy: false, refuse: false });
  await second.h.controller.submitEdit();
  await second.h.controller.settled();
  assert.deepEqual([second.h.state.spot.spotId, second.h.state.error, second.h.state.retry, second.h.state.solve?.spotId], [E, null, null, E]);
});

test('#364: a submit that is not sent leaves the editor\'s last notice standing; one that is sent takes it down', async () => {
  let hold = null;
  let entered = null;
  let edits = 0;
  const h = await solvedPage(editing({
    '/api/lab/node': async (body) => { entered?.resolve(); if (hold) await hold.promise; return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }; },
    '/api/lab/spot-edit': (body) => { edits += 1; return edits === 1 ? { ok: false, code: 'LAB_RANGE_EMPTY' } : { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }; } }));
  await h.controller.openEditor();
  h.controller.paintClass('22');
  await h.controller.submitEdit();
  assert.equal(h.state.editor.error, 'LAB_RANGE_EMPTY');
  // Queued behind a read, then "more" takes the change slot: the submit is not sent, and its notice stays.
  hold = deferred();
  entered = deferred();
  const read = h.controller.descend(1);
  await entered.promise;
  const submit = h.controller.submitEdit();
  const more = h.controller.more();
  const release = hold;
  hold = null;
  entered = null;
  release.resolve();
  await Promise.all([read, submit, more]);
  await h.controller.settled();
  assert.deepEqual([edits, h.state.editor.error], [1, 'LAB_RANGE_EMPTY']);
  // Sent: the notice goes, and the made spot takes the screen.
  await h.tick();
  const sent = h.controller.submitEdit();
  await flush();
  assert.equal(edits, 2);
  await sent;
  assert.equal(h.state.spot.spotId, E);
});

test('#364: a refused authorization heard in any turn between an answer\'s arrival and its use: the answer is used whole or not at all', async () => {
  // An edit the service made: either it took the screen and its solve was started before the refusal, or nothing of it
  // was used. Every turn from its arrival to well past its use is tried.
  const made = (body) => ({ ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] });
  const outcomes = new Set();
  for (let k = 0; k <= 24; k += 1) {
    const edit = deferred();
    const sent = deferred();
    const g = await solvedPage(editing({ '/api/lab/spot-edit': async (body) => { sent.resolve(); await edit.promise; return made(body); } }));
    await g.controller.openEditor();
    g.controller.paintClass('22');
    const solves = g.posts('/api/lab/solve').length;
    const submit = g.controller.submitEdit();
    await sent.promise;
    edit.resolve();
    for (let i = 0; i < k; i += 1) await null;
    const installed = g.state.spot?.spotId;
    g.controller.heard('FORBIDDEN');
    await submit;
    await g.controller.settled();
    const started = g.posts('/api/lab/solve').slice(solves).map((request) => request.body?.spotId);
    // (Whichever it was, nothing of it stays after the refusal.)
    const whole = started.length === 1 && started[0] === E;
    const none = started.length === 0;
    assert.ok(whole || none, `turn ${k}: solves started ${JSON.stringify(started)}`);
    // The edited spot was on screen at the refusal exactly when its solve had been started: never one without the other.
    assert.equal(installed === E, whole, `turn ${k}: installed ${installed}, solves started ${JSON.stringify(started)}`);
    assert.deepEqual([g.state.spot, g.state.solve, g.state.editor], [null, null, null], `turn ${k}`);
    outcomes.add(whole ? 'whole' : 'none');
    assert.deepEqual([g.state.retry, g.state.retryContent, g.controller.editorOffered(), g.controller.authLost()], [null, null, false, true], `turn ${k}`);
  }
  assert.deepEqual([...outcomes].sort(), ['none', 'whole'], 'both sides of the race were reached');
  // A read that fails as a lost connection: no retry is left on offer, whichever turn the refusal comes in.
  for (let k = 0; k <= 24; k += 1) {
    const read = deferred();
    const sent = deferred();
    let hold = false;
    const g = await solvedPage(editing({ '/api/lab/node': async (body) => {
      if (!hold) return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done };
      sent.resolve();
      await read.promise;
      return new Error('timed out');
    } }));
    hold = true;
    const click = g.controller.descend(1);
    await sent.promise;
    read.resolve();
    for (let i = 0; i < k; i += 1) await null;
    g.controller.heard('UNAUTHORIZED');
    await click;
    await g.controller.settled();
    assert.deepEqual([g.state.retry, g.state.retryContent, g.controller.authLost()], [null, null, true], `read, turn ${k}`);
    // Nor is anything asked again: a recheck or a retry sends nothing.
    const before = g.requests.length;
    g.controller.recheck();
    g.controller.retryRead();
    await g.controller.settled();
    assert.equal(g.requests.length, before, `read, turn ${k}`);
  }
});

test('#364: a measurement lock that answers after a refused authorization still takes the content off', async () => {
  // A submit on its way, the keepalive refused, then the submit answered GRID_LOCKED.
  const edit = deferred();
  const sent = deferred();
  const g = await solvedPage(editing({ '/api/lab/spot-edit': async () => { sent.resolve(); await edit.promise; return { ok: false, code: 'GRID_LOCKED' }; } }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  const submit = g.controller.submitEdit();
  await sent.promise;
  g.controller.heard('UNAUTHORIZED');
  edit.resolve();
  await submit;
  await g.controller.settled();
  assert.deepEqual([g.state.locked, g.state.node, g.state.spot, g.controller.authLost()], [true, null, null, true]);
  // A gate check on its way, the keepalive refused, then the gate says "locked".
  const gate = deferred();
  let hold = false;
  const h = await solvedPage(editing({ '/api/lab/gate': async () => { if (hold) await gate.promise; return { ok: true, locked: true }; } }));
  hold = true;
  const check = h.controller.checkGate();
  await flush();
  h.controller.heard('FORBIDDEN');
  assert.equal(h.state.locked, false);
  gate.resolve();
  await check;
  await h.controller.settled();
  assert.deepEqual([h.state.locked, h.state.node, h.controller.authLost()], [true, null, true]);
  // A gate that says "open" after the refusal uncovers nothing.
  const late = deferred();
  let holdOpen = false;
  const v = await solvedPage(editing({ '/api/lab/gate': async () => { if (holdOpen) await late.promise; return { ok: true, locked: false }; } }));
  v.fireDeadlines();
  assert.equal(v.state.veiled, true);
  holdOpen = true;
  const opening = v.controller.checkGate();
  await flush();
  v.controller.heard('UNAUTHORIZED');
  late.resolve();
  await opening;
  await v.controller.settled();
  assert.deepEqual([v.state.veiled, v.controller.authLost()], [true, true]);
});

test('#364: the editor\'s notice stays until a request of the editor is sent: an open called off leaves it, a submit sent takes it down at once', async () => {
  let busy = true;
  const gate = deferred();
  let holdGate = false;
  const h = await solvedPage(editing({
    '/api/lab/spot-ranges': (body) => (busy ? { ok: false, code: 'LAB_BUSY' } : { ok: true, spotId: body.spotId, ranges: [R0, R1], defaults: [R0, R1] }),
    '/api/lab/gate': async () => { if (holdGate) await gate.promise; return { ok: true, locked: false }; } }));
  await h.controller.openEditor();
  assert.equal(h.state.editor.error, 'LAB_BUSY');
  // Another open queued behind a gate check, then called off: nothing is read, the notice stands.
  holdGate = true;
  const check = h.controller.checkGate();
  const open = h.controller.openEditor();
  assert.equal(h.state.editor.error, 'LAB_BUSY', 'not at the click');
  h.controller.closeEditor();
  holdGate = false;
  gate.resolve();
  await Promise.all([check, open]);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/spot-ranges').length, h.state.editor.error], [1, 'LAB_BUSY']);
  // Opened: the notice goes.
  busy = false;
  await h.controller.openEditor();
  assert.deepEqual([h.state.editor.shown, h.state.editor.error], [true, null]);
  // A submit refused, then another sent and held: the notice is down while it is on its way.
  let edits = 0;
  const held = deferred();
  const sent = deferred();
  const g = await solvedPage(editing({ '/api/lab/spot-edit': async (body) => {
    edits += 1;
    if (edits === 1) return { ok: false, code: 'LAB_RANGE_EMPTY' };
    sent.resolve();
    await held.promise;
    return { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] };
  } }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  await g.controller.submitEdit();
  assert.equal(g.state.editor.error, 'LAB_RANGE_EMPTY');
  const second = g.controller.submitEdit();
  await sent.promise;
  assert.equal(g.state.editor.error, null, 'down while the submit is on its way');
  held.resolve();
  await second;
  assert.equal(g.state.spot.spotId, E);
});

test('#364: after a made spot, a selection queued for the old one is not read: the only reads are of the new solve\'s root', async () => {
  const X = 'f'.repeat(24);
  const runningX = { ...running, solveId: X, spotId: E };
  const doneX = { ...done, solveId: X, spotId: E };
  const held = deferred();
  const sent = deferred();
  const g = await solvedPage(editing({
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? (path.includes(X) ? doneX : done) : body.spotId === E ? runningX : running }),
    '/api/lab/spot-edit': async (body) => { sent.resolve(); await held.promise; return { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }; } }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  const reads = g.posts('/api/lab/node').length;
  const submit = g.controller.submitEdit();
  await sent.promise;
  const click = g.controller.descend(1);
  held.resolve();
  await Promise.all([submit, click]);
  await g.controller.settled();
  await g.tick();
  const after = g.posts('/api/lab/node').slice(reads).map((request) => request.body);
  assert.deepEqual(after, [{ solveId: X, revision: 60, path: [] }], 'the new solve\'s root, once; nothing of the old spot');
  assert.deepEqual([g.state.spot.spotId, g.state.solve.solveId, g.state.path], [E, X, []]);
});

test('#364: a refused submit on a tab that has nothing to show reads it again by itself', async () => {
  const g = await solvedPage(editing({ '/api/lab/spot-edit': () => ({ ok: false, code: 'LAB_RANGE_EMPTY' }) }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  // Nothing on screen and no retry on offer (as after content was taken off).
  Object.assign(g.state, { node: null, retryContent: null, readError: null });
  const reads = g.posts('/api/lab/node').length;
  await g.controller.submitEdit();
  await g.controller.settled();
  assert.equal(g.posts('/api/lab/node').length, reads + 1);
  assert.equal(g.state.node?.tag, '');
});

test('#363: a click queued behind an answer that is refused for good is not sent; a retry the question had goes with it', async () => {
  // An answer on its way; a new spot is asked for (and fails), which lets the choices be pressed again; a second click
  // waits behind the first. The first is refused for good: the second is not sent.
  const held = deferred();
  let first = true;
  let busy = false;
  const h = await solvedPage(recording({
    '/api/lab/answer': async () => { if (first) { first = false; await held.promise; return { ok: false, code: 'LAB_ANSWERED' }; } return { ok: true, grade: graded({ action: 2 }), recorded: true, solve: done }; },
    '/api/lab/spot': () => (busy ? { ok: false, code: 'LAB_BUSY' } : SPOT) }), 'trainer');
  busy = true;
  assert.ok(h.state.question);
  const one = h.controller.answer(1);
  await flush();
  const building = h.controller.build({ seated: 6 });
  await flush();
  const two = h.controller.answer(2);
  held.resolve();
  await Promise.all([one, building, two]);
  await h.controller.settled();
  assert.equal(h.posts('/api/lab/answer').length, 1, `the queued click found its question closed: ${JSON.stringify(h.requests.map((r) => [r.path, r.body]))} ${JSON.stringify([h.state.question && 'q', h.state.mode, h.state.grading])}`);
  assert.deepEqual([h.state.questionClosed, h.state.feedback], ['LAB_ANSWERED', null]);
  // A busy service first (a retry on offer), then the question is gone: the retry goes with the question.
  let reply = () => ({ ok: false, code: 'LOCKED' });
  const g = await solvedPage(recording({ '/api/lab/answer': () => reply() }), 'trainer');
  await g.controller.answer(1);
  assert.deepEqual([g.state.readError, Boolean(g.state.retryContent)], ['LOCKED', true]);
  reply = () => ({ ok: false, code: 'LAB_QUESTION_GONE' });
  await g.controller.answer(1);
  await g.controller.settled();
  assert.deepEqual([g.state.questionClosed, g.state.readError, g.state.retryContent], ['LAB_QUESTION_GONE', null, null]);
  const asked = g.posts('/api/lab/answer').length;
  g.controller.retryRead();
  await g.controller.settled();
  assert.equal(g.posts('/api/lab/answer').length, asked);
});

test('#363: a record that cannot be read is said for the period asked about (its answer names no period of its own)', async () => {
  for (const reason of ['newer', 'corrupt', 'unavailable', 'charts']) {
    const h = harness(recording({ '/api/lab/trainer-history': () => ({ ok: true, available: false, reason }) }));
    await h.controller.start();
    await h.controller.setMode('trainer');
    await h.controller.setHistoryPeriod('30d');
    await h.controller.settled();
    assert.deepEqual(h.state.history, { available: false, reason, period: '30d' }, reason);
    assert.equal(trainerHistoryView(h.state.history).unavailable.length > 0, true);
  }
});

test('#364: a successful read is put on screen in the turn it is found usable; a refusal heard in any later turn takes it off', async () => {
  // Each kind of content read, held by the service and then answered; the keepalive is refused in every turn from the
  // answer's arrival to well past its use. Used or not yet, nothing of it is held after the refusal.
  const kinds = [
    { name: 'node', mode: 'spot', route: '/api/lab/node', give: (body) => ({ ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }),
      act: (g) => g.controller.descend(1), seen: (state) => [state.node?.tag ?? null, state.path], before: ['', []], gone: [null, []] },
    { name: 'deal', mode: 'trainer', route: '/api/lab/deal', give: () => ({ ok: true, question: { ...QUESTION, hand: ['2c', '2d'] }, solve: done }),
      act: (g) => g.controller.deal(), seen: (state) => state.question?.hand ?? null, before: null, gone: null },
    { name: 'grade', mode: 'trainer', route: '/api/lab/grade', give: (body) => ({ ok: true, grade: graded({ action: body.action }), solve: done }),
      act: (g) => g.controller.answer(1), seen: (state) => [state.feedback?.action ?? null, state.results.length], before: [null, 0], gone: [null, 0] },
    { name: 'feedback', mode: 'trainer', route: '/api/lab/node', give: (body) => ({ ok: true, node: { ...ROOT, detail: [{ cls: body.detail }] }, solve: done }),
      prepare: (g) => g.controller.answer(1), act: (g) => g.controller.selectFeedback('AKs'), seen: (state) => [state.feedbackDetail, state.feedbackRows], before: [null, null], gone: [null, null] },
  ];
  for (const kind of kinds) {
    const outcomes = new Set();
    for (let k = 0; k <= 24; k += 1) {
      const release = deferred();
      const sent = deferred();
      let hold = false;
      const g = await solvedPage(editing({ [kind.route]: async (body) => { if (hold) { sent.resolve(); await release.promise; } return kind.give(body); } }), kind.mode);
      if (kind.prepare) { await kind.prepare(g); await g.controller.settled(); }
      hold = true;
      const click = kind.act(g);
      await sent.promise;
      release.resolve();
      for (let i = 0; i < k; i += 1) await null;
      const atRefusal = structuredClone(kind.seen(g.state));
      g.controller.heard('FORBIDDEN');
      await click;
      await g.controller.settled();
      assert.deepEqual([kind.seen(g.state), g.state.spot, g.state.solve], [kind.gone, null, null], `${kind.name}, turn ${k}`);
      outcomes.add(JSON.stringify(atRefusal) === JSON.stringify(kind.before) ? 'not yet' : 'used');
    }
    assert.deepEqual([...outcomes].sort(), ['not yet', 'used'], `${kind.name}: both sides of the race were reached`);
  }
});

test('#364: an editor request is sent in the turn its ticket is checked: the paint that follows cannot call it off before it goes', async () => {
  // An open after a busy service's notice; the paint at its turn (the notice down) closes the editor at once.
  let busy = true;
  const h = await solvedPage(editing({ '/api/lab/spot-ranges': (body) => (busy ? { ok: false, code: 'LAB_BUSY' } : { ok: true, spotId: body.spotId, ranges: [R0, R1], defaults: [R0, R1] }) }));
  await h.controller.openEditor();
  assert.equal(h.state.editor.error, 'LAB_BUSY');
  busy = false;
  let opensAtPaint = null;
  h.painter.during = (state) => {
    if (state.editor?.error !== null || state.editor?.waiting?.kind !== 'open') return;
    h.painter.during = null;
    opensAtPaint = h.posts('/api/lab/spot-ranges').length;
    h.controller.closeEditor();
  };
  await h.controller.openEditor();
  await h.controller.settled();
  assert.equal(opensAtPaint, 2, 'the open was already out when the paint after its check ran');
  // Called off after it went: its answer paints nothing.
  assert.deepEqual([h.posts('/api/lab/spot-ranges').length, h.state.editor.open, h.state.editor.shown, h.state.editor.waiting], [2, false, false, null]);
  // A submit after a refused one; the paint at its turn closes the editor.
  let edits = 0;
  const g = await solvedPage(editing({ '/api/lab/spot-edit': (body) => ((edits += 1) === 1 ? { ok: false, code: 'LAB_RANGE_EMPTY' }
    : { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }) }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  await g.controller.submitEdit();
  assert.equal(g.state.editor.error, 'LAB_RANGE_EMPTY');
  let editsAtPaint = null;
  g.painter.during = (state) => {
    if (state.editor?.error !== null || state.editor?.waiting?.kind !== 'submit') return;
    g.painter.during = null;
    editsAtPaint = g.posts('/api/lab/spot-edit').length;
    g.controller.closeEditor();
  };
  const solves = g.posts('/api/lab/solve').length;
  await g.controller.submitEdit();
  await g.controller.settled();
  assert.equal(editsAtPaint, 2, 'the submit was already out when the paint after its check ran');
  // Sent before the close, it goes on: the made spot takes the screen and is solved.
  assert.deepEqual([g.state.spot.spotId, g.posts('/api/lab/solve').slice(solves).map((request) => request.body.spotId)], [E, [E]]);
});

test('#364: only the gate\'s own "locked" passes a refused authorization; a gate that fails as a measurement lock locks the screen', async () => {
  // A submit on its way, the keepalive refused, then a made spot answered with `locked: true` on it: nothing of it is
  // used (that shape means something on the gate's route only).
  const edit = deferred();
  const sent = deferred();
  const g = await solvedPage(editing({ '/api/lab/spot-edit': async (body) => { sent.resolve(); await edit.promise;
    return { ok: true, locked: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }; } }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  const solves = g.posts('/api/lab/solve').length;
  const submit = g.controller.submitEdit();
  await sent.promise;
  g.controller.heard('FORBIDDEN');
  edit.resolve();
  await submit;
  await g.controller.settled();
  assert.deepEqual([g.state.spot, g.posts('/api/lab/solve').length - solves, g.state.locked, g.controller.authLost()], [null, 0, false, true]);
  // The gate answers a check with a failure that says "a measurement run is open": the screen locks, the editor goes.
  const h = await solvedPage(editing({ '/api/lab/gate': { ok: false, code: 'GRID_LOCKED' } }));
  await h.controller.openEditor();
  assert.equal(h.state.editor.shown, true);
  await h.controller.checkGate();
  await h.controller.settled();
  assert.deepEqual([h.state.locked, h.state.error, h.state.node, h.state.spot, h.state.editor], [true, 'GRID_LOCKED', null, null, null]);
});

test('#364: after a refused authorization a click that can no longer be answered sends nothing', async () => {
  const g = await solvedPage(editing());
  const node = g.state.node;
  assert.ok(node);
  g.controller.heard('FORBIDDEN');
  const asked = g.requests.length;
  await g.controller.more();
  await g.controller.solve();
  await g.controller.settled();
  assert.deepEqual([g.requests.length, g.state.node, g.state.solve], [asked, null, null]);
  // Nor does a next question.
  const t = await solvedPage(editing(), 'trainer');
  const question = t.state.question;
  assert.ok(question);
  t.controller.heard('UNAUTHORIZED');
  const before = t.requests.length;
  await t.controller.deal();
  await t.controller.settled();
  assert.deepEqual([t.requests.length, t.state.question], [before, null]);
});

test('#364 i5: what a read brings is painted in the turn it is installed: at a refusal heard in any later turn the screen already shows it, exactly; then it comes off', async () => {
  // Five consumers of content reads. `open(over)` makes the page with the held route; `seen` reads a state or a
  // painted snapshot alike; `after` is exactly what the read brings.
  const kinds = [
    { name: 'node', route: '/api/lab/node', open: (over) => solvedPage(editing(over), 'spot'), act: (g) => g.controller.descend(1),
      seen: (state) => [state.node?.tag ?? null, state.path], before: ['', []], after: ['1', [1]], gone: [null, []] },
    { name: 'deal', route: '/api/lab/deal', open: (over) => solvedPage(editing(over), 'trainer'), act: (g) => g.controller.deal(),
      give: () => ({ ok: true, question: { ...QUESTION, hand: ['2c', '2d'] }, solve: done }),
      // (A deal takes the question that was there off at the click.)
      seen: (state) => state.question?.hand ?? null, before: null, after: ['2c', '2d'], gone: null },
    { name: 'grade', route: '/api/lab/grade', open: (over) => solvedPage(editing(over), 'trainer'), act: (g) => g.controller.answer(1),
      seen: (state) => [state.feedback?.action ?? null, state.results.length], before: [null, 0], after: [1, 1], gone: [null, 0] },
    { name: 'feedback', route: '/api/lab/node', open: async (over) => { const g = await solvedPage(editing(over), 'trainer'); await g.controller.answer(1); await g.controller.settled(); return g; },
      act: (g) => g.controller.selectFeedback('AKs'), seen: (state) => [state.feedbackDetail, state.feedbackRows], before: [null, null], after: ['AKs', [{ cls: 'AKs' }]], gone: [null, null] },
    { name: 'compare', route: '/api/lab/grade', open: async (over) => {
      const g = harness(usual({ '/api/lab/hand': HAND, '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT, hero: HERO }, ...over }));
      await g.controller.start();
      await g.controller.openHand('g', 3);
      await g.controller.pick('d1');
      return g;
    }, act: (g) => g.tick(), seen: (state) => [state.mine?.action ?? null, state.path], before: [null, []], after: [2, [0]], gone: [null, []] },
  ];
  for (const kind of kinds) {
    const outcomes = new Set();
    const usualAnswer = usual()[kind.route];
    const give = kind.give ?? ((body) => (typeof usualAnswer === 'function' ? usualAnswer(body) : usualAnswer));
    for (let k = 0; k <= 24; k += 1) {
      const release = deferred();
      const sent = deferred();
      let hold = false;
      const g = await kind.open({ [kind.route]: async (body) => { if (hold) { sent.resolve(); await release.promise; } return give(body); } });
      hold = true;
      const click = kind.act(g);
      await sent.promise;
      release.resolve();
      for (let i = 0; i < k; i += 1) await null;
      const atRefusal = structuredClone(kind.seen(g.state));
      assert.deepEqual(kind.seen(g.states.at(-1)), atRefusal, `${kind.name}, turn ${k}: the state at the refusal is already painted`);
      g.controller.heard('FORBIDDEN');
      await click;
      await g.controller.settled();
      assert.deepEqual([kind.seen(g.state), g.state.spot, g.state.solve], [kind.gone, null, null], `${kind.name}, turn ${k}`);
      const used = JSON.stringify(atRefusal) !== JSON.stringify(kind.before);
      if (used) assert.deepEqual(atRefusal, kind.after, `${kind.name}, turn ${k}: exactly what the read brought`);
      outcomes.add(used ? 'used' : 'not yet');
    }
    assert.deepEqual([...outcomes].sort(), ['not yet', 'used'], `${kind.name}: both sides of the race were reached`);
  }
});

test('#364 i5: a "more" queued behind a gate check is not made once the authorization was refused meanwhile: nothing is sent, and the solution comes off', async () => {
  const gate = deferred();
  let holdGate = false;
  const h = await solvedPage(editing({ '/api/lab/gate': () => (holdGate ? gate.promise : { ok: true, locked: false }) }));
  // Below the root, so that a reset of the path alone would show too.
  await h.controller.descend(1);
  await h.controller.settled();
  const node = h.state.node;
  assert.deepEqual([node?.tag, h.state.path], ['1', [1]]);
  holdGate = true;
  const checking = h.controller.checkGate();
  await flush();
  const before = h.requests.length;
  const more = h.controller.more();
  assert.equal(h.state.busy, true);
  gate.resolve({ ok: false, code: 'FORBIDDEN' });
  await Promise.all([checking, more]);
  await h.controller.settled();
  assert.deepEqual([h.state.node, h.state.path, h.state.solve, h.state.busy, h.state.starting], [null, [], null, false, false]);
  assert.deepEqual(h.requests.slice(before).map((request) => request.path), [], 'no solve, no node read');
});

test('#364 i5: after a refused authorization a success that carries a lock code is not a restriction; a failure that does is', async () => {
  for (const [late, expected] of [[{ ok: true, code: 'GRID_LOCKED', node: { ...ROOT, tag: 'sneaked' }, solve: done }, [null, false]], [{ ok: false, code: 'GRID_LOCKED' }, [null, true]]]) {
    const release = deferred();
    const sent = deferred();
    let hold = false;
    const h = await solvedPage(editing({ '/api/lab/node': async (body) => { if (hold) { sent.resolve(); await release.promise; return late; } return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }; } }));
    hold = true;
    const going = h.controller.descend(1);
    await sent.promise;
    h.controller.heard('FORBIDDEN');
    release.resolve();
    await going;
    await h.controller.settled();
    assert.deepEqual([h.state.node?.tag ?? null, h.state.locked], expected, JSON.stringify(late));
  }
});

test('#364 i5: after a refused authorization the played hand\'s rows come off with what they said, and a pick asks nothing', async () => {
  const h = harness(usual({ '/api/lab/hand': HAND, '/api/lab/hand-spot': (body) => (body.decisionId === 'd2' ? { ok: true, eligible: false, reason: 'limit' } : { ok: true, eligible: true, ...SPOT, hero: HERO }) }));
  await h.controller.start();
  await h.controller.openHand('g', 3);
  await h.controller.pick('d2');
  assert.deepEqual([h.state.hand.refusedAt, h.state.hand.refused], ['d2', 'limit']);
  h.controller.heard('FORBIDDEN');
  assert.equal(h.state.hand, null);
  const before = h.requests.length;
  await h.controller.pick('d1');
  await h.controller.settled();
  assert.deepEqual([h.state.hand, h.state.busy, h.requests.length], [null, false, before]);
});

test('#364 i5: a paint that throws right after an editor request is sent: the request settles, and the next one runs', async () => {
  // The open: the paint after its dispatch throws; the answer is used, and the editor can be closed and opened again.
  const h = await solvedPage(editing());
  // Armed only once the open is out (the paint at the click, before the dispatch, has `waiting` too).
  let opensAtFault = null;
  h.painter.during = (state) => { if (state.editor?.waiting?.kind === 'open' && h.posts('/api/lab/spot-ranges').length === 1) { h.painter.during = null; opensAtFault = 1; h.painter.fail = new Error('paint after the open'); } };
  await h.controller.openEditor();
  await h.controller.settled();
  assert.deepEqual([opensAtFault, h.paintErrors.splice(0).map((error) => error.message), h.state.editor.shown, h.state.editor.waiting], [1, ['paint after the open'], true, null]);
  h.controller.closeEditor();
  await h.controller.openEditor();
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/spot-ranges').length, h.state.editor.shown, h.state.busy], [2, true, false]);
  // The submit: the same, and the next submit goes out too.
  let edits = 0;
  const g = await solvedPage(editing({ '/api/lab/spot-edit': (body) => ((edits += 1) === 1 ? { ok: false, code: 'LAB_RANGE_EMPTY' }
    : { ok: true, spotId: E, spec: { ...SPOT.spec, ranges: body.ranges }, context: { ...SPOT.context, edited: [true, false] }, defaults: [R0, R1] }) }));
  await g.controller.openEditor();
  g.controller.paintClass('22');
  let editsAtFault = null;
  g.painter.during = (state) => { if (state.editor?.waiting?.kind === 'submit' && g.posts('/api/lab/spot-edit').length === 1) { g.painter.during = null; editsAtFault = 1; g.painter.fail = new Error('paint after the submit'); } };
  await g.controller.submitEdit();
  await g.controller.settled();
  assert.deepEqual([editsAtFault, g.paintErrors.splice(0).map((error) => error.message), g.state.editor.error, g.state.editor.waiting, g.state.busy], [1, ['paint after the submit'], 'LAB_RANGE_EMPTY', null, false]);
  await g.controller.submitEdit();
  await g.controller.settled();
  assert.deepEqual([g.posts('/api/lab/spot-edit').length, g.state.spot.spotId], [2, E]);
});

test('#364 i6: what a read brought is never first shown by the paint of a refusal: heard after its paint failed, or from inside its paint (held until that paint is over)', async () => {
  // The five consumers of content reads, as in the round-5 sweep. Whatever the refusal finds, it takes off: each field
  // the read filled is looked at on its own, and so are the spot, the solve and this window's practice.
  const kinds = [
    { name: 'node', route: '/api/lab/node', open: (over) => solvedPage(editing(over), 'spot'), act: (g) => g.controller.descend(1),
      seen: (state) => [state.node?.tag ?? null, state.path], after: ['1', [1]] },
    { name: 'deal', route: '/api/lab/deal', open: (over) => solvedPage(editing(over), 'trainer'), act: (g) => g.controller.deal(),
      give: () => ({ ok: true, question: { ...QUESTION, hand: ['2c', '2d'] }, solve: done }), seen: (state) => state.question?.hand ?? null, after: ['2c', '2d'] },
    { name: 'grade', route: '/api/lab/grade', open: (over) => solvedPage(editing(over), 'trainer'), act: (g) => g.controller.answer(1),
      seen: (state) => state.feedback?.action ?? null, after: 1 },
    { name: 'practice', route: '/api/lab/grade', open: (over) => solvedPage(editing(over), 'trainer'), act: (g) => g.controller.answer(1),
      seen: (state) => state.results.length, after: 1 },
    { name: 'feedback', route: '/api/lab/node', open: async (over) => { const g = await solvedPage(editing(over), 'trainer'); await g.controller.answer(1); await g.controller.settled(); return g; },
      act: (g) => g.controller.selectFeedback('AKs'), seen: (state) => [state.feedbackDetail, state.feedbackRows], after: ['AKs', [{ cls: 'AKs' }]] },
    { name: 'compare', route: '/api/lab/grade', open: async (over) => {
      const g = harness(usual({ '/api/lab/hand': HAND, '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT, hero: HERO }, ...over }));
      await g.controller.start();
      await g.controller.openHand('g', 3);
      await g.controller.pick('d1');
      return g;
    }, act: (g) => g.tick(), seen: (state) => [state.mine?.action ?? null, state.path], after: [2, [0]] },
  ];
  for (const kind of kinds) {
    for (const how of ['after a failed paint', 'inside the paint']) {
      const usualAnswer = usual()[kind.route];
      const give = kind.give ?? ((body) => (typeof usualAnswer === 'function' ? usualAnswer(body) : usualAnswer));
      const g = await kind.open({ [kind.route]: give });
      const shown = (state) => JSON.stringify(kind.seen(state)) === JSON.stringify(kind.after);
      // The paint at the install fails and the refusal is heard right after it, before the queue's own last paint; or
      // the refusal is heard from inside that paint, before it has drawn anything: then that paint (the content's own,
      // the refusal not yet in force) is finished first, and the refusal takes effect once it is over.
      let at = null;
      g.painter.during = (state) => {
        if (!shown(state)) return;
        g.painter.during = null;
        at = g.states.length;
        if (how === 'inside the paint') { g.controller.heard('FORBIDDEN'); return; }
        g.painter.fail = new Error('paint failed');
        queueMicrotask(() => g.controller.heard('FORBIDDEN'));
      };
      await kind.act(g);
      await g.controller.settled();
      const label = `${kind.name}, ${how}`;
      assert.notEqual(at, null, `${label}: the install was painted`);
      assert.deepEqual(g.paintErrors.splice(0).map((error) => error.message), how === 'inside the paint' ? [] : ['paint failed'], label);
      if (how === 'inside the paint') assert.equal(shown(g.states[at]), true, `${label}: the paint in progress drew what it found`);
      assert.equal(g.states.slice(how === 'inside the paint' ? at + 1 : at).some(shown), false, `${label}: never painted by the refusal or after it`);
      assert.equal(shown(g.state), false, `${label}: and no longer held`);
      assert.deepEqual([g.state.spot, g.state.solve, g.state.node, g.state.question, g.state.feedback, g.state.mine, g.state.results, g.state.editor],
        [null, null, null, null, null, null, [], null], label);
      assert.deepEqual([g.controller.authLost(), g.state.busy, g.state.grading], [true, false, false], label);
    }
  }
});

test('#364 i6: a hand row picked while a gate check is out, then a refused authorization: the pick is called off and the played hand comes off', async () => {
  const gate = deferred();
  let holdGate = false;
  const h = harness(usual({ '/api/lab/hand': HAND, '/api/lab/hand-spot': (body) => (body.decisionId === 'd2' ? { ok: true, eligible: false, reason: 'limit' } : { ok: true, eligible: true, ...SPOT, hero: HERO }),
    '/api/lab/gate': () => (holdGate ? gate.promise : { ok: true, locked: false }) }));
  await h.controller.start();
  await h.controller.openHand('g', 3);
  // A spot of d1 on screen, then d2 refused.
  await h.controller.pick('d1');
  await h.controller.settled();
  assert.ok(h.state.spot);
  await h.controller.pick('d2');
  await h.controller.settled();
  assert.deepEqual([h.state.hand.refusedAt, h.state.hand.refused], ['d2', 'limit']);
  holdGate = true;
  const checking = h.controller.checkGate();
  await flush();
  assert.equal(h.requests.at(-1).path, '/api/lab/gate', 'the gate check is out');
  const spots = h.posts('/api/lab/hand-spot').length;
  const picking = h.controller.pick('d1');
  // The pick was taken: it waits in the queue behind the check.
  assert.deepEqual([h.state.hand.attempt, h.state.busy], ['d1', true]);
  gate.resolve({ ok: false, code: 'FORBIDDEN' });
  await Promise.all([checking, picking]);
  await h.controller.settled();
  assert.deepEqual([h.state.hand, h.state.spot, h.state.busy, h.posts('/api/lab/hand-spot').length], [null, null, false, spots]);
});

test('#363: an answer by id is used in the turn it is found usable, and so is its final refusal; a refused authorization heard in any later turn takes it off', async () => {
  const kinds = [
    { name: 'graded', give: (body) => ({ ok: true, grade: graded({ action: body.action }), recorded: true, solve: done }),
      seen: (state) => [state.feedback?.action ?? null, state.recorded, state.results.length], before: [null, null, 0], gone: [null, null, 0] },
    { name: 'refused', give: () => ({ ok: false, code: 'LAB_ANSWERED' }), seen: (state) => state.questionClosed ?? null, before: null, gone: null },
  ];
  for (const kind of kinds) {
    const outcomes = new Set();
    for (let k = 0; k <= 24; k += 1) {
      const release = deferred();
      const sent = deferred();
      let hold = false;
      const g = await solvedPage(recording({ '/api/lab/answer': async (body) => { if (hold) { sent.resolve(); await release.promise; } return kind.give(body); } }), 'trainer');
      assert.equal(g.state.question?.questionId, QID);
      hold = true;
      const click = g.controller.answer(1);
      await sent.promise;
      release.resolve();
      for (let i = 0; i < k; i += 1) await null;
      const atRefusal = structuredClone(kind.seen(g.state));
      assert.deepEqual(kind.seen(g.states.at(-1)), atRefusal, `${kind.name}, turn ${k}: the state at the refusal is already painted`);
      g.controller.heard('FORBIDDEN');
      await click;
      await g.controller.settled();
      assert.deepEqual([kind.seen(g.state), g.state.spot, g.state.solve], [kind.gone, null, null], `${kind.name}, turn ${k}`);
      outcomes.add(JSON.stringify(atRefusal) === JSON.stringify(kind.before) ? 'not yet' : 'used');
    }
    assert.deepEqual([...outcomes].sort(), ['not yet', 'used'], `${kind.name}: both sides of the race were reached`);
  }
});

test('#363 t2: a row is said to be saved only when the service says so; trends of another period than the one asked for are not shown', async () => {
  // Three states: saved, not saved, and not said (an answer without `recorded` is worded as neither).
  for (const [recorded, expected] of [[true, true], [false, false], [undefined, null], ['yes', null], [1, null]]) {
    const h = await solvedPage(recording({ '/api/lab/answer': (body) => ({ ok: true, grade: graded({ action: body.action }), ...(recorded === undefined ? {} : { recorded }), solve: done }) }), 'trainer');
    await h.controller.answer(1);
    assert.equal(h.state.recorded, expected, String(recorded));
  }
  // Trends of 7d asked for, trends of 30d answered: neither shown under 7d nor under 30d.
  const h = harness(recording({ '/api/lab/trainer-history': () => summaryOf('30d') }));
  await h.controller.start();
  await h.controller.setMode('trainer');
  await h.controller.loadHistory();
  assert.deepEqual([h.state.history, h.state.historyError, h.state.historyLoading, h.deadlines.size], [null, 'LAB_HISTORY_MISMATCH', false, 0]);
  assert.match(labError('LAB_HISTORY_MISMATCH'), /기간/);
  // An answer that names no period while it says the trends are there is not shown either.
  const { period: _p, ...nameless } = summaryOf('7d');
  const g = harness(recording({ '/api/lab/trainer-history': () => nameless }));
  await g.controller.start();
  await g.controller.setMode('trainer');
  await g.controller.loadHistory();
  assert.deepEqual([g.state.history, g.state.historyError], [null, 'LAB_HISTORY_MISMATCH']);
});

test('#363 t3: an answer goes to the question its choice was drawn for: once another question took its place, nothing is sent', async () => {
  let deals = 0;
  const h = await solvedPage(recording({ '/api/lab/deal': () => ({ ok: true, question: { ...QUESTION, questionId: `q-${(deals += 1)}` }, solve: done }) }), 'trainer');
  const first = h.state.question;
  await h.controller.deal();
  await h.controller.settled();
  const second = h.state.question;
  assert.deepEqual([first.questionId, second.questionId], ['q-1', 'q-2']);
  const before = h.posts('/api/lab/answer').length;
  await h.controller.answer(1, first);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/answer').length, h.state.feedback, h.state.grading], [before, null, false]);
  await h.controller.answer(1, second);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/answer').map((request) => request.body.questionId).slice(before), h.state.feedback?.action], [['q-2'], 1]);
});

test('#363 t3: an answer the service cannot take as it is is not offered again; a busy service\'s refusal is', async () => {
  for (const [code, offered] of [['LAB_SPEC_INVALID', false], ['LAB_BUSY', true]]) {
    for (const logged of [true, false]) {
      const route = logged ? '/api/lab/answer' : '/api/lab/grade';
      const h = await solvedPage((logged ? recording : editing)({ [route]: { ok: false, code } }), 'trainer');
      await h.controller.answer(1);
      await h.controller.settled();
      assert.deepEqual([h.posts(route).length, h.state.readError, Boolean(h.state.retryContent), h.state.questionClosed ?? null, h.state.grading], [1, code, offered, null, false], `${code} ${route}`);
    }
  }
});

test('#363: an answer by id whose first paint failed is never first shown by the paint of a refusal heard next', async () => {
  for (const [name, give, shown] of [
    ['graded', (body) => ({ ok: true, grade: graded({ action: body.action }), recorded: true, solve: done }), (state) => state.feedback !== null],
    ['refused', () => ({ ok: false, code: 'LAB_ANSWERED' }), (state) => state.questionClosed === 'LAB_ANSWERED' && state.question !== null]]) {
    const g = await solvedPage(recording({ '/api/lab/answer': give }), 'trainer');
    let failedAt = null;
    g.painter.during = (state) => {
      if (!shown(state)) return;
      g.painter.during = null;
      g.painter.fail = new Error('paint failed');
      failedAt = g.states.length;
      queueMicrotask(() => g.controller.heard('FORBIDDEN'));
    };
    await g.controller.answer(1);
    await g.controller.settled();
    assert.notEqual(failedAt, null, name);
    assert.deepEqual(g.paintErrors.splice(0).map((error) => error.message), ['paint failed'], name);
    assert.ok(g.states.length > failedAt, `${name}: the refusal was painted`);
    assert.equal(g.states.slice(failedAt).some(shown), false, `${name}: never painted after its first paint failed`);
    assert.deepEqual([g.state.feedback, g.state.question, g.state.questionClosed, g.state.lost], [null, null, null, true], `${name}: withdrawn`);
  }
});

test('#364 i8: a hand row picked while an authorized gate check is out: another row\'s reason stays until the pick has its turn, and goes before its request', async () => {
  const gate = deferred();
  let holdGate = false;
  let atRequest = null;
  const h = harness(usual({ '/api/lab/hand': HAND,
    '/api/lab/hand-spot': (body) => {
      if (body.decisionId === 'd1') atRequest = [h.state.hand.refusedAt, h.state.hand.refused, h.state.hand.attempt];
      return body.decisionId === 'd2' ? { ok: true, eligible: false, reason: 'limit' } : { ok: true, eligible: true, ...SPOT, hero: HERO };
    },
    '/api/lab/gate': () => (holdGate ? gate.promise : { ok: true, locked: false }) }));
  await h.controller.start();
  await h.controller.openHand('g', 3);
  // A spot of d1 on screen (the gate is checked for what is on screen), then d2 refused.
  await h.controller.pick('d1');
  await h.controller.settled();
  await h.controller.pick('d2');
  await h.controller.settled();
  assert.deepEqual([h.state.hand.refusedAt, h.state.hand.refused], ['d2', 'limit']);
  atRequest = null;
  holdGate = true;
  const checking = h.controller.checkGate();
  await flush();
  assert.equal(h.requests.at(-1).path, '/api/lab/gate', 'the gate check is out');
  const picking = h.controller.pick('d1');
  assert.deepEqual([h.state.hand.attempt, h.state.hand.refusedAt, h.state.hand.refused], ['d1', 'd2', 'limit'], 'the other row still says why while the pick waits');
  gate.resolve({ ok: true, locked: false });
  await Promise.all([checking, picking]);
  await h.controller.settled();
  assert.deepEqual(atRequest, [null, null, 'd1'], 'gone in the pick\'s turn, before its request');
  assert.deepEqual([h.state.spot?.origin?.decisionId, h.state.hand.refusedAt, h.state.hand.attempt], ['d1', null, null]);
});

test('#364 i8: a refusal heard from inside a paint is held until that paint is over: what painted goes on without a fault and sends nothing, then everything comes off', async () => {
  // The trainer tab opened on a solved spot: its first question is asked for right after a paint; the refusal is heard
  // from inside that paint (the paint before the request, with the solve still there).
  const g = await solvedPage({}, 'spot');
  const deals = g.posts('/api/lab/deal').length;
  let fired = null;
  let trainerPaints = 0;
  // (The first paint on the trainer tab is the tab change's own; the second is the one right before the request.)
  g.painter.during = (state) => {
    if (state.mode !== 'trainer' || (trainerPaints += 1) !== 2) return;
    g.painter.during = null;
    const requests = g.requests.length;
    g.controller.heard('FORBIDDEN');
    fired = { lostAtOnce: g.controller.authLost(), solve: Boolean(g.controller.state.solve), question: state.question, nothingSentYet: g.requests.length === requests && g.requests.at(-1)?.path !== '/api/lab/deal' };
  };
  const errors = [];
  await g.controller.setMode('trainer').catch((error) => errors.push(error));
  await g.controller.settled();
  assert.deepEqual(errors, [], 'the tab change ends without a fault');
  assert.deepEqual(fired, { lostAtOnce: false, solve: true, question: null, nothingSentYet: true }, 'heard inside the paint before the request, held until it was over');
  assert.deepEqual([g.posts('/api/lab/deal').length, g.state.spot, g.state.solve, g.state.question, g.controller.authLost(), g.state.lost], [deals, null, null, null, true, true]);
  assert.deepEqual(g.paintErrors, []);
  // Held, it still takes effect on its own (the microtask after the paint) when nothing else comes first.
  const h = await solvedPage({}, 'spot');
  h.painter.during = () => { h.painter.during = null; h.controller.heard('UNAUTHORIZED'); };
  h.controller.setSide(1);
  assert.equal(h.controller.authLost(), false);
  await null;
  assert.deepEqual([h.controller.authLost(), h.state.spot, h.state.error], [true, null, 'UNAUTHORIZED']);
});

test('#364 i8: a refused authorization says only that: a change\'s busy notice before it goes with its retry, whichever request was refused', async () => {
  for (const how of ['the gate', 'the keepalive']) {
    let gate = { ok: true, locked: false };
    let busy = false;
    // The spot is made, its solve refused as busy: the spot stays on screen with the notice and a retry.
    const g = await solvedPage({ '/api/lab/solve': (body, path) => (busy && !path.includes('?') ? { ok: false, code: 'LAB_BUSY' } : { ok: true, solve: path.includes('?') ? done : running }),
      '/api/lab/gate': () => gate }, 'spot');
    busy = true;
    await g.controller.build({ seated: 6 });
    await g.controller.settled();
    assert.deepEqual([g.state.error, Boolean(g.state.retry), Boolean(g.state.spot)], ['LAB_BUSY', true, true], how);
    gate = { ok: false, code: 'FORBIDDEN' };
    if (how === 'the gate') await g.controller.checkGate();
    else g.controller.heard('FORBIDDEN');
    await g.controller.settled();
    const said = [g.state.error, g.state.readError, g.state.progressError].filter(Boolean);
    assert.deepEqual([said, g.state.retry, g.controller.authLost()], [['FORBIDDEN'], null, true], how);
  }
});

// ---- #371: a read is used only if no cover came while it was on its way --------------------------------------------
// The page goes out of view. (Before #371 the controller had no `hide`: going out of view did nothing, which these
// tests model as nothing, so that they fail there on what they assert rather than on a missing method.)
const goAway = (g) => g.controller.hide?.();
const OPEN = { ok: true, locked: false };
// The content reads, each with a route whose answer the test holds, an action that sends it, what it puts on the
// state (`seen`: `none` before it, `after` once installed), and the call number its installed answer carries.
const CROSSING = [
  { name: 'a step down', route: '/api/lab/node', open: (over) => solvedPage(recording(over), 'spot'), act: (g) => g.controller.descend(1),
    give: (body, call) => ({ ok: true, node: { ...ROOT, tag: body.path.join('/'), call }, solve: done }),
    seen: (state) => [state.node?.tag ?? null, state.path], none: ['', []], after: ['1', [1]], call: (state) => state.node?.call },
  { name: 'a class\'s combos', route: '/api/lab/node', open: (over) => solvedPage(recording(over), 'spot'), act: (g) => g.controller.select('AKs'),
    give: (body, call) => ({ ok: true, node: { ...ROOT, tag: body.path.join('/'), call, detail: body.detail ? [{ cls: body.detail }] : undefined }, solve: done }),
    seen: (state) => state.detail, none: null, after: 'AKs', call: (state) => state.node?.call },
  { name: 'a question', route: '/api/lab/deal', open: (over) => solvedPage(recording(over), 'trainer'), act: (g) => g.controller.deal(),
    give: (body, call) => ({ ok: true, question: { ...QUESTION, questionId: QID, hand: ['2c', '2d'], call }, solve: done }),
    seen: (state) => state.question?.hand ?? null, none: null, after: ['2c', '2d'], call: (state) => state.question?.call },
  { name: 'a trainer answer', route: '/api/lab/answer', open: (over) => solvedPage(recording(over), 'trainer'), act: (g) => g.controller.answer(1),
    give: (body, call) => ({ ok: true, grade: { ...graded({ action: body.action }), call }, recorded: true, solve: done }),
    seen: (state) => [state.feedback?.action ?? null, state.results.length, state.recorded], none: [null, 0, null], after: [1, 1, true], call: (state) => state.feedback?.call },
  { name: 'a trainer answer graded by a service that keeps no record', route: '/api/lab/grade', open: (over) => solvedPage(usual(over), 'trainer'), act: (g) => g.controller.answer(1),
    give: (body, call) => ({ ok: true, grade: { ...graded({ action: body.action }), call }, solve: done }),
    seen: (state) => [state.feedback?.action ?? null, state.results.length], none: [null, 0], after: [1, 1], call: (state) => state.feedback?.call },
  { name: 'a trainer answer refused for good', route: '/api/lab/answer', open: (over) => solvedPage(recording(over), 'trainer'), act: (g) => g.controller.answer(1),
    give: (body, call) => ({ ok: false, code: 'LAB_QUESTION_GONE', call }),
    seen: (state) => [state.questionClosed, state.feedback, state.results.length], none: [null, null, 0], after: ['LAB_QUESTION_GONE', null, 0], call: () => undefined },
  { name: 'a trainer answer refused as answered already', route: '/api/lab/answer', open: (over) => solvedPage(recording(over), 'trainer'), act: (g) => g.controller.answer(1),
    give: (body, call) => ({ ok: false, code: 'LAB_ANSWERED', call }),
    seen: (state) => [state.questionClosed, state.feedback, state.results.length], none: [null, null, 0], after: ['LAB_ANSWERED', null, 0], call: () => undefined },
  { name: 'an answer\'s combos', route: '/api/lab/node',
    open: async (over) => { const g = await solvedPage(recording(over), 'trainer'); await g.controller.answer(1); await g.controller.settled(); return g; },
    act: (g) => g.controller.selectFeedback('AKs'),
    give: (body, call) => ({ ok: true, node: { ...ROOT, tag: body.path.join('/'), detail: [{ cls: body.detail, call }] }, solve: done }),
    seen: (state) => state.feedbackDetail, none: null, after: 'AKs', call: (state) => state.feedbackRows?.[0]?.call },
  { name: 'a played decision compared', route: '/api/lab/grade',
    open: async (over) => {
      const g = harness(recording({ '/api/lab/hand': HAND, '/api/lab/hand-spot': { ok: true, eligible: true, ...SPOT, hero: HERO }, ...over }));
      await g.controller.start();
      await g.controller.openHand('g', 3);
      await g.controller.pick('d1');
      return g;
    },
    // The poll that finds the solve done, and the comparison it reads (not the rest of the queue: a gate check the
    // test holds may wait behind it).
    act: (g) => g.timers.shift()[1](),
    give: (body, call) => ({ ok: true, grade: { ...graded({ action: body.action }), call }, solve: done }),
    seen: (state) => state.mine?.action ?? null, none: null, after: 2, call: (state) => state.mine?.call },
];
const STEP = CROSSING[0];
const sameAs = (a, b) => JSON.stringify(a) === JSON.stringify(b);
// A page with `kind`'s read on its way: the service has answered it, the page has not got the answer yet. The gate's
// answers from now on are the test's to give (`gates`, in the order the checks are sent).
async function crossing(kind, { give = kind.give } = {}) {
  const release = deferred();
  const sent = deferred();
  let hold = false;
  let calls = 0;
  const gates = [];
  let holdGates = false;
  const g = await kind.open({
    [kind.route]: async (body) => {
      calls += 1;
      const call = calls;
      if (hold) { hold = false; sent.resolve(); await release.promise; }
      return give(body, call);
    },
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; },
  });
  hold = true;
  holdGates = true;
  const before = g.posts(kind.route).length;
  const click = kind.act(g);
  await sent.promise;
  return { g, click, before, gates, deliver: async () => { release.resolve(); await click; await flush(); }, calls: () => calls };
}
// The gate's next answer, once the check is out.
async function answerGate(gates, k, answer = OPEN) { await flush(); assert.ok(gates[k], `check ${k} was sent`); gates[k].resolve(answer); await flush(); }

test('#371: a read answered after the page came back into view is not put on screen; once the gate says "open" it is made once more, and only that answer is shown', async () => {
  for (const kind of CROSSING) {
    const { g, before, gates, deliver, calls } = await crossing(kind);
    const sentBody = structuredClone(g.posts(kind.route).at(-1).body);
    const back = g.controller.resume();
    assert.equal(g.state.veiled, true, kind.name);
    const from = g.states.length;
    await deliver();
    assert.deepEqual(kind.seen(g.state), kind.none, `${kind.name}: not installed under the cover`);
    assert.equal(g.states.slice(from).some((state) => sameAs(kind.seen(state), kind.after)), false, `${kind.name}: never painted`);
    // The check made on return says "open".
    assert.equal(gates.length, 1, kind.name);
    gates[0].resolve(OPEN);
    await back;
    await g.controller.settled();
    const uncovered = g.states.findIndex((state, k) => k >= from && !state.veiled);
    assert.ok(uncovered >= 0, kind.name);
    assert.equal(sameAs(kind.seen(g.states[uncovered]), kind.after), false, `${kind.name}: the first uncovered paint does not show it`);
    // Asked again, once, the same way; what is on screen is that answer.
    const again = g.posts(kind.route).slice(before + 1);
    assert.equal(again.length, 1, `${kind.name}: read once more`);
    assert.deepEqual(again[0].body, sentBody, `${kind.name}: the same read`);
    assert.deepEqual([kind.seen(g.state), g.state.veiled], [kind.after, false], kind.name);
    assert.equal(kind.call(g.state), kind.name.includes('refused') ? undefined : calls(), `${kind.name}: the answer of the read made in this view`);
    assert.equal(g.state.grading, false, `${kind.name}: nothing left being graded`);
    assert.equal(g.most(), 1, `${kind.name}: one request at a time`);
  }
});

test('#371: a read answered while the page is out of view is not put on screen either, and nothing is read meanwhile; it is made once more when the page is back and the gate says "open"', async () => {
  for (const kind of CROSSING) {
    const { g, before, gates, deliver, calls } = await crossing(kind);
    goAway(g);
    const from = g.states.length;
    await deliver();
    assert.deepEqual(kind.seen(g.state), kind.none, `${kind.name}: not installed out of view`);
    assert.equal(g.states.slice(from).some((state) => sameAs(kind.seen(state), kind.after)), false, `${kind.name}: never painted`);
    assert.equal(g.posts(kind.route).length, before + 1, `${kind.name}: nothing read out of view`);
    const back = g.controller.resume();
    await answerGate(gates, 0);
    await back;
    await g.controller.settled();
    assert.equal(g.posts(kind.route).length, before + 2, `${kind.name}: read once more`);
    assert.deepEqual([kind.seen(g.state), kind.call(g.state)], [kind.after, kind.name.includes('refused') ? undefined : calls()], kind.name);
  }
});

test('#371: nothing is read for the screen while the page is out of view: a solve that ends meanwhile is read once it is back', async () => {
  const gates = [];
  const h = harness(usual({ '/api/lab/gate': () => { const gate = deferred(); gates.push(gate); return gate.promise; } }));
  await h.controller.start();
  await h.controller.build({ seated: 6 });
  assert.equal(h.state.solve.state, 'running');
  goAway(h);
  // The poll finds the solve done; the root is not read.
  await h.tick();
  assert.deepEqual([h.state.solve.state, h.state.node, h.posts('/api/lab/node').length], ['done', null, 0]);
  const back = h.controller.resume();
  await answerGate(gates, 0);
  await back;
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/node').length, h.state.node?.tag, h.state.veiled], [1, '', false]);
});

test('#371: a read owed across a cover is not made once it is no longer wanted (another tab, another class, a lock); one still wanted waits through "ask again" for the check that opens', async () => {
  // Another tab while covered: the step down is not read; the trainer tab reads its own.
  {
    const { g, before, gates, deliver } = await crossing(STEP);
    const back = g.controller.resume();
    await deliver();
    const moving = g.controller.setMode('trainer');
    await answerGate(gates, 0);
    await Promise.all([back, moving]);
    await g.controller.settled();
    assert.deepEqual([g.posts(STEP.route).length, Boolean(g.state.question), g.state.mode], [before + 1, true, 'trainer']);
  }
  // Another class is clicked while the combos are on their way, then the page comes back: the combos are no longer
  // wanted, and the click, whose turn finds the page covered, is not made (the design's §5): neither is read.
  {
    const kind = CROSSING[1];
    const { g, before, gates, deliver } = await crossing(kind);
    const picking = g.controller.select('QQ');
    const back = g.controller.resume();
    await deliver();
    await answerGate(gates, 0);
    await Promise.all([back, picking]);
    await g.controller.settled();
    assert.deepEqual([g.posts(kind.route).length, g.state.detail, g.state.veiled], [before + 1, null, false]);
  }
  // The check made on return finds a measurement run: locked, and nothing of the spot is read later.
  {
    const { g, before, gates, deliver } = await crossing(STEP);
    const back = g.controller.resume();
    await deliver();
    await answerGate(gates, 0, { ok: true, locked: true, code: 'GRID_LOCKED' });
    await back;
    assert.deepEqual([g.state.locked, g.state.spot, g.state.node], [true, null, null]);
    const next = g.controller.checkGate();
    await answerGate(gates, 1);
    await next;
    await g.controller.settled();
    assert.deepEqual([g.state.locked, g.state.veiled, g.posts(STEP.route).length], [false, false, before + 1]);
  }
  // The check made on return cannot say ("ask again"): still covered, still owed; the next check opens, and it is read once.
  {
    const { g, before, gates, deliver } = await crossing(STEP);
    const back = g.controller.resume();
    await deliver();
    await answerGate(gates, 0, { ok: true, locked: false, retry: true });
    await back;
    await g.controller.settled();
    assert.deepEqual([g.state.veiled, g.posts(STEP.route).length, g.state.node.tag], [true, before + 1, '']);
    const next = g.controller.checkGate();
    await answerGate(gates, 1);
    await next;
    await g.controller.settled();
    assert.deepEqual([g.state.veiled, g.posts(STEP.route).length, g.state.node.tag], [false, before + 2, '1']);
  }
});

test('#371: a gate check answered "open" while the page is out of view does not lift the cover, whether it was sent before or after the page went', async () => {
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({ '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }));
  holdGates = true;
  // Covered by the minute; one check is out, another waits behind it; then the page goes out of view.
  h.fireDeadlines();
  assert.equal(h.state.veiled, true);
  const first = h.controller.checkGate();
  await flush();
  const second = h.controller.checkGate();
  assert.notEqual(first, second);
  goAway(h);
  await answerGate(gates, 0);
  await first;
  // The second check had its turn out of view.
  await answerGate(gates, 1);
  await second;
  await h.controller.settled();
  assert.deepEqual([gates.length, h.state.veiled], [2, true], 'neither check lifted the cover of a page out of view');
  const back = h.controller.resume();
  await answerGate(gates, 2);
  await back;
  await h.controller.settled();
  assert.equal(h.state.veiled, false);
});

test('#371: the minute\'s cover too: an answer that comes under it is not put on screen but read again when a check opens, whether or not the page went out of view and came back first; what was on screen before a cover is not read again', async () => {
  // The same view: covered by the minute while the step down was on its way; the next check opens.
  {
    const { g, before, gates, deliver, calls } = await crossing(STEP);
    g.fireDeadlines();
    assert.equal(g.state.veiled, true);
    await deliver();
    assert.deepEqual(STEP.seen(g.state), STEP.none, 'not installed under the minute\'s cover');
    const check = g.controller.checkGate();
    await answerGate(gates, 0);
    await check;
    await g.controller.settled();
    assert.deepEqual([g.state.veiled, g.posts(STEP.route).length, STEP.seen(g.state), STEP.call(g.state)], [false, before + 2, STEP.after, calls()]);
  }
  // Covered by the minute; the answer comes; the check says "ask again"; the page goes and comes back; then "open".
  {
    const { g, before, gates, deliver, calls } = await crossing(STEP);
    g.fireDeadlines();
    await deliver();
    const check = g.controller.checkGate();
    await answerGate(gates, 0, { ok: true, locked: false, retry: true });
    await check;
    goAway(g);
    const back = g.controller.resume();
    await answerGate(gates, 1);
    await back;
    await g.controller.settled();
    const shown = g.states.filter((state) => !state.veiled && sameAs(STEP.seen(state), STEP.after));
    assert.deepEqual([g.posts(STEP.route).length, STEP.seen(g.state), STEP.call(g.state)], [before + 2, STEP.after, calls()]);
    assert.ok(shown.length > 0 && shown.every((state) => state.node.call === calls()), 'only the answer read in this view was ever shown');
  }
  // The minute is over by the clock, its timer not yet fired: a check asked for covers at once, before its turn.
  {
    const { g, before, gates, deliver, calls } = await crossing(STEP);
    g.clock.now += 3_600_000;
    const check = g.controller.checkGate();
    assert.equal(g.state.veiled, true, 'covered at the call');
    await deliver();
    assert.deepEqual(STEP.seen(g.state), STEP.none, 'not installed under that cover');
    await answerGate(gates, 0);
    await check;
    await g.controller.settled();
    assert.deepEqual([g.state.veiled, g.posts(STEP.route).length, STEP.seen(g.state), STEP.call(g.state)], [false, before + 2, STEP.after, calls()]);
  }
  // What was on screen before a cover stays, and is not read again when the cover is lifted.
  {
    const { g, before, gates, deliver } = await crossing(STEP);
    await deliver();
    assert.deepEqual(STEP.seen(g.state), STEP.after);
    goAway(g);
    const back = g.controller.resume();
    await answerGate(gates, 0);
    await back;
    await g.controller.settled();
    assert.deepEqual([g.state.veiled, g.posts(STEP.route).length, STEP.seen(g.state)], [false, before + 1, STEP.after]);
  }
});

test('#371: a read owed across a cover is kept when another cover comes before its turn: it is made once, by the check that opens last', async () => {
  const { g, before, gates, deliver, calls } = await crossing(STEP);
  const back = g.controller.resume();
  await deliver();
  // The return's check is out; "check now" waits behind it.
  await flush();
  const now = g.controller.checkGate();
  // The return's check opens: what the tab shows is read behind "check now".
  gates[0].resolve(OPEN);
  await back;
  await flush();
  // While "check now" is out, the page goes and comes back.
  goAway(g);
  const again = g.controller.resume();
  // "Check now" says "open", but for the view before: the cover stays; the read behind it finds the page covered.
  gates[1].resolve(OPEN);
  await now;
  await answerGate(gates, 2);
  await again;
  await g.controller.settled();
  assert.deepEqual([g.posts(STEP.route).length, STEP.seen(g.state), STEP.call(g.state), g.state.veiled], [before + 2, STEP.after, calls(), false]);
});

test('#371: a root owed across a cover and a read of the tab already waiting in the queue read it once between them', async () => {
  let holdPoll = false;
  let holdRoot = false;
  const pollSent = deferred();
  const pollHeld = deferred();
  const rootSent = deferred();
  const rootHeld = deferred();
  let calls = 0;
  const gates = [];
  const h = harness(usual({
    '/api/lab/solve': async (body, path) => {
      if (!path.includes('?')) return { ok: true, solve: running };
      if (holdPoll) { holdPoll = false; pollSent.resolve(); await pollHeld.promise; }
      return { ok: true, solve: done };
    },
    '/api/lab/node': async (body) => {
      calls += 1;
      const call = calls;
      if (holdRoot) { holdRoot = false; rootSent.resolve(); await rootHeld.promise; }
      return { ok: true, node: { ...ROOT, tag: body.path.join('/'), call }, solve: done };
    },
    '/api/lab/gate': () => { const gate = deferred(); gates.push(gate); return gate.promise; } }));
  await h.controller.start();
  await h.controller.setMode('trainer');
  await h.controller.build({ seated: 6 });
  holdPoll = true;
  holdRoot = true;
  // The poll is out; a check waits behind it; then the spot tab is opened, and its read waits behind the check.
  const poll = h.timers.shift()[1]();
  await pollSent.promise;
  const check = h.controller.checkGate();
  const toSpot = h.controller.setMode('spot');
  // The poll finds the solve done and reads the root at once (the spot tab is open); the page comes back meanwhile.
  pollHeld.resolve();
  await rootSent.promise;
  const back = h.controller.resume();
  assert.equal(back, check, 'the check that was waiting is the one made on return');
  rootHeld.resolve();
  await flush();
  assert.deepEqual([h.state.veiled, h.state.node], [true, null], 'the root that came under the cover is not put in place');
  await answerGate(gates, 0);
  await Promise.all([poll, check, toSpot]);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/node').length, h.state.node?.tag, h.state.node?.call, h.state.veiled], [2, '', 2, false]);
});

test('#371: a second choice clicked while the first answer\'s reply was on its way sends the first answer again, not the second', async () => {
  const held = deferred();
  const sent = deferred();
  let first = true;
  let kept = null;
  let busy = false;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({
    // The service keeps the first action it is sent; the same action again gets the same reply, another is refused.
    '/api/lab/answer': async (body) => {
      kept ??= body.action;
      const reply = body.action === kept ? { ok: true, grade: graded({ action: body.action }), recorded: true, solve: done } : { ok: false, code: 'LAB_ANSWERED' };
      if (first) { first = false; sent.resolve(); await held.promise; }
      return reply;
    },
    '/api/lab/spot': () => (busy ? { ok: false, code: 'LAB_BUSY' } : SPOT),
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
  holdGates = true;
  busy = true;
  const one = h.controller.answer(0);
  await sent.promise;
  // A check waits; a new spot is asked for (which lets the choices be pressed again); the second choice waits too.
  const check = h.controller.checkGate();
  const building = h.controller.build({ seated: 6 });
  const two = h.controller.answer(1);
  const back = h.controller.resume();
  held.resolve();
  await flush();
  assert.deepEqual([h.state.veiled, h.state.feedback, h.state.results.length], [true, null, 0], 'the grade that came under the cover is not put in place');
  // The first answer's turn is over; the second choice still holds the question: a third click is not taken.
  assert.equal(h.state.grading, true, 'the second choice\'s reservation is its own, not released by the first answer');
  const three = h.controller.answer(2);
  await answerGate(gates, 0);
  await Promise.all([one, check, building, two, back, three]);
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/answer').map((request) => request.body.action), [0, 0]);
  assert.deepEqual([h.state.feedback?.action, h.state.results.length, h.state.questionClosed, h.state.grading, h.state.error], [0, 1, null, false, 'LAB_BUSY']);
});

for (const click of ['retry', 'choice']) test(`#371: an answer sent again after a cover and refused as busy is answered, once its retry or another choice is clicked, with the action the service took (${click})`, async () => {
  const held = deferred();
  const sent = deferred();
  let first = true;
  let kept = null;
  let busy = false;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({
    '/api/lab/answer': async (body) => {
      if (busy) return { ok: false, code: 'LAB_BUSY' };
      kept ??= body.action;
      const reply = body.action === kept ? { ok: true, grade: graded({ action: body.action }), recorded: true, solve: done } : { ok: false, code: 'LAB_ANSWERED' };
      if (first) { first = false; sent.resolve(); await held.promise; }
      return reply;
    },
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
  holdGates = true;
  const one = h.controller.answer(0);
  await sent.promise;
  const back = h.controller.resume();
  held.resolve();
  await one;
  assert.deepEqual([h.state.feedback, h.state.results.length], [null, 0], 'the grade that came under the cover is not put in place');
  // The answer made again once the cover is lifted finds the service busy: its retry is the user's.
  busy = true;
  await answerGate(gates, 0);
  await back;
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/answer').length, Boolean(h.state.retryContent), h.state.grading, h.state.feedback], [2, true, false, null]);
  // The retry, or another choice, is clicked: the service took the first, and that is what is sent.
  busy = false;
  if (click === 'retry') h.controller.retryRead();
  else await h.controller.answer(1);
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/answer').map((request) => request.body.action), [0, 0, 0]);
  assert.deepEqual([h.state.feedback?.action, h.state.results.length, h.state.questionClosed, h.state.grading, Boolean(h.state.retryContent)], [0, 1, null, false, false]);
});

test('#371: with a service that keeps no record, an answer made again after a cover is the first choice, but a choice clicked after it failed as busy is graded as clicked', async () => {
  const held = deferred();
  const sent = deferred();
  let first = true;
  let busy = false;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(usual({
    '/api/lab/grade': async (body) => {
      if (busy) return { ok: false, code: 'LAB_BUSY' };
      const reply = { ok: true, grade: graded({ action: body.action }), solve: done };
      if (first) { first = false; sent.resolve(); await held.promise; }
      return reply;
    },
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
  holdGates = true;
  const one = h.controller.answer(0);
  await sent.promise;
  const back = h.controller.resume();
  held.resolve();
  await one;
  assert.equal(h.state.feedback, null);
  busy = true;
  await answerGate(gates, 0);
  await back;
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/grade').map((request) => request.body.action), Boolean(h.state.retryContent), h.state.grading], [[0, 0], true, false]);
  busy = false;
  await h.controller.answer(1);
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/grade').map((request) => request.body.action), [0, 0, 1]);
  assert.deepEqual([h.state.feedback?.action, h.state.results.length, h.state.grading], [1, 1, false]);
});

test('#371: an owed read that fails as busy leaves its retry to the user: a later cover lifted does not send it again', async () => {
  let busy = false;
  const kind = CROSSING[3];
  const { g, before, gates, deliver } = await crossing(kind, { give: (body, call) => (busy ? { ok: false, code: 'LAB_BUSY' } : kind.give(body, call)) });
  const back = g.controller.resume();
  await deliver();
  busy = true;
  await answerGate(gates, 0);
  await back;
  await g.controller.settled();
  assert.deepEqual([g.posts(kind.route).length, g.state.readError, Boolean(g.state.retryContent), g.state.grading], [before + 2, 'LAB_BUSY', true, false]);
  g.fireDeadlines();
  const check = g.controller.checkGate();
  await answerGate(gates, 1);
  await check;
  await g.controller.settled();
  assert.deepEqual([g.state.veiled, g.posts(kind.route).length, Boolean(g.state.retryContent)], [false, before + 2, true]);
});

test('#371: content put in place in a view that has not been covered since is that view\'s, whether or not its paints drew it: a cover lifted later shows it again without reading it (a failed paint draws less until the next one)', async () => {
  const failTwice = (g) => { let fails = 2; g.painter.during = () => { if (fails > 0) { fails -= 1; throw new Error('paint failed'); } }; return () => fails; };
  // A step down whose two paints fail.
  {
    const { g, before, gates, deliver } = await crossing(STEP);
    const left = failTwice(g);
    await deliver();
    assert.equal(left(), 0);
    goAway(g);
    const back = g.controller.resume();
    await answerGate(gates, 0);
    await back;
    await g.controller.settled();
    assert.deepEqual([g.state.veiled, STEP.seen(g.state), g.posts(STEP.route).length], [false, STEP.after, before + 1]);
  }
  // A grade, or a refusal for good, painted or not: nothing is sent again, and the grade is counted once.
  for (const [kind, failing] of [[CROSSING[3], true], [CROSSING[3], false], [CROSSING[5], false], [CROSSING[6], false], [CROSSING[4], false]]) {
    const { g, before, gates, deliver } = await crossing(kind);
    if (failing) failTwice(g);
    await deliver();
    assert.deepEqual(kind.seen(g.state), kind.after, kind.name);
    goAway(g);
    const back = g.controller.resume();
    await answerGate(gates, 0);
    await back;
    await g.controller.settled();
    assert.deepEqual([g.state.veiled, kind.seen(g.state), g.posts(kind.route).length, g.state.grading], [false, kind.after, before + 1, false], `${kind.name}${failing ? ', its paints failing' : ''}`);
  }
});

test('#371: the trends asked for before the page went out of view are not asked for while it is out of view', async () => {
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({ '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
  holdGates = true;
  const check = h.controller.checkGate();
  await flush();
  const loading = h.controller.loadHistory();
  goAway(h);
  await answerGate(gates, 0);
  await Promise.all([check, loading]);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/trainer-history').length, h.state.history, h.state.historyLoading], [0, null, false]);
});

test('#371: an answer owed across a cover is not sent once the page has lost its authorization, has made a new spot, or is closed', async () => {
  const kind = CROSSING[3];
  // A refused authorization, heard by the check made on return.
  {
    const { g, before, gates, deliver } = await crossing(kind);
    const back = g.controller.resume();
    await deliver();
    assert.deepEqual(kind.seen(g.state), kind.none, 'owed, not put in place');
    await answerGate(gates, 0, { ok: false, code: 'UNAUTHORIZED' });
    await back;
    await g.controller.settled();
    assert.deepEqual([g.controller.authLost(), g.posts(kind.route).length, g.state.question], [true, before + 1, null]);
  }
  // A new spot made while covered (a change is not held back by the cover): the old question goes, and what it owed.
  {
    const { g, before, gates, deliver } = await crossing(kind);
    const back = g.controller.resume();
    await deliver();
    assert.deepEqual(kind.seen(g.state), kind.none, 'owed, not put in place');
    const building = g.controller.build({ seated: 6 });
    await answerGate(gates, 0);
    await Promise.all([back, building]);
    await g.controller.settled();
    assert.deepEqual([g.posts(kind.route).length, g.posts('/api/lab/spot').length > 1], [before + 1, true]);
  }
  // The page is closed while the check made on return is out.
  {
    const { g, before, gates, deliver } = await crossing(kind);
    const back = g.controller.resume();
    await deliver();
    assert.deepEqual(kind.seen(g.state), kind.none, 'owed, not put in place');
    await flush();
    g.controller.dispose();
    gates[0]?.resolve(OPEN);
    await back;
    await g.controller.settled();
    assert.equal(g.posts(kind.route).length, before + 1);
  }
});

test('#371: a question owed across a cover is dealt again for the seat chosen meanwhile', async () => {
  const kind = CROSSING[2];
  const { g, before, gates, deliver } = await crossing(kind);
  const back = g.controller.resume();
  await deliver();
  g.controller.setSide(0);
  await answerGate(gates, 0);
  await back;
  await g.controller.settled();
  assert.deepEqual(g.posts(kind.route).slice(before).map((request) => request.body.side), [undefined, 0]);
  assert.deepEqual(kind.seen(g.state), kind.after);
});

test('#371: a read\'s retry is not used while the page is covered: it is still on offer once the cover is lifted, and made when the user asks', async () => {
  let busy = false;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({
    '/api/lab/node': (body) => (busy ? { ok: false, code: 'LAB_BUSY' } : { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }),
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }));
  holdGates = true;
  busy = true;
  await h.controller.descend(1);
  await h.controller.settled();
  assert.deepEqual([Boolean(h.state.retryContent), h.state.readError], [true, 'LAB_BUSY']);
  busy = false;
  const reads = h.posts('/api/lab/node').length;
  // Covered; the retry is clicked (a button a failed paint left in place); the check cannot say.
  const back = h.controller.resume();
  h.controller.retryRead();
  await answerGate(gates, 0, { ok: true, locked: false, retry: true });
  await back;
  await h.controller.settled();
  assert.deepEqual([h.state.veiled, h.posts('/api/lab/node').length, Boolean(h.state.retryContent)], [true, reads, true], 'nothing read, the retry still on offer');
  const check = h.controller.checkGate();
  await answerGate(gates, 1);
  await check;
  await h.controller.settled();
  assert.deepEqual([h.state.veiled, h.posts('/api/lab/node').length, Boolean(h.state.retryContent)], [false, reads, true], 'not made behind the user\'s back');
  h.controller.retryRead();
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/node').length, h.state.node.tag, h.state.retryContent], [reads + 1, '1', null]);
});

test('#371: going out of view covers the editor too: a submit waiting for its turn is not sent (the draft stays); and a check answered "locked" while the page is out of view still takes the content off', async () => {
  {
    let holding = false;
    const entered = deferred();
    const release = deferred();
    const h = await solvedPage(editing({
      '/api/lab/node': async (body) => { if (holding) { holding = false; entered.resolve(); await release.promise; } return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: done }; } }));
    await h.controller.openEditor();
    h.controller.paintClass('22');
    holding = true;
    const read = h.controller.descend(1);
    await entered.promise;
    const submit = h.controller.submitEdit();
    goAway(h);
    release.resolve();
    await Promise.all([read, submit]);
    await h.controller.settled();
    assert.deepEqual([h.posts('/api/lab/spot-edit').length, h.state.spot.spotId, h.state.editor?.draft?.[0]?.['22']], [0, SPOT.spotId, 1]);
  }
  {
    const gates = [];
    let holdGates = false;
    const h = await solvedPage(recording({ '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }));
    holdGates = true;
    const check = h.controller.checkGate();
    goAway(h);
    await answerGate(gates, 0, { ok: true, locked: true, code: 'GRID_LOCKED' });
    await check;
    assert.deepEqual([h.state.locked, h.state.spot, h.state.node], [true, null, null]);
  }
});

test('#371: a read made again once the cover is lifted, and crossed by another cover before its answer, is not put in place either: it is made once more', async () => {
  let holdNext = false;
  const replay = { sent: deferred(), release: deferred() };
  const { g, before, gates, deliver, calls } = await crossing(STEP, {
    give: async (body, call) => { if (holdNext) { holdNext = false; replay.sent.resolve(); await replay.release.promise; } return STEP.give(body, call); } });
  const back = g.controller.resume();
  await deliver();
  assert.deepEqual([STEP.seen(g.state), g.state.veiled], [STEP.none, true], 'the first answer, under the cover, is not put in place');
  holdNext = true;
  await answerGate(gates, 0);
  assert.equal(g.posts(STEP.route).length, before + 2, 'the check that opens makes the owed read once more');
  await replay.sent.promise;
  goAway(g);
  const again = g.controller.resume();
  replay.release.resolve();
  await back;
  await flush();
  assert.deepEqual([STEP.seen(g.state), g.state.veiled], [STEP.none, true], 'the answer of the read made again, crossed by a cover, is not put in place');
  await answerGate(gates, 1);
  await again;
  await g.controller.settled();
  assert.deepEqual([g.posts(STEP.route).length, STEP.seen(g.state), STEP.call(g.state), g.state.veiled, g.most()], [before + 3, STEP.after, calls(), false, 1]);
});

test('#371: a read answered "the solve moved on" while the page is out of view: the solve is looked at again, nothing is read while it is unseen, and once the cover is lifted the tab is read at the revision that stands', async () => {
  const held = deferred();
  const sent = deferred();
  let holding = false;
  let moved = false;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({
    '/api/lab/solve': (body, path) => ({ ok: true, solve: path.includes('?') ? (moved ? at(61) : done) : running }),
    '/api/lab/node': async (body) => {
      if (holding) { holding = false; sent.resolve(); await held.promise; return { ok: false, code: 'LAB_STALE' }; }
      return { ok: true, node: { ...ROOT, tag: body.path.join('/') }, solve: moved ? at(61) : done };
    },
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }));
  holdGates = true;
  holding = true;
  const going = h.controller.descend(1);
  await sent.promise;
  const reads = h.posts('/api/lab/node').length;
  goAway(h);
  moved = true;
  held.resolve();
  await going;
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/node').length, h.state.node, h.state.solve.revision, h.state.veiled], [reads, null, 61, true], 'nothing of the solve is read while unseen');
  const back = h.controller.resume();
  await answerGate(gates, 0);
  await back;
  await h.controller.settled();
  const last = h.posts('/api/lab/node').at(-1);
  assert.deepEqual([h.posts('/api/lab/node').length, last.body.revision, last.body.path, h.state.node?.tag, h.state.veiled], [reads + 1, 61, [], '', false]);
});

test('#371: an answer owed across a cover is left to a click on the same question that waits behind the read of the tab: that click sends the action the service took, or, with a service that keeps no record, its own', async () => {
  for (const logged of [false, true]) {
    const held = deferred();
    const sent = deferred();
    let first = true;
    let kept = null;
    const route = logged ? '/api/lab/answer' : '/api/lab/grade';
    const gates = [];
    let holdGates = false;
    const serve = async (body) => {
      kept ??= body.action;
      const reply = !logged || body.action === kept ? { ok: true, grade: graded({ action: body.action }), ...(logged ? { recorded: true } : {}), solve: done } : { ok: false, code: 'LAB_ANSWERED' };
      if (first) { first = false; sent.resolve(); await held.promise; }
      return reply;
    };
    const h = await solvedPage((logged ? recording : usual)({ [route]: serve,
      '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
    holdGates = true;
    const one = h.controller.answer(0);
    await sent.promise;
    const back = h.controller.resume();
    held.resolve();
    await one;
    assert.equal(h.state.feedback, null, 'not put in place under the cover');
    // The check made on return is out; another check waits behind it. The first opens: the tab's read waits behind the second.
    await flush();
    const next = h.controller.checkGate();
    gates[0].resolve(OPEN);
    await flush();
    assert.deepEqual([h.state.veiled, h.state.grading, gates.length], [false, false, 2]);
    // The second check is out; a choice is clicked: it waits behind the tab's read.
    const two = h.controller.answer(1);
    gates[1].resolve(OPEN);
    await Promise.all([back, next, two]);
    await h.controller.settled();
    const name = logged ? 'a service that keeps the record' : 'a service that keeps none';
    assert.deepEqual(h.posts(route).map((request) => request.body.action), logged ? [0, 0] : [0, 1], name);
    assert.deepEqual([h.state.feedback?.action, h.state.results.length, h.state.grading, h.state.questionClosed], [logged ? 0 : 1, 1, false, null], name);
  }
});

test('#371: a refusal for good that comes under a cover is not put in place; a choice clicked before the tab\'s read is sent as clicked (a refusal says nothing of what the service took), and its fresh refusal closes the question', async () => {
  const held = deferred();
  const sent = deferred();
  let first = true;
  let busy = false;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({
    '/api/lab/answer': async () => { if (first) { first = false; sent.resolve(); await held.promise; } return { ok: false, code: 'LAB_QUESTION_GONE' }; },
    '/api/lab/spot': () => (busy ? { ok: false, code: 'LAB_BUSY' } : SPOT),
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
  holdGates = true;
  busy = true;
  const one = h.controller.answer(0);
  await sent.promise;
  const check = h.controller.checkGate();
  const building = h.controller.build({ seated: 6 });
  const two = h.controller.answer(1);
  const back = h.controller.resume();
  held.resolve();
  await flush();
  assert.deepEqual([h.state.questionClosed, h.state.veiled], [null, true], 'the refusal that came under the cover is not put in place');
  await answerGate(gates, 0);
  await Promise.all([one, check, building, two, back]);
  await h.controller.settled();
  assert.deepEqual(h.posts('/api/lab/answer').map((request) => request.body.action), [0, 1]);
  assert.deepEqual([h.state.questionClosed, h.state.grading, h.state.results.length, h.state.retryContent], ['LAB_QUESTION_GONE', false, 0, null]);
});

test('#371: an answer owed across a cover gives way to a newer answer of the question that is sent: if that one fails as busy only its retry is left, and the owed answer is not sent later', async () => {
  const held = deferred();
  const sent = deferred();
  let first = true;
  let busy = false;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(usual({
    '/api/lab/grade': async (body) => {
      if (first) { first = false; sent.resolve(); await held.promise; return { ok: true, grade: graded({ action: body.action }), solve: done }; }
      return busy ? { ok: false, code: 'LAB_BUSY' } : { ok: true, grade: graded({ action: body.action }), solve: done };
    },
    '/api/lab/spot': () => (busy ? { ok: false, code: 'LAB_BUSY' } : SPOT),
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
  holdGates = true;
  busy = true;
  const one = h.controller.answer(0);
  await sent.promise;
  const check = h.controller.checkGate();
  const building = h.controller.build({ seated: 6 });
  const two = h.controller.answer(1);
  const back = h.controller.resume();
  held.resolve();
  await flush();
  assert.equal(h.state.feedback, null, 'not put in place under the cover');
  await answerGate(gates, 0);
  await Promise.all([one, check, building, two, back]);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/grade').map((request) => request.body.action), Boolean(h.state.retryContent), h.state.feedback], [[0, 1], true, null]);
  // A change that fails takes the retry away and reads the tab again: nothing of the owed answer is sent.
  await h.controller.build({ seated: 6 });
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/grade').map((request) => request.body.action), h.state.feedback, h.state.results.length, h.state.grading], [[0, 1], null, 0, false]);
});

test('#371: a change clicked while a choice waits behind the tab\'s read takes the click\'s reservation, not its turn: the owed answer is still left to that click', async () => {
  for (const logged of [false, true]) {
    const held = deferred();
    const sent = deferred();
    let first = true;
    const route = logged ? '/api/lab/answer' : '/api/lab/grade';
    const gates = [];
    let holdGates = false;
    let busy = false;
    const h = await solvedPage((logged ? recording : usual)({
      [route]: async (body) => {
        if (first) { first = false; sent.resolve(); await held.promise; }
        return { ok: true, grade: graded({ action: logged ? 0 : body.action }), ...(logged ? { recorded: true } : {}), solve: done };
      },
      '/api/lab/spot': () => (busy ? { ok: false, code: 'LAB_BUSY' } : SPOT),
      '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
    holdGates = true;
    busy = true;
    const one = h.controller.answer(0);
    await sent.promise;
    const back = h.controller.resume();
    held.resolve();
    await one;
    await flush();
    const next = h.controller.checkGate();
    gates[0].resolve(OPEN);
    await flush();
    const two = h.controller.answer(1);
    // A change that will fail is clicked while the second check is out: it takes every reservation, as before.
    const building = h.controller.build({ seated: 6 });
    assert.equal(h.state.grading, false);
    gates[1].resolve(OPEN);
    await Promise.all([back, next, two, building]);
    await h.controller.settled();
    const name = logged ? 'a service that keeps the record' : 'a service that keeps none';
    assert.deepEqual(h.posts(route).map((request) => request.body.action), logged ? [0, 0] : [0, 1], name);
    assert.deepEqual([h.state.feedback?.action, h.state.results.length, h.state.grading], [logged ? 0 : 1, 1, false], name);
  }
});

test('#371: an answer whose reply was lost leaves no action taken: a refusal of another choice that comes under a cover is asked again, unless a click on the choice the service did take comes first and brings its grade back', async () => {
  for (const clickFirst of [true, false]) {
    let kept = null;
    let rows = 0;
    let lose = true;
    let refusals = 0;
    const refusal = { sent: deferred(), held: deferred() };
    const gates = [];
    let holdGates = false;
    const h = await solvedPage(recording({
      '/api/lab/answer': async (body) => {
        if (kept === null) { kept = body.action; rows += 1; }
        if (lose) { lose = false; throw new Error('the connection dropped after the service took the answer'); }
        if (body.action !== kept) {
          refusals += 1;
          if (refusals === 1) { refusal.sent.resolve(); await refusal.held.promise; }
          return { ok: false, code: 'LAB_ANSWERED' };
        }
        return { ok: true, grade: graded({ action: kept }), recorded: true, solve: done };
      },
      '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
    holdGates = true;
    await h.controller.answer(0);
    assert.deepEqual([h.state.readError, Boolean(h.state.retryContent), h.state.grading, h.state.feedback], ['CONNECTION', true, false, null]);
    const one = h.controller.answer(1);
    await refusal.sent.promise;
    const back = h.controller.resume();
    refusal.held.resolve();
    await one;
    assert.deepEqual([h.state.questionClosed, h.state.veiled], [null, true], 'the refusal that came under the cover is not put in place');
    await flush();
    const next = h.controller.checkGate();
    gates[0].resolve(OPEN);
    await flush();
    const two = clickFirst ? h.controller.answer(0) : Promise.resolve();
    gates[1].resolve(OPEN);
    await Promise.all([back, next, two]);
    await h.controller.settled();
    const name = clickFirst ? 'the click on the choice taken comes first' : 'no click';
    assert.deepEqual(h.posts('/api/lab/answer').map((request) => request.body.action), clickFirst ? [0, 1, 0] : [0, 1, 1], name);
    assert.deepEqual([h.state.feedback?.action ?? null, h.state.questionClosed, h.state.results.length, rows], clickFirst ? [0, null, 1, 1] : [null, 'LAB_ANSWERED', 0, 1], name);
  }
});

test('#371: an owed answer left to a waiting click whose turn then finds the page covered again is made by the next show() once the cover is lifted', async () => {
  const held = deferred();
  const sent = deferred();
  let first = true;
  const gates = [];
  let holdGates = false;
  const h = await solvedPage(recording({
    '/api/lab/answer': async (body) => {
      if (first) { first = false; sent.resolve(); await held.promise; }
      return { ok: true, grade: graded({ action: body.action }), recorded: true, solve: done };
    },
    '/api/lab/gate': () => { if (!holdGates) return OPEN; const gate = deferred(); gates.push(gate); return gate.promise; } }), 'trainer');
  holdGates = true;
  const one = h.controller.answer(0);
  await sent.promise;
  const back = h.controller.resume();
  held.resolve();
  await one;
  await flush();
  // The first check opens; the tab's read waits behind a second check, then a third check, then a click.
  const second = h.controller.checkGate();
  gates[0].resolve(OPEN);
  await flush();
  const third = h.controller.checkGate();
  const two = h.controller.answer(1);
  gates[1].resolve(OPEN);
  await flush();
  // The tab's read has left the owed answer to the click; the page goes out of view before the click's turn.
  assert.deepEqual([h.posts('/api/lab/answer').length, h.state.feedback, gates.length], [1, null, 3]);
  goAway(h);
  gates[2].resolve(OPEN);
  await Promise.all([back, second, third, two]);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/answer').length, h.state.veiled, h.state.grading], [1, true, false], 'the click whose turn found the page covered is not sent');
  const again = h.controller.resume();
  await answerGate(gates, 3);
  await again;
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/answer').map((request) => request.body.action), h.state.feedback?.action, h.state.results.length, h.state.grading], [[0, 0], 0, 1, false]);
});

test('#371: an answer that fails releases only its own reservation: a later click on the same question, waiting for its turn, keeps the choices closed', async () => {
  const held = deferred();
  const sent = deferred();
  let first = true;
  let busy = false;
  const h = await solvedPage(usual({
    '/api/lab/grade': async (body) => {
      if (first) { first = false; sent.resolve(); await held.promise; return { ok: false, code: 'LAB_BUSY' }; }
      return { ok: true, grade: graded({ action: body.action }), solve: done };
    },
    '/api/lab/spot': () => (busy ? { ok: false, code: 'LAB_BUSY' } : SPOT) }), 'trainer');
  busy = true;
  const one = h.controller.answer(0);
  await sent.promise;
  // A change takes the first click's reservation; the second click reserves the question and waits behind it.
  const building = h.controller.build({ seated: 6 });
  const two = h.controller.answer(1);
  held.resolve();
  await one;
  assert.equal(h.state.grading, true, 'the first answer\'s failure does not release the second click\'s reservation');
  const three = h.controller.answer(2);
  await Promise.all([building, two, three]);
  await h.controller.settled();
  assert.deepEqual([h.posts('/api/lab/grade').map((request) => request.body.action), h.state.feedback?.action, h.state.results.length, h.state.grading], [[0, 1], 1, 1, false]);
});

test('#487 a solve against a bot in words: its phase, what it found, its decisions, its refusals, and practice against it kept apart', async () => {
  const format = await import('../server/drill-public/lab-format.js');
  for (const name of ['LAB_BOTS_KO', 'botLabel', 'botNodeLine', 'botPhaseLine', 'botSummaryLines', 'LAB_BOT_SPOT_KO']) assert.ok(Object.hasOwn(format, name), `the page's words have ${name}`);
  const { LAB_BOTS_KO, botLabel, botNodeLine, botPhaseLine, botSummaryLines, LAB_BOT_SPOT_KO } = format;
  const { EXPLOIT_POLICY_IDS } = await import('../training/solver/exploit.js');
  // Every bot the service offers has a name of its own on the page.
  assert.deepEqual(Object.keys(LAB_BOTS_KO).sort(), [...EXPLOIT_POLICY_IDS].sort());
  assert.equal(new Set(Object.values(LAB_BOTS_KO)).size, EXPLOIT_POLICY_IDS.length);
  assert.equal(botLabel('maniac-v3'), '매우 공격적(Maniac)');
  assert.equal(botLabel('other-v9'), 'other-v9');
  // The phase, said before the rest of the line; nothing for a solve without a bot.
  assert.equal(botPhaseLine({ state: 'running' }), '');
  assert.equal(botPhaseLine({ exploit: { policyId: 'nit-v3', side: 0, seeds: 32, phase: 'convert' } }), '매우 타이트(Nit) 상대 · 봇 전략을 트리로 옮기는 중');
  assert.equal(botPhaseLine({ exploit: { policyId: 'nit-v3', side: 0, seeds: 32, phase: 'solve' } }), '매우 타이트(Nit) 상대 · 균형 풀이 중');
  assert.equal(botPhaseLine({ exploit: { policyId: 'nit-v3', side: 0, seeds: 32, phase: 'done' } }), '매우 타이트(Nit) 상대 · 최적 대응까지 끝');
  assert.equal(botPhaseLine({ exploit: { policyId: 'nit-v3', side: 0, seeds: 32, phase: null } }), '매우 타이트(Nit) 상대 · 단계 모름');
  // What it found: the values with their seeds' errors, whether the gain is told apart from them, a loose equilibrium,
  // the sizes moved.
  const summary = { value: 1.234, valueSe: 0.05, eqValue: 0.4, eqVsBot: 0.5, gain: 0.734, gainSe: 0.4, indistinguishable: true, eq: { iterations: 40, gapShare: 0.0213, converged: false },
    blocks: 2, distinct: 2, sizes: { mapped: 3, unmapped: 1, p50: 0.05, p90: 0.1, max: 0.2 }, shares: { value: 0.1234, gain: 0.0734 } };
  assert.deepEqual(botSummaryLines(summary), [
    '최적 대응 값: 쌍당 1.23BB ± 0.05(팟의 12.3%, 시드 묶음 2개)',
    '균형 전략을 그대로 쓸 때 봇 상대 값: 0.5BB · 균형 게임 값: 0.4BB',
    '공략 이득: 0.73BB ± 0.4(팟의 7.3%) — 시드 편차와 구분되지 않음',
    '균형 풀이가 덜 풀려(균형까지 팟의 2.13%) 이득은 참고값입니다.',
    '봇의 레이즈를 트리 크기로 옮긴 것: 3건, 옮기지 못한 것 1건 · 오차(팟 대비) 중앙 5.0% · 90% 10.0% · 최대 20.0%',
  ]);
  const settled = botSummaryLines({ ...summary, indistinguishable: false, eq: { ...summary.eq, converged: true }, sizes: { mapped: 0, unmapped: 0, p50: null, p90: null, max: null } });
  assert.equal(settled.length, 4);
  assert.equal(settled[2], '공략 이득: 0.73BB ± 0.4(팟의 7.3%)');
  assert.equal(settled[3], '봇의 레이즈를 트리 크기로 옮긴 것: 0건');
  assert.deepEqual(botSummaryLines(null), []);
  // A decision of the bot says so; any other says nothing.
  assert.equal(botNodeLine({ kind: 'decision' }), '');
  assert.equal(botNodeLine({ kind: 'decision', locked: true }), '봇의 결정입니다: 봇 정책을 이 트리로 옮긴 고정 전략입니다.');
  assert.equal(botNodeLine({ kind: 'decision', locked: true, sizes: { mapped: 1, unmapped: 0, p50: 0.03, p90: 0.03, max: 0.03 } }),
    '봇의 결정입니다: 봇 정책을 이 트리로 옮긴 고정 전략입니다. 이 결정에서 옮긴 레이즈: 1건 · 오차(팟 대비) 중앙 3.0% · 90% 3.0% · 최대 3.0%');
  // The refusals, with their reasons.
  assert.equal(labError('LAB_SPEC_INVALID', { code: 'LAB_SPEC_INVALID', reason: 'exploit-spot' }), LAB_BOT_SPOT_KO);
  assert.match(labError('LAB_SPEC_INVALID', { code: 'LAB_SPEC_INVALID', reason: 'exploit' }), /아는 봇이 아닙니다/);
  assert.match(labError('LAB_TOO_LARGE', { code: 'LAB_TOO_LARGE', reason: 'policy-calls' }), /봇 정책을 너무 많이 불러야 합니다\. 더 가벼운 벳 크기/);
  // Practice against a bot is counted apart; without any, the summary is word for word what it was.
  const free = [{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: true, converged: true, gapShare: 0.04 }];
  assert.equal(sessionSummary(free), '이 창의 연습: 문제 2개 · 견줄 수 있었던 답 2개 · 그 답들의 평균 차이 팟의 3.0%');
  assert.equal(sessionSummary([...free, { comparable: true, converged: true, gapShare: 0.25, locked: true }]),
    '이 창의 연습: 문제 2개 · 견줄 수 있었던 답 2개 · 그 답들의 평균 차이 팟의 3.0% · 고정한 상대로 답한 1개는 이 평균과 따로입니다');
  assert.equal(sessionSummary([{ comparable: true, converged: true, gapShare: 0.25, locked: true }, { comparable: true, converged: true, gapShare: 0, locked: false }]),
    '이 창의 연습: 문제 1개 · 견줄 수 있었던 답 1개 · 그 답들의 평균 차이 팟의 0.0% · 고정한 상대로 답한 1개는 이 평균과 따로입니다');
  // Beside answers of a tournament spot (#445 PR-D: chips and prizes each summed on its own), an answer against a bot is in
  // neither sum and is said apart, after the loose ones.
  const both = [{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: true, converged: true, gapShare: 0.5, icm: true },
    { comparable: true, converged: false, gapShare: 0.9, icm: true }];
  assert.equal(sessionSummary([...both, { comparable: true, converged: true, gapShare: 0.25, locked: true }]),
    '이 창의 연습: 문제 3개 · 칩 EV 문제 1개(견줄 수 있었던 답 1개, 평균 차이 팟의 2.0%) · 토너먼트($EV) 문제 2개(견줄 수 있었던 답 1개, 평균 차이 각자 몫의 팟 값의 50.0%) · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다 · 고정한 상대로 답한 1개는 이 평균과 따로입니다');
  assert.equal(sessionSummary(both),
    '이 창의 연습: 문제 3개 · 칩 EV 문제 1개(견줄 수 있었던 답 1개, 평균 차이 팟의 2.0%) · 토너먼트($EV) 문제 2개(견줄 수 있었던 답 1개, 평균 차이 각자 몫의 팟 값의 50.0%) · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
});

// ---- how an amount is written (#596) --------------------------------------------------------------------------------
test('an amount that ends in a half is rounded one way however it was worked out, on both sides of zero, wherever it is written (#596)', () => {
  // (The same call of 4.225 BB: the number itself, a hair less a hundred times over, and what two amounts of a tree leave, a hair more.)
  const [told, left] = [4.225, 12.675 - 8.45];
  assert.notEqual(told, left);
  for (const toCall of [told, left]) assert.equal(actionLabel({ kind: 'call', to: toCall }, { ...NODE, toCall, commit: [0, 0] }), '콜 4.23', String(toCall));
  assert.equal(decisionRow({ decisionId: 'd', street: 'turn', action: 'call', amount: 169, eligible: true, reason: null }, 40).text, '턴 · 콜 4.23BB', 'as the chips it was paid in');
  assert.equal(historyLine([{ player: 0, kind: 'bet', to: 8.45 }, { player: 1, kind: 'raise', to: 12.675 }, { player: 0, kind: 'call', to: 12.675 }], ['BB', 'BTN']), 'BB 벳 8.45 → BTN 레이즈 12.68까지 → BB 콜 4.23');
  assert.deepEqual([1.005, -1.005, 0, -0.004, 2].map((value) => words.evText(value, { sign: true })), ['+1.01', '-1.01', '+0.00', '-0.00', '+2.00']);
  assert.deepEqual([1.005, -1.005, 2, null, undefined].map((value) => words.evText(value)), ['1.01', '-1.01', '2.00', '값 없음', '값 없음']);
  assert.deepEqual([bb(-4.225), bb(-0.004), bb(3), bb(NaN)], ['-4.23', '0', '3', '—']);
});

test('a size that a sentence says is outside the chart\'s is never written as one of the chart\'s (#596)', () => {
  const said = (ranges, sizes) => spotLines({ street: 'turn', pot: 9.1, stack: 95.7 }, { origin: 'replay', seated: 6, potType: '3bp', positions: ['BB', 'BTN'], tree: 'light', openBb: 2.5, threeBetBb: 8, ranges, ...sizes }).at(-1);
  const depth = (depthBb) => said({ projection: ['depth'], depthBb }, {});
  const open = (openBb) => said({ projection: ['open-size'], depthBb: 100 }, { openBb });
  const third = (threeBetBb) => said({ projection: ['3bet-size'], depthBb: 100 }, { threeBetBb });
  for (const [text, words] of [[depth(79.9999), '스택 깊이 79.9999BB는 기준표 범위(80~150BB)'], [depth(150.0025), '스택 깊이 150.003BB는'], [depth(79.5), '스택 깊이 79.5BB는'],
    [open(3.0001), '오픈 3.0001BB는 기준표 크기(2~3BB)'], [open(1.996), '오픈 1.996BB는'], [open(3.5), '오픈 3.5BB는'],
    [third(12.004), '3벳 12.004BB는 기준표 크기(6~12BB)'], [third(5.9999), '3벳 5.9999BB는'],
    // One that the service rounded to the very bound: on which side of it is what is known.
    [depth(80), '스택 깊이 80BB 미만은'], [depth(150), '스택 깊이 150BB 초과는'], [open(3), '오픈 3BB 초과는'], [open(2), '오픈 2BB 미만은'], [third(12), '3벳 12BB 초과는'], [third(6), '3벳 6BB 미만은']]) assert.ok(text.includes(words), `${words}: ${text}`);
  // (A service that does not say the size: as before.)
  for (const none of [undefined, null]) assert.ok(open(none).includes('오픈 —BB는 기준표 크기(2~3BB)'), open(none));
  const row = (depthBb) => decisionRow({ decisionId: 'd', street: 'turn', action: 'check', amount: 0, eligible: false, reason: 'no-preflop-range', depthBb }, 100).reason;
  for (const [value, words] of [[24.9975, '24.998BB인데'], [25, '25BB 미만인데'], [250, '250BB 초과인데'], [250.004, '250.004BB인데'], [10, '10BB인데'], [300.5, '300.5BB인데']]) assert.ok(row(value).includes(` ${words}`), row(value));
});
