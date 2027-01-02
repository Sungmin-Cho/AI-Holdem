// #445 PR-D: the lab page's words for its views, the flop's trainer and tournament spots (server/drill-public/lab-format.js)
// — pure functions, no page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ICM_UNIT_KO, LAB_EQUITY_NOTE_KO, LAB_EV_NOTE_KO, LAB_HISTORY_PRIZE_SHARE_KO, VIEW_LABELS, categoryLabel, flopEstimateNotes, gradeView, inCategory, labError, matrixModel, sessionSummary, solveLine,
  trainerHistoryView, valueMatrixModel } from '../server/drill-public/lab-format.js';
import { summarizeTrainer } from '../tools/lab-trainer-log.js';
import { DRAW_CATEGORIES, MADE_CATEGORIES, drawCategories, madeCategory } from '../training/solver/views.js';
import { cardInt } from '../shared/poker-eval.js';

const NODE = { kind: 'decision', street: 'river', player: 1, pot: 12, toCall: 4, commit: [4, 0], board: ['Ks', '9d', '4c', '7h', '2s'], reached: true, lineShare: 0.4,
  actions: [{ kind: 'fold', to: null, supported: true }, { kind: 'call', to: 4, supported: true }, { kind: 'raise', to: 14, supported: true }, { kind: 'allin', to: 60, supported: false }],
  overall: [0.5, 0.4, 0.099, 0.001],
  classes: [{ cls: 'AKs', combos: 3, share: 0.6, freq: [0, 0.75, 0.25, 0], ev: [0, 3.2, 3.4, null] }, { cls: '72o', combos: 0.2, share: 0.0006, freq: [1, 0, 0, 0], ev: [0, -4, -9, null] }],
  opponent: [{ cls: 'QQ', share: 0.7 }, { cls: 'AKs', share: 0.3 }] };
const graded = (over = {}) => ({ node: { ...NODE, hand: { cards: ['Ah', 'Kh'], reached: true, reach: 1, freq: [0, 0.75, 0.25, 0], ev: [0, 3.2, 3.4, null] } }, action: 1, comparable: true, reason: null, outside: false,
  best: 3.4, bestAction: 2, alternatives: 3, gap: 0.2, gapShare: 0.0167, band: 'clear', frequency: 0.75, ...over });

test('a grade of a tournament spot is in prize-equivalent big blinds, its gap a share of what the pot is worth to the player who acts there', () => {
  const icm = gradeView(graded(), { icm: true, potValue: 1.844989 });
  assert.equal(icm.lines[0], `이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.2${ICM_UNIT_KO}(그 사람 몫의 팟 값 1.84${ICM_UNIT_KO} 대비 1.7%).`);
  assert.deepEqual(icm.rows.map((row) => row.evText), [`+0.00${ICM_UNIT_KO}`, `+3.20${ICM_UNIT_KO}`, `+3.40${ICM_UNIT_KO}`, '값 없음']);
  assert.ok(icm.rows.every((row) => row.evText === '값 없음' || row.evText.endsWith(ICM_UNIT_KO)));
  // Its pot value not read (yet): the share is said of it all the same, without a number.
  assert.equal(gradeView(graded(), { icm: true }).lines[0], `이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.2${ICM_UNIT_KO}(그 사람 몫의 팟 값 대비 1.7%).`);
  // A chip spot's is as it was.
  assert.equal(gradeView(graded()).lines[0], '이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.2BB(팟의 1.7%).');
  assert.ok(gradeView(graded()).rows.every((row) => row.evText === '값 없음' || row.evText.endsWith('BB')));
});

test('the best action is the one the grade names: a gap that rounds to nothing is said as less than the shown unit, never as the best (dd4)', () => {
  // The grade's own: the action taken is the best.
  assert.equal(gradeView(graded({ action: 2, gap: 0, gapShare: 0, band: 'close' })).lines[0], '이 패에서 값이 가장 높은 행동을 골랐습니다.');
  // Another is better by less than a thousandth (gapShare 0 once rounded, 4.6e-5 before): not the best.
  const tiny = gradeView(graded({ action: 1, gap: 0, gapShare: 0, band: 'close' }));
  assert.equal(tiny.lines[0], '이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.001BB 미만.');
  // Of a tournament spot, its share of what the pot is worth to the player is said all the same (dd3: 45% of a short stack's).
  assert.equal(gradeView(graded({ action: 1, gap: 0, gapShare: 0.45, band: 'wide' }), { icm: true, potValue: 1.2 }).lines[0],
    `이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.001${ICM_UNIT_KO} 미만(그 사람 몫의 팟 값 1.2${ICM_UNIT_KO} 대비 45.0%).`);
});

test('small gaps and small pot values keep what they are: three decimals where two would say nothing, "less than" below a thousandth (r1 of #445 PR-D)', () => {
  // astra's three seats: a gap of 0.001 is a third of what the pot is worth (0.002061) to the player who folds there.
  assert.equal(gradeView(graded({ gap: 0.001, gapShare: 0.3338, band: 'wide' }), { icm: true, potValue: 0.002061 }).lines[0],
    `이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.001${ICM_UNIT_KO}(그 사람 몫의 팟 값 0.002${ICM_UNIT_KO} 대비 33.4%).`);
  assert.equal(gradeView(graded({ gap: 0.003, gapShare: 0.0003, band: 'close' })).lines[0], '이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.003BB(팟의 0.0%).');
  assert.equal(gradeView(graded({ gap: 0, gapShare: 0.6, band: 'wide' }), { icm: true, potValue: 0.0003 }).lines[0],
    `이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.001${ICM_UNIT_KO} 미만(그 사람 몫의 팟 값 0.001${ICM_UNIT_KO} 미만 대비 60.0%).`);
  // Two decimals where they say it, as before.
  assert.equal(gradeView(graded({ gap: 0.236, gapShare: 0.02 })).lines[0], '이 패에서 값이 가장 높은 행동: 레이즈 14까지. 고른 행동과의 차이: 0.24BB(팟의 2.0%).');
});

test('a window\'s practice sums chip answers and tournament answers each on its own: two units are never averaged together', () => {
  // Chips only: as it always was.
  assert.equal(sessionSummary([{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: true, converged: true, gapShare: 0.04 }]),
    '이 창의 연습: 문제 2개 · 견줄 수 있었던 답 2개 · 그 답들의 평균 차이 팟의 3.0%');
  const mixed = sessionSummary([{ comparable: true, converged: true, gapShare: 0.02 }, { comparable: true, converged: true, gapShare: 0.5, icm: true },
    { comparable: true, converged: false, gapShare: 0.9, icm: true }, { comparable: false, converged: true, gapShare: 0, icm: true }]);
  assert.equal(mixed, '이 창의 연습: 문제 4개 · 칩 EV 문제 1개(견줄 수 있었던 답 1개, 평균 차이 팟의 2.0%) · 토너먼트($EV) 문제 3개(견줄 수 있었던 답 1개, 평균 차이 각자 몫의 팟 값의 50.0%) · 덜 풀린 풀이에서 답한 1개는 평균에서 뺐습니다');
  assert.equal(sessionSummary([{ comparable: false, converged: true, gapShare: 0, icm: true }]), '이 창의 연습: 문제 1개 · 칩 EV 문제 0개(견줄 수 있었던 답 0개) · 토너먼트($EV) 문제 1개(견줄 수 있었던 답 0개)');
});

test('the trends say how many answers were kept apart, when there are any, and count none of them', () => {
  const empty = { ok: true, ...summarizeTrainer({ status: 'absent' }, { now: Date.parse('2026-12-01T12:00:00.000Z'), period: '7d', current: { chart: () => null } }) };
  const plain = trainerHistoryView(empty);
  assert.equal(Object.hasOwn(plain, 'apart'), false);
  assert.deepEqual(trainerHistoryView({ ...empty, flopIcm: { answers: 0 } }), plain);
  const told = trainerHistoryView({ ...empty, flopIcm: { answers: 7 } });
  assert.equal(told.apart, '플랍·토너먼트($EV) 스팟의 답 7개는 따로 남겼고 위 추세에 넣지 않았습니다.');
  assert.deepEqual({ ...told, apart: undefined }, { ...plain, apart: undefined }, 'nothing else changes');
  for (const odd of [{ answers: -1 }, { answers: 1.5 }, { answers: '7' }, null, []]) assert.equal(Object.hasOwn(trainerHistoryView({ ...empty, flopIcm: odd }), 'apart'), false, JSON.stringify(odd));
  // The trends' own record cannot be read: the answers kept apart are read from their own file, and said all the same (r4).
  for (const reason of ['newer', 'corrupt', 'unavailable', 'charts']) {
    const unreadable = trainerHistoryView({ available: false, reason, flopIcm: { answers: 3 } });
    assert.ok(unreadable.unavailable.length > 0, reason);
    assert.equal(unreadable.apart, '플랍·토너먼트($EV) 스팟의 답 3개는 따로 남겼고 위 추세에 넣지 않았습니다.', reason);
    assert.deepEqual(trainerHistoryView({ available: false, reason }), { unavailable: unreadable.unavailable }, reason);
    assert.deepEqual(trainerHistoryView({ available: false, reason, flopIcm: { answers: 0 } }), { unavailable: unreadable.unavailable }, reason);
  }
});

// The trends of what is kept apart (#543), as the service sends them: each the shape of the first record's trends.
const trendsOf = (over = {}) => ({ available: true, period: '30d', totals: { answers: 2, comparable: 1, excluded: { otherVersion: 0, edited: 0, incomparable: 0, unconverged: 1 } },
  metrics: { answers: 1, meanGapShare: 0.125, closeShare: 0, bands: { close: 0, clear: 0, wide: 1 } }, byDay: [{ date: '2026-12-01', answers: 2, comparable: 1, meanGapShare: 0.125, closeShare: 0 }],
  byKind: [{ street: 'flop', potType: 'srp', seat: 'ip', answers: 2, comparable: 1, meanGapShare: 0.125, closeShare: 0 }, { street: 'turn', potType: 'srp', seat: 'ip', answers: 0, comparable: 0, meanGapShare: null, closeShare: null }],
  byTree: [{ tree: 'custom', answers: 2, comparable: 1, meanGapShare: 0.125, closeShare: 0 }], retention: { kept: 2, dropped: 0, lastDroppedAt: null, oldestKeptAt: null, oldestKeptDate: '2026-12-01', skippedRows: 0 }, ...over });
const nothingKept = trendsOf({ totals: { answers: 0, comparable: 0, excluded: { otherVersion: 0, edited: 0, incomparable: 0, unconverged: 0 } }, metrics: { answers: 0 }, byDay: [], byKind: [], byTree: [],
  retention: { kept: 0, dropped: 0, lastDroppedAt: null, oldestKeptAt: null, oldestKeptDate: null, skippedRows: 0 } });

test('the answers kept apart have trends of their own, the flop\'s and the tournament\'s, said by the same rules (#543)', () => {
  const empty = { ok: true, ...summarizeTrainer({ status: 'absent' }, { now: Date.parse('2026-12-01T12:00:00.000Z'), period: '7d', current: { chart: () => null } }) };
  const whole = { dropped: 0, lastDroppedAt: null, skippedRows: 0 };
  const view = (flopIcm) => trainerHistoryView({ ...empty, flopIcm });
  const told = view({ answers: 4, flop: trendsOf(), tournament: trendsOf(), retention: whole });
  assert.equal(told.apart, '플랍·토너먼트($EV) 스팟의 답 4개는 따로 남겼고 위 추세와 섞지 않고 아래에 따로 셉니다.');
  assert.equal(Object.hasOwn(told, 'apartKept'), false);
  assert.deepEqual(told.sections.map(({ key, title, caption }) => [key, title, caption]), [['flop', '플랍 스팟(칩 EV) 답', null], ['tournament', '토너먼트($EV) 스팟 답', LAB_HISTORY_PRIZE_SHARE_KO]]);
  const [flop, prizes] = told.sections;
  assert.equal(flop.headline, '견줄 수 있었던 답 1개 · 모델과의 평균 차이 팟의 12.5% · 거의 같음(팟의 1% 이하) 0% · 구간: 거의 같음 0 · 차이 있음 0 · 큰 차이 1');
  assert.equal(prizes.headline, '견줄 수 있었던 답 1개 · 모델과의 평균 차이 각자 몫의 팟 값의 12.5% · 거의 같음(각자 몫의 팟 값의 1% 이하) 0% · 구간: 거의 같음 0 · 차이 있음 0 · 큰 차이 1');
  assert.equal(flop.excluded, '기록된 답 2개 중 빠진 답: 덜 풀린 풀이 1');
  assert.deepEqual(flop.kinds.map(({ label }) => label), ['플랍 · 싱글 레이즈 팟 · 나중에 행동(IP)']);
  assert.deepEqual(flop.trees, [{ label: '직접 정한 크기', text: '답 2개, 견줄 수 있었던 답 1개 · 평균 차이 팟의 12.5% · 거의 같음 0%' }]);
  assert.equal(prizes.days[0].text, '답 2개, 견줄 수 있었던 답 1개 · 평균 차이 각자 몫의 팟 값의 12.5% · 거의 같음 0%');
  assert.equal(flop.retention, '남아 있는 답 2개 · 가장 오래된 답 2026-12-01');
  // A kind of spot nobody answered has no section; one with answers has one, whatever the period holds of them.
  assert.deepEqual(view({ answers: 2, flop: trendsOf(), tournament: nothingKept, retention: whole }).sections.map(({ key }) => key), ['flop']);
  const outside = view({ answers: 2, flop: trendsOf({ totals: nothingKept.totals, metrics: { answers: 0 }, byDay: [], byKind: [], byTree: [] }), tournament: nothingKept, retention: whole });
  assert.equal(outside.sections[0].headline, '이 기간에 기록된 답이 없습니다.');
  // What the file as a whole cut off or could not read is said once, and only when there is some.
  assert.equal(view({ answers: 4, flop: trendsOf(), tournament: trendsOf(), retention: { dropped: 3, lastDroppedAt: '2026-12-01T00:00:00.000Z', skippedRows: 2 } }).apartKept,
    '따로 남긴 기록에서 오래되어 지운 행 3개 · 따로 남긴 기록에서 읽지 못한 행 2개');
  // Charts that cannot be read: said in the section, as of the first record.
  const charts = view({ answers: 2, flop: { available: false, reason: 'charts' }, tournament: nothingKept, retention: whole });
  assert.deepEqual(charts.sections.map(({ key, unavailable }) => [key, unavailable]), [['flop', trainerHistoryView({ available: false, reason: 'charts' }).unavailable]]);
  // A file that cannot be read says why, in the words the first record's has.
  for (const reason of ['newer', 'corrupt', 'unavailable']) {
    const said = view({ unavailable: reason });
    assert.equal(said.apart, `플랍·토너먼트($EV) 스팟의 답을 따로 남긴 기록을 읽을 수 없습니다. ${trainerHistoryView({ available: false, reason }).unavailable}`);
    assert.equal(Object.hasOwn(said, 'sections'), false);
  }
  // And they are told when the first record cannot be read.
  const alone = trainerHistoryView({ available: false, reason: 'corrupt', flopIcm: { answers: 4, flop: trendsOf(), tournament: nothingKept, retention: whole } });
  assert.deepEqual([alone.unavailable.length > 0, alone.sections.map(({ key }) => key)], [true, ['flop']]);
});

test('the grid of a view: a class the views give a value or an explicit none of is shown, faint, though the strategy has no row for it (r4)', () => {
  const node = { kind: 'decision', street: 'river', player: 0, pot: 5.5, toCall: 0, commit: [0, 0], base: 0, board: ['Ks', '9d', '4c', '7h', '2s'], reached: true,
    actions: [{ kind: 'check', to: null, supported: true }], classes: [{ cls: 'AA', combos: 6, share: 1, freq: [1], ev: [1] }] };
  const cells = (values, kind) => new Map(valueMatrixModel(node, new Map(values), kind).cells.map((cell) => [cell.cls, cell]));
  const equity = cells([['AA', 0.75], ['AKs', null]], 'equity');
  assert.deepEqual([equity.get('AA').present, equity.get('AA').label], [true, 'AA: 승률 75%']);
  assert.deepEqual([equity.get('AKs').present, equity.get('AKs').weight, equity.get('AKs').heat, equity.get('AKs').label], [true, 0.25, null, 'AKs: 값 없음']);
  assert.equal(equity.get('KK').present, false);
  const ev = cells([['AA', 1.5], ['QQ', -0.5]], 'ev');
  assert.deepEqual([ev.get('QQ').present, ev.get('QQ').weight], [true, 0.25]);
  // Values that name nothing beyond the strategy's rows: the grid is the strategy's, cell for cell.
  const strategyOnly = cells([['AA', 0.75]], 'equity');
  assert.deepEqual([...strategyOnly.values()].filter((cell) => cell.present).map((cell) => cell.cls), ['AA']);
});

test('an equity refused for its cost says about how long it would take and the limit; a tournament spot\'s refusals say which input', () => {
  assert.equal(labError('LAB_SPEC_INVALID', { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 3000, limit: 2000 }),
    '이 노드의 에퀴티는 계산이 오래 걸려(약 3.0초, 한도 2.0초) 보이지 않습니다. 다른 보기는 그대로 쓸 수 있습니다.');
  const texts = ['icm-stacks', 'icm-payouts', 'icm-chip', 'icm-flat', 'depth'].map((reason) => labError('LAB_SPEC_INVALID', { code: 'LAB_SPEC_INVALID', reason }));
  assert.equal(new Set(texts).size, 5, 'each its own');
  assert.ok(texts.every((text) => text !== labError('LAB_SPEC_INVALID')));
  assert.match(texts[0], /스택/);
  assert.match(texts[1], /상금 구조/);
  assert.match(texts[2], /승자 독식/);
  // Another code with the same reason is that code's own text.
  assert.equal(labError('LAB_TOO_LARGE', { code: 'LAB_SPEC_INVALID', reason: 'equity-cost', needed: 3000, limit: 2000 }), labError('LAB_TOO_LARGE'));
});

test('a tournament solve\'s distance from equilibrium is the mean of the two players\' shares, each said', () => {
  assert.equal(solveLine({ state: 'done', running: false, iteration: 60, stopped: 'goal', exploitabilityShare: 0.0027, converged: true, icm: { gainShares: [0.001, 0.0044] } }),
    '목표 도달 · 반복 60 · 균형까지 두 사람 몫의 평균 0.27%(각 0.10%·0.44%)');
  assert.equal(solveLine({ state: 'done', running: false, iteration: 60, stopped: 'goal', exploitabilityShare: 0.0027, converged: true, icm: { gainShares: null } }),
    '목표 도달 · 반복 60 · 균형까지 팟의 0.27%');
});

test('a flop estimate is an order of magnitude, a tournament spot\'s rougher still', () => {
  assert.deepEqual(flopEstimateNotes(), ['시간은 크기의 차수이지 약속이 아닙니다(이 컴퓨터의 다른 일과 수렴 속도에 따라 달라집니다).']);
  assert.deepEqual(flopEstimateNotes({ icm: true }), [flopEstimateNotes()[0], '토너먼트($EV) 스팟의 시간은 칩보다 거친 추정이고 실제보다 길게 나올 수 있습니다.',
    '기준 컴퓨터에서 잰 토너먼트 스팟(JavaScript)의 반복 시간은 플랍이 WebAssembly로 푼 칩 스팟의 약 4배, 턴·리버가 JavaScript로 푼 칩 스팟의 약 1.3~1.6배였습니다.']);
});

test('the value views: a cell for each class of the acting range, its value in words, and how high it is among those shown', () => {
  const ev = valueMatrixModel(NODE, new Map([['AKs', 3.25], ['72o', -1.5]]), 'ev');
  const cell = (model, cls) => model.cells.find((entry) => entry.cls === cls);
  assert.equal(ev.cells.length, 169);
  assert.deepEqual([cell(ev, 'AKs').label, cell(ev, 'AKs').heat, cell(ev, '72o').label, cell(ev, '72o').heat], ['AKs: 전략의 값 +3.25BB', 1, '72o: 전략의 값 -1.50BB', 0]);
  assert.deepEqual([cell(ev, 'QQ').present, cell(ev, 'QQ').heat], [false, null], 'a class not in the acting range has no value cell');
  assert.deepEqual(cell(ev, 'AKs').segments, [], 'no strategy colours on a value cell');
  // A class of the range without a value (an action without one in its mix) is said so.
  const missing = valueMatrixModel(NODE, new Map([['AKs', null], ['72o', -1.5]]), 'ev', { unit: ICM_UNIT_KO });
  assert.deepEqual([cell(missing, 'AKs').label, cell(missing, 'AKs').heat, cell(missing, '72o').label, cell(missing, '72o').heat], ['AKs: 값 없음', null, `72o: 전략의 값 -1.50${ICM_UNIT_KO}`, 0.5]);
  const equity = valueMatrixModel(NODE, new Map([['AKs', 0.8276], ['72o', 0.12]]), 'equity');
  assert.deepEqual([cell(equity, 'AKs').label, cell(equity, 'AKs').heat, cell(equity, '72o').label], ['AKs: 승률 83%', 0.8276, '72o: 승률 12%']);
  // The cells are the strategy view's: the same classes present, the same weights.
  const base = matrixModel(NODE, 'strategy');
  assert.deepEqual(ev.cells.map((entry) => [entry.cls, entry.present, entry.weight]), base.cells.map((entry) => [entry.cls, entry.present, entry.weight]));
  assert.deepEqual(VIEW_LABELS, { strategy: '전략', ev: 'EV', equity: '에퀴티', opponent: '상대 레인지' });
  assert.match(LAB_EV_NOTE_KO, /근사 균형/);
  assert.match(LAB_EQUITY_NOTE_KO, /베팅은 보지 않으므로 EV와 다릅니다/);
});

test('each hand category is named for what it is: a hand the views put in it is called so (two names swapped are caught)', () => {
  const of = (text) => text.split(' ').map(cardInt);
  const MADE = [
    ['2c 3c', 'As Ah Kd Qc Js', '보드 플레이'], ['9h 8h', 'Th Jh Qh 2c 3d', '스트레이트 플러시'], ['As Ad', 'Ah Ac 7d', '포카드'],
    ['Ks Kd', 'Kh 7d 7c', '풀하우스'], ['2h 3h', 'Ah 7h Th', '플러시'], ['8s 9d', 'Th Jc Qd', '스트레이트'], ['7s 7h', 'Ah 7d 2c', '셋'],
    ['Ah 7s', '7d 7c 2h', '트립스'], ['Ks Qd', '7d 7c 7h', '보드 트리플'], ['Ah 7s', 'Ad 7d 2c', '투페어'], ['Ks Kh', 'Qd 7c 2h', '오버페어'],
    ['As Ks', 'Ah 7d 2c', '탑페어'], ['Kd Kc', 'Ah 7d 2c', '미들 포켓페어'], ['Qs 7s', 'Ah 7d 2c', '세컨드페어'], ['3s 3h', 'Ah 7d 5c', '언더페어'],
    ['Qs 2s', 'Ah 7d 2c', '약한 페어'], ['Qs Js', 'Ah 7d 7c', '보드 페어'], ['Qs Js', 'Ah 8d 3c', '하이카드'],
  ];
  assert.deepEqual(new Set(MADE.map(([hole, board]) => madeCategory(of(hole), of(board)))), new Set(MADE_CATEGORIES), 'one hand of every category');
  for (const [hole, board, name] of MADE) assert.equal(categoryLabel('made', madeCategory(of(hole), of(board))), name, `${hole} / ${board}`);
  const DRAWS = [['6h 8d', '4h 7h Th', ['플러시 드로', '더블 거트샷']], ['8s 9d', 'Th Jc 2d', ['오픈엔드 스트레이트 드로']], ['As Kd', 'Qh Jc 5s', ['거트샷']]];
  assert.deepEqual(new Set(DRAWS.flatMap(([hole, board]) => drawCategories(of(hole), of(board)))), new Set(DRAW_CATEGORIES), 'one hand of every draw');
  for (const [hole, board, names] of DRAWS) assert.deepEqual(drawCategories(of(hole), of(board)).map((id) => categoryLabel('draws', id)), names, `${hole} / ${board}`);
});

test('every hand category the views put a hand in has a name of its own, and a filter keeps the hands of it', () => {
  const made = MADE_CATEGORIES.map((id) => categoryLabel('made', id));
  const draws = DRAW_CATEGORIES.map((id) => categoryLabel('draws', id));
  assert.equal(new Set(made).size, MADE_CATEGORIES.length);
  assert.equal(new Set(draws).size, DRAW_CATEGORIES.length);
  for (const [k, id] of MADE_CATEGORIES.entries()) assert.notEqual(made[k], id, `${id} has a Korean name`);
  for (const [k, id] of DRAW_CATEGORIES.entries()) assert.notEqual(draws[k], id, `${id} has a Korean name`);
  assert.equal(inCategory(null, { made: 'set', draws: [] }), true);
  assert.equal(inCategory({ group: 'made', id: 'set' }, { made: 'set', draws: ['flush-draw'] }), true);
  assert.equal(inCategory({ group: 'made', id: 'top-pair' }, { made: 'set', draws: [] }), false);
  assert.equal(inCategory({ group: 'draws', id: 'flush-draw' }, { made: 'high-card', draws: ['flush-draw', 'gutshot'] }), true);
  assert.equal(inCategory({ group: 'draws', id: 'open-ended' }, { made: 'high-card', draws: ['gutshot'] }), false);
  assert.equal(inCategory({ group: 'draws', id: 'gutshot' }, { made: 'high-card', draws: null }), false);
});
