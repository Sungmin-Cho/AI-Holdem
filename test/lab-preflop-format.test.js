// #498 PR-B1: the words and view models of the lab's preflop tab (server/drill-public/lab-format.js). The refusals of what is not
// taken yet are said in their own words; the claim is shown only when the solve converged with every gain inside 0.01BB; the
// exploitability only for two seats; every simplification label has a sentence (one the page does not know too); a class name
// finds its cell of the 13x13 grid.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EQR_V2_FOUND, fourbetKo } from '../server/drill-public/lab-format.js';
import { PREFLOP_CLAIM_KO, PREFLOP_GONE_KO, PREFLOP_HONESTY_KO, PREFLOP_ICM_CLAIM_KO, PREFLOP_ICM_FLAT_KO, PREFLOP_UNSUPPORTED_KO, abstractionLine, preflopActionLabel, preflopCells,
  preflopDetail, preflopError, preflopHistoryLine, preflopPositions, preflopSetupLabel, preflopSlots, preflopStateLine, preflopSummaryView, preflopUnits } from '../server/drill-public/lab-format.js';
import { PREFLOP_ORDERS_V3 } from '../shared/preflop-key.js';
import { summaryOf } from '../training/preflop-solver/lab-view.js';
import { copyResult } from '../training/preflop-solver/solver.js';
import { icmResults, requestOf } from './helpers/preflop-icm-results.mjs';

const SUMMARY = { specHash: 'f'.repeat(64), seats: 2, stacksBb: [37.5, 37.5], anteBbPercent: 50, iterations: 150, converged: true, stopReason: 'converged', gainTarget: 0.009,
  gains: [0.004, 0.0031], exploitability: 0.00355, ev: [-0.125, 0.125], claim: true, abstraction: ['tree-v1'], positions: ['SB', 'BB'], root: 0 };

test('what is not taken yet, in its own words, for each reason; a result that is gone; the memory a solve would need', () => {
  assert.equal(PREFLOP_UNSUPPORTED_KO, '이 판은 아직 프리플랍 풀이가 받지 않습니다.');
  // (only a study service of before B2a says 'stacks')
  assert.equal(preflopError('PREFLOP_UNSUPPORTED', { code: 'PREFLOP_UNSUPPORTED', reason: 'stacks' }), '이 판은 아직 프리플랍 풀이가 받지 않습니다. 좌석마다 스택이 다릅니다 — 지금 떠 있는 학습 서비스가 이전 판입니다. 학습 서비스를 다시 띄운 뒤 푸세요.');
  // (#498 PR-B2b: only a study service of before B2b says 'payouts' — said as 'stacks' is, to start it again; and prizes that pay every
  // seat the same are said as nothing to solve, not as something to be taken later)
  assert.equal(preflopError('PREFLOP_UNSUPPORTED', { code: 'PREFLOP_UNSUPPORTED', reason: 'payouts' }), '이 판은 아직 프리플랍 풀이가 받지 않습니다. 상금 구조의 ICM은 아직 풀지 않습니다 — 지금 떠 있는 학습 서비스가 이전 판입니다. 학습 서비스를 다시 띄운 뒤 푸세요.');
  assert.equal(preflopError('PREFLOP_UNSUPPORTED', { code: 'PREFLOP_UNSUPPORTED', reason: 'icm-flat' }), '모든 자리의 상금이 같아 풀 것이 없습니다.');
  assert.equal(PREFLOP_ICM_FLAT_KO, '모든 자리의 상금이 같아 풀 것이 없습니다.');
  assert.equal(preflopError('PREFLOP_UNSUPPORTED'), '이 판은 아직 프리플랍 풀이가 받지 않습니다. 다음 단계에서 지원합니다.');
  // (the reason is the refusal's own: an answer of another code says nothing of it)
  assert.equal(preflopError('PREFLOP_UNSUPPORTED', { code: 'LAB_BUSY', reason: 'stacks' }), '이 판은 아직 프리플랍 풀이가 받지 않습니다. 다음 단계에서 지원합니다.');
  assert.equal(preflopError('LAB_NOT_FOUND', { code: 'LAB_NOT_FOUND', reason: 'gone' }), PREFLOP_GONE_KO);
  assert.equal(PREFLOP_GONE_KO, '결과가 더 이상 없습니다 — 다시 풀기');
  assert.notEqual(preflopError('LAB_NOT_FOUND'), PREFLOP_GONE_KO);
  assert.match(preflopError('LAB_TOO_LARGE', { code: 'LAB_TOO_LARGE', reason: 'memory', needed: 3.2e9, limit: 1.5e9 }), /메모리 .+가 필요한데 허용량은 .+입니다/);
  assert.doesNotMatch(preflopError('LAB_TOO_LARGE'), /허용량은/);
  // (the closed check of #498 PR-B2b) the limit is the machine's physical memory: closing other programs does not raise it
  assert.match(preflopError('LAB_TOO_LARGE', { code: 'LAB_TOO_LARGE', reason: 'memory', needed: 3.2e9, limit: 1.5e9 }), /물리 메모리로 정해져\(40%, 최대 16 GiB\) 다른 프로그램을 닫아도 늘지 않으니, 인원이나 스택을 줄여 주세요\.$/);
  assert.match(preflopError('LAB_TIMEOUT'), /값은 보이지 않습니다/);
  assert.match(preflopError('LAB_SPEC_INVALID'), /15~100BB/);
  // the table refusals are the push/fold tab's words; anything else is the lab's
  assert.match(preflopError('PFLAB_TABLE_MISSING'), /올인 에퀴티 표/);
  assert.match(preflopError('LAB_OCCUPIED'), /다른 창에서 연 풀이/);
});

test('where a solve stands, from its metadata alone: no value in any state', () => {
  assert.match(preflopStateLine({ state: 'starting' }), /시작합니다/);
  assert.equal(preflopStateLine({ state: 'running', phase: 'preparing', iteration: 0, maxIterations: 3000, elapsedMs: 900 }), '준비하는 중 · 반복 0/3000 · 0.9초 경과');
  assert.equal(preflopStateLine({ state: 'running', phase: 'iterating', iteration: 75, maxIterations: 3000, elapsedMs: 12_400 }), '반복하는 중 · 반복 75/3000 · 12초 경과');
  assert.equal(preflopStateLine({ state: 'finishing', phase: 'encoding', iteration: 150, maxIterations: 3000, elapsedMs: null }), '결과를 부호화하는 중 · 반복 150/3000');
  assert.equal(preflopStateLine({ state: 'running', phase: null, iteration: 3, maxIterations: null, elapsedMs: null }), '진행 중 · 반복 3');
  assert.equal(preflopStateLine({ state: 'done', iteration: 150, elapsedMs: null }), '풀이 완료 · 반복 150');
  assert.match(preflopStateLine({ state: 'stopped', iteration: 40 }), /중지했습니다 · 반복 40\. 중지한 풀이의 값은 보이지 않습니다/);
  assert.equal(preflopStateLine({ state: 'failed', code: 'LAB_TIMEOUT', limitMs: 60_000 }), '시한(1분) 안에 끝나지 않아 멈췄습니다. 값은 보이지 않습니다.');
  assert.equal(preflopStateLine({ state: 'failed', code: 'LAB_TOO_LARGE', limitMs: 60_000 }), preflopError('LAB_TOO_LARGE'));
  assert.equal(preflopStateLine({ state: 'failed', code: null }), preflopError('LAB_FAILED'));
  assert.equal(preflopStateLine(null), '');
});

test('the summary: the claim only for a converged solve with every gain inside 0.01BB, the exploitability only for two seats', () => {
  const view = preflopSummaryView(SUMMARY);
  assert.deepEqual([view.claim, view.tone, view.unsolved], [PREFLOP_CLAIM_KO, 'ok', null]);
  assert.equal(view.setup, '2인 · 스택 37.5BB(모든 좌석 같음) · BB 앤티 50% · 칩 EV');
  assert.deepEqual(view.seats, [{ position: 'SB', ev: '-0.13BB', gain: '0.0040BB' }, { position: 'BB', ev: '+0.13BB', gain: '0.0031BB' }]);
  assert.equal(view.exploitability, '착취 가능성 0.0036BB/핸드(두 자리 최적 대응 이득의 평균)');
  assert.match(view.progress, /목표 이득\(0\.009BB\)에 닿았습니다/);
  assert.deepEqual(view.abstraction, [abstractionLine('tree-v1')]);
  for (const extra of [{ claim: false }, { converged: false }, { gains: [0.004, 0.0101] }, { gains: [0.004] }, { gains: [0.004, Number.NaN] }, { claim: 'yes' }]) {
    const unclaimed = preflopSummaryView({ ...SUMMARY, ...extra });
    assert.deepEqual([unclaimed.claim, unclaimed.tone], [null, 'warn'], JSON.stringify(extra));
    assert.match(unclaimed.unsolved, /덜 풀림/);
  }
  assert.equal(preflopSummaryView({ ...SUMMARY, gains: [0.01, 0.01] }).claim, PREFLOP_CLAIM_KO, 'the line is inclusive');
  assert.match(preflopSummaryView({ ...SUMMARY, converged: false, claim: false }).progress, /목표 이득에 닿지 못했습니다/);
  const three = preflopSummaryView({ ...SUMMARY, seats: 3, stacksBb: [40, 40, 40], gains: [0.001, 0.002, 0.003], ev: [0.2, -0.1, -0.1], exploitability: 0.002, positions: ['BTN', 'SB', 'BB'] });
  assert.equal(three.exploitability, null, 'no exploitability above two seats, whatever is sent');
  assert.equal(three.claim, PREFLOP_CLAIM_KO);
  assert.equal(preflopSetupLabel({ ...SUMMARY, anteBbPercent: 0 }), '2인 · 스택 37.5BB(모든 좌석 같음) · 앤티 없음 · 칩 EV');
  // (#498 PR-B2a) a stack per seat: every seat's stack by its position, in the solver's order
  assert.equal(preflopSetupLabel({
    ...SUMMARY, seats: 4, stacksBb: [100, 100, 100, 15], anteBbPercent: 100, positions: ['CO', 'BTN', 'SB', 'BB'],
  }), '4인 · 스택 CO 100 · BTN 100 · SB 100 · BB 15BB · BB 앤티 100% · 칩 EV');
  assert.equal(preflopSetupLabel({ ...SUMMARY, stacksBb: [37.5, 20.25], anteBbPercent: 0 }), '2인 · 스택 SB 37.5 · BB 20.25BB · 앤티 없음 · 칩 EV');
  // equal in chips: an older service's summary may carry the stack as sent (15.1 + 0.2), and it is the same stack as 15.3
  assert.equal(preflopSetupLabel({ ...SUMMARY, stacksBb: [15.1 + 0.2, 15.3], anteBbPercent: 0 }), '2인 · 스택 15.3BB(모든 좌석 같음) · 앤티 없음 · 칩 EV');
});

test('the form names its seats as the result does: the preflop solver\'s positions, for every number of seats', () => {
  for (let seats = 2; seats <= 9; seats += 1) assert.deepEqual(preflopPositions(seats), [...PREFLOP_ORDERS_V3[seats]], `${seats} seats`);
  assert.deepEqual(preflopPositions(1), []);
});

test('every simplification label has its own sentence, and one the page does not know is still said', () => {
  const labels = ['tree-v1', 'tree-v2', 'caps-3322', 'independent-seats', 'triple-table-sampled', 'three-way-rank-16', 'three-seat-flop-pair-equity', 'eqr-v1-uncalibrated', 'eqr-v2-calibrated',
    'eqr-three-additive', 'icm-outcome-v1', 'no-equilibrium-guarantee'];
  const lines = labels.map(abstractionLine);
  assert.equal(new Set(lines).size, labels.length, 'one sentence each');
  for (const line of lines) assert.doesNotMatch(line, /^단순화: /);
  assert.match(abstractionLine('caps-3322'), /3\/3\/2\/2명/);
  assert.match(abstractionLine('tree-v1'), /크기 표 v1/);
  // (#498 PR-B2a, DESIGN §12.3, §12.6) the tree v2: the rules of v1, and the mixed end with its limit said by an example;
  // the sentence of v1 stays for an old service's result
  assert.match(abstractionLine('tree-v2'), /크기 표 v1/);
  assert.match(abstractionLine('tree-v2'), /올인 레이즈 뒤에는 레이즈가 없습니다/);
  assert.match(abstractionLine('tree-v2'), /짧은 스택이 콜로 올인한 뒤에도 남은 좌석은 레이즈할 수 있고/);
  assert.match(abstractionLine('tree-v2'), /팟에 두 좌석 이상이 남은 채 한 좌석이라도 칩을 다 넣고 베팅이 끝나면.+바로 쇼다운합니다/);
  assert.match(abstractionLine('tree-v2'), /100·100·100·15BB\(앤티 100%\)에서 두 좌석이 30\.36BB씩 넣은 뒤 15BB인 BB가 콜로 올인해 베팅이 끝나면, 두 좌석은 69\.64BB씩 남긴 채 쇼다운합니다/);
  // the sentence of v1 keeps its own all-in rule and showdown, and says nothing of v2's short stack or its example
  assert.match(abstractionLine('tree-v1'), /올인 뒤에는 레이즈가 없습니다\. 올인을 콜한 뒤 남은 칩은 쓰지 않고 바로 쇼다운합니다\.$/);
  assert.doesNotMatch(abstractionLine('tree-v1'), /짧은 스택|콜로 올인|30\.36BB|69\.64BB/);
  // (J4) what the caps change, with what was not measured
  assert.match(abstractionLine('caps-3322'), /6인 100BB에서 최대 0\.018BB, 9인 100BB에서 최대 0\.032BB.+재지 않았습니다/);
  // (B9 of PR-A, the product model on the committed tables: both families' errors and the least decomposed shares)
  assert.match(abstractionLine('three-way-rank-16'), /16항.+주 팟 몫은 무게 RMS 0\.67%p, 클래스별 RMS 최악 0\.76%p\(22\), 딜할 수 있는 칸 하나에서 최대 15\.44%p/);
  assert.match(abstractionLine('three-way-rank-16'), /사이드 팟 몫은 무게 RMS 0\.40%p, 클래스별 RMS 최악 0\.42%p\(22\), 칸 하나에서 최대 2\.61%p/);
  assert.match(abstractionLine('three-way-rank-16'), /분해한 몫의 최소는 주 팟 0\.0088, 사이드 팟 0\.029/);
  assert.doesNotMatch(abstractionLine('three-way-rank-8'), /RMS/, 'the error measured for 16 terms is not said of another count');
  assert.match(abstractionLine('eqr-three-additive'), /최소는 −0\.057, .+분해한 몫의 최소는 −0\.0084/);
  assert.match(abstractionLine('eqr-v1-uncalibrated'), /표 v1.+보정 전/);
  assert.doesNotMatch(abstractionLine('eqr-v2-calibrated'), /보정 전/, 'a calibrated table is not said to be uncalibrated');
  assert.match(abstractionLine('eqr-three-additive'), /덧셈 정규화/);
  // (DESIGN §7) The sampled three-seat table: its three-seat showdowns, and at a three-seat table the all-in of two seats after a fold
  // (the joint model prices it from that table, with the folded seat's range); at four seats or more two seats' all-in is the exact pair table.
  assert.match(abstractionLine('triple-table-sampled'), /3인 쇼다운 확률은 표본으로 만든 표.+RMS 0\.45%p/);
  assert.match(abstractionLine('triple-table-sampled'), /3인 테이블에서는 한 좌석이 접은 뒤 두 좌석의 올인도 이 표에서 옵니다/);
  assert.match(abstractionLine('triple-table-sampled'), /4인 이상에서 두 좌석만 남은 올인은 정확한 2인 표의 값입니다/);
  // (DESIGN §7) after a fold at a three-seat table, the flop's equity is the pair table's of the two seats left; the folded hand's
  // cards are taken out through the weights alone
  assert.match(abstractionLine('three-seat-flop-pair-equity'), /남은 두 좌석의 2인 표 값입니다\(접은 패의 카드 제거는 무게에만 반영합니다\)/);
  assert.equal(abstractionLine('a-label-of-later'), '단순화: a-label-of-later');
});

test('the grid: a class name finds its cell, a class that does not come here is faint, the colours are the action shares', () => {
  const actions = [{ code: 'f', label: '폴드', child: null }, { code: 'c', label: '콜', child: null }, { code: 'r300', label: '레이즈 3BB', child: 4 }, { code: 'r900', label: '레이즈 9BB', child: 5 }, { code: 'a', label: '올인', child: 6 }];
  assert.deepEqual(preflopSlots(actions), ['fold', 'passive', 'size-1', 'size-2', 'allin']);
  assert.deepEqual(preflopSlots([{ code: 'k' }, { code: 'l' }]), ['passive', 'passive']);
  const node = { index: 3, seat: 1, position: 'BB', history: '0r250', actions, classes: {
    AA: { mass: 0.8, strategy: [0, 0, 0, 0.5, 0.5], value: 9.5 }, AKs: { mass: 0.2, strategy: [0, 1, 0, 0, 0], value: 1 }, AKo: { mass: 0.2, strategy: [0.25, 0.75, 0, 0, 0], value: 0.4 },
    '72o': { mass: 0, strategy: [0, 0, 0, 0, 0], value: null } } };
  const { cells } = preflopCells(node);
  assert.equal(cells.length, 169);
  const at = (cls) => cells.findIndex((cell) => cell.cls === cls);
  assert.deepEqual([at('AA'), at('AKs'), at('AKo'), at('22'), at('72o')], [0, 1, 13, 168, 13 * 12 + 7]);
  assert.deepEqual(cells[0].segments, [{ slot: 'size-2', share: 0.5 }, { slot: 'allin', share: 0.5 }]);
  assert.equal(cells[0].label, 'AA: 레이즈 9BB 50%, 올인 50%');
  assert.equal(cells[0].weight, 1);
  assert.ok(cells[at('AKs')].weight < 1 && cells[at('AKs')].weight > 0.25);
  assert.deepEqual([cells[at('72o')].present, cells[at('72o')].label], [false, '72o: 이 자리에 오지 않음']);
  assert.deepEqual([cells[at('KK')].present, cells[at('KK')].segments], [false, []], 'a class the node does not hold is not drawn as one that comes here');
  const detail = preflopDetail(node, 'AKo');
  assert.deepEqual(detail.rows.map((row) => `${row.label} ${row.share}`), ['폴드 25.0%', '콜 75.0%', '레이즈 3BB 0.0%', '레이즈 9BB 0.0%', '올인 0.0%']);
  assert.equal(detail.value, '이 자리에서 AKo의 EV +0.40BB(시작 스택 기준, 이 자리에 왔을 때)');
  assert.equal(preflopDetail(node, '72o').value, '72o는 이 자리에 오지 않아 값이 없습니다.');
  // (A class that does not come here has no value, whatever an answer carries for it.)
  const stray = { ...node, classes: { ...node.classes, '72o': { mass: 0, strategy: [0, 0, 0, 0, 0], value: 0.5 } } };
  assert.equal(preflopDetail(stray, '72o').value, '72o는 이 자리에 오지 않아 값이 없습니다.');
  assert.equal(preflopDetail(node, 'KK'), null);
});

test('the play that led to a node, in words', () => {
  assert.equal(preflopActionLabel('r250'), '레이즈 2.5BB');
  assert.deepEqual(['f', 'c', 'k', 'l', 'a', 'x'].map(preflopActionLabel), ['폴드', '콜', '체크', '림프', '올인', 'x']);
  assert.equal(preflopHistoryLine('', ['SB', 'BB']), '첫 행동');
  assert.equal(preflopHistoryLine('0f 1r300 2c', ['UTG', 'BTN', 'SB', 'BB']), 'UTG 폴드 → BTN 레이즈 3BB → SB 콜');
  assert.equal(preflopHistoryLine('5a', ['SB', 'BB']), '좌석 6 올인');
});

// ---------------------------------------------------------------- #498 PR-B2b: a result in prize money (DESIGN §13.8, §13.10 O19)
// The summaries are made by the product's summaryOf from results solved here (test/helpers/preflop-icm-results.mjs), never by hand.
const RESULTS = icmResults();
const summaryFrom = (name, change = null) => {
  const { spec, result } = RESULTS[name];
  const copy = copyResult(result);
  change?.(copy);
  return summaryOf(copy, requestOf(spec));
};

test('O19: the honesty line that is always there says both units', () => {
  assert.match(PREFLOP_HONESTY_KO, /^프리플랍 풀이는 좌석마다 15~100BB인 판을 칩 EV 또는 ICM\(상금 구조\)으로,/);
  assert.match(PREFLOP_HONESTY_KO, /EV는 칩 EV면 시작 스택에서의 변화\(BB\), ICM이면 기대 상금 가치의 변화를 칩으로 환산한 값\(상금 등가 BB\)이고/);
  assert.doesNotMatch(PREFLOP_HONESTY_KO, /판을 칩 EV로,/);
});

test('O19: every value of a summary is in the unit its utility says, the setup names the prizes; chip EV is as it was', () => {
  for (const name of ['two', 'three', 'four']) {
    const summary = summaryFrom(name);
    const view = preflopSummaryView(summary);
    assert.equal(preflopUnits(summary).icm, true, name);
    assert.equal(view.caption, '좌석별 EV(기대 상금 가치의 변화, 상금 등가 BB)와 이 모델 안 최적 대응 이득', name);
    for (const seat of view.seats) {
      assert.match(seat.ev, /^[+-][0-9]+\.[0-9]{2} 상금 등가 BB$/, `${name} ${seat.position}`);
      assert.match(seat.gain, /^[0-9]+\.[0-9]{4} 상금 등가 BB$/, `${name} ${seat.position}`);
    }
    // (solved to its iteration limit here: the target is said of one that reached it)
    assert.match(preflopSummaryView({ ...summary, converged: true, gainTarget: 0.009 }).progress, /목표 이득\(0\.009 상금 등가 BB\)에 닿았습니다/, name);
    if (view.claim) assert.equal(view.claim, PREFLOP_ICM_CLAIM_KO, name);
    else assert.match(view.unsolved, /이득이 0\.01 상금 등가 BB를 넘는 좌석이 있거나/, name);
    // (the values, not the stacks and the bet sizes, which are chips in both)
    const values = JSON.stringify([view.caption, view.seats, view.exploitability, view.unsolved, view.claim]);
    assert.doesNotMatch(values, /시작 스택에서의 변화|[0-9]BB/, `${name}: no chip unit for a value`);
  }
  assert.equal(PREFLOP_ICM_CLAIM_KO, '이 모델에서 이득 ≤ 0.01 상금 등가 BB');
  // the claim in prize money for a solve that made it (the same gains, said converged)
  const claimed = preflopSummaryView({ ...summaryFrom('two'), converged: true, claim: true, gains: [0.004, 0.003] });
  assert.equal(claimed.claim, PREFLOP_ICM_CLAIM_KO);
  // two seats: the exploitability in prize money
  assert.match(preflopSummaryView(summaryFrom('two')).exploitability, /^착취 가능성 [0-9]+\.[0-9]{4} 상금 등가 BB\/핸드\(두 자리 최적 대응 이득의 평균\)$/);
  // the setup: the prizes by place, and ICM; chip EV says so
  assert.equal(preflopSetupLabel(summaryFrom('two')), '2인 · 스택 SB 15 · BB 25BB · BB 앤티 100% · 상금 60/40 · ICM');
  assert.equal(preflopSetupLabel(summaryFrom('three')), '3인 · 스택 BTN 15 · SB 22 · BB 18BB · BB 앤티 100% · 상금 50/30/20 · ICM');
  assert.equal(preflopSetupLabel(summaryFrom('twoChip')), '2인 · 스택 SB 15 · BB 25BB · BB 앤티 100% · 칩 EV');
  // chip EV: the unit and the caption of before
  const chip = preflopSummaryView(summaryFrom('twoChip'));
  assert.equal(chip.caption, '좌석별 EV(시작 스택에서의 변화)와 이 모델 안 최적 대응 이득');
  for (const seat of chip.seats) assert.match(seat.ev, /^[+-][0-9]+\.[0-9]{2}BB$/);
  assert.doesNotMatch(JSON.stringify(chip), /상금 등가/);
  // a summary of before B2b (no utility) is chip EV
  const { utility: _u, ...old } = summaryFrom('twoChip');
  assert.equal(preflopSummaryView(old).caption, chip.caption);
});

test('O19: a picked class\'s value is in the result\'s unit', () => {
  const node = { actions: [{ code: 'f', label: '폴드', child: null }, { code: 'c', label: '콜', child: null }], classes: { AKo: { mass: 0.2, strategy: [0.25, 0.75], value: 0.4 } } };
  assert.equal(preflopDetail(node, 'AKo', summaryFrom('two')).value, '이 자리에서 AKo의 EV +0.40 상금 등가 BB(기대 상금 가치의 변화, 이 자리에 왔을 때)');
  assert.equal(preflopDetail(node, 'AKo', summaryFrom('twoChip')).value, '이 자리에서 AKo의 EV +0.40BB(시작 스택 기준, 이 자리에 왔을 때)');
  assert.equal(preflopDetail(node, 'AKo').value, '이 자리에서 AKo의 EV +0.40BB(시작 스택 기준, 이 자리에 왔을 때)');
});

test('O19, O6, O4: the outcome model\'s sentence: the flop-end bias beside it for prizes not linear in chips; for linear prizes, the proportion, with two seats chip EV times a constant and three or more not quite', () => {
  const lines = (summary) => preflopSummaryView(summary).abstraction;
  const bias = /플랍 뒤에 남은 칩이 걸리는 위험이 빠져, 플랍까지 가는 선택을 대개 실제보다 좋게 봅니다/;
  for (const name of ['three', 'four']) {
    const [first] = lines(summaryFrom(name));
    assert.match(first, /^ICM\(icm-outcome-v1\): 끝마다 순위\(결과\)별로 팟을 정산한 스택에 ICM을 매겨 기대 상금 가치로 풉니다\./, name);
    assert.match(first, bias, name);
  }
  const two = lines(summaryFrom('two'))[0];
  assert.equal(two, 'ICM(icm-outcome-v1): 순위별로 정산한 스택의 기대 상금 가치로 풉니다. 이 상금 구조에서는 정산 결과마다 기대 상금 가치의 변화가 칩 변화에 비례합니다. 그래서 값은 칩 EV의 상수배입니다.');
  const linear = lines(summaryFrom('threeLinear'))[0];
  assert.match(linear, /비례합니다\. 다만 3인 플랍 끝의 음의 몫은 ICM에서만 0에서 잘라 다시 나누므로 값이 칩 EV의 상수배와 조금 다를 수 있습니다\.$/);
  for (const line of [two, linear]) assert.doesNotMatch(line, bias);
  // the places after the first paid the same, but not to the last seat (four seats, three places): not linear in chips, the bias
  const fourPlaces = lines(summaryFrom('four', (r) => { r.utility = { ...r.utility, prizes: [6000, 2000, 2000] }; }))[0];
  assert.match(fourPlaces, bias);
  // (an index, as labels.map(abstractionLine) passes it, is no summary: the chip sentence)
  assert.deepEqual(['icm-outcome-v1', 'eqr-three-additive'].map(abstractionLine), ['icm-outcome-v1', 'eqr-three-additive'].map((label) => abstractionLine(label)));
  // (a label with no summary is said in general, with its bias)
  assert.match(abstractionLine('icm-outcome-v1'), bias);
});

test('O19: the clipping sentence: the reached share of the clipped mass — positive, below 0.01%, 0, none — with the decomposition\'s parenthesis only for a decomposed result', () => {
  const clipLine = (summary) => preflopSummaryView(summary).abstraction.find((line) => line.startsWith('3인 실현 몫은'));
  const head = '3인 실현 몫은 덧셈 정규화라 드물게 0보다 작고, ICM에서는 그 몫을 0에서 잘라 다시 나눕니다. 이 풀이에서 잘린 칸의 도달 비율: ';
  const paren = ' (보정은 정확한 몫으로 만들고, 분해한 선형 부분의 오차는 남습니다.)';
  // three seats, joint: no decomposition, no parenthesis; its share is below 0.01%
  const three = summaryFrom('three');
  assert.ok(three.icmClip.clippedShare > 0 && three.icmClip.clippedShare < 0.0001);
  assert.equal(clipLine(three), `${head}0.01% 미만.`);
  // four seats, independent and decomposed: its share, and the parenthesis
  const four = summaryFrom('four');
  assert.ok(four.abstraction.some((label) => label.startsWith('three-way-rank-')));
  assert.equal(clipLine(four), `${head}${(four.icmClip.clippedShare * 100).toFixed(2)}%.${paren}`);
  // the same four seats solved exactly: not decomposed, no parenthesis
  assert.equal(clipLine(summaryFrom('fourExact')), `${head}${(summaryFrom('fourExact').icmClip.clippedShare * 100).toFixed(2)}%.`);
  assert.equal(clipLine(summaryFrom('threeLinear')), `${head}0.01%.`);
  // nothing clipped: 0%, exactly
  assert.equal(summaryFrom('threeNoClip').icmClip.clippedShare, 0);
  assert.equal(clipLine(summaryFrom('threeNoClip')), `${head}0%.`);
  // no flop mass of three seats reached (the share is null), on a result whose three-seat labels are there all the same
  const none = summaryFrom('three', (r) => { r.icmClip = { ...r.icmClip, flopMass: 0, clippedMass: 0, clippedShare: null, correction: 0, cells: 0, keys: [] }; });
  assert.equal(clipLine(none), `${head}해당 없음(3인 플랍 끝에 오지 않음).`);
  // a summary in prize money without its clipping figures (none comes so from the service): said as not known, not thrown
  assert.equal(clipLine({ ...three, icmClip: undefined }), `${head}알 수 없음.`);
  // chip EV keeps its own sentence of the additive shares
  assert.match(preflopSummaryView(summaryFrom('threeChip')).abstraction.find((line) => line.includes('덧셈 정규화')), /^3인 실현 에퀴티\(EQR\)는 덧셈 정규화로 맞췄습니다/);
});

test('O19: the decomposition\'s sentence in prize money says the order families\' errors (the ICM B9), not the chip shares\' errors', () => {
  const summary = { ...summaryFrom('four'), abstraction: ['icm-outcome-v1', 'three-way-rank-16'] };
  const line = preflopSummaryView(summary).abstraction[1];
  // (implementation review r1) the families give a three-way all-in's rank probabilities; S the three-way showdown share a three-seat
  // flop end's realized share reads; the EV comparison is with the same tables, not decomposed
  assert.match(line, /^3인 끝값은 클래스 분해 근사\(16항\)입니다\. ICM에서는 3인 올인의 순위 확률을 순서 가족 다섯\(A1~A4·T1\)으로, 3인 플랍 끝의 실현 몫이 쓰는 3인 쇼다운 몫을 S로 분해하며/);
  assert.match(line, /가족과 S 각각의 무게 RMS는 0\.07%p~0\.68%p, 클래스별 RMS 최악 0\.76%p\(22\), 딜할 수 있는 칸 하나에서 최대 15\.8%p/);
  // (implementation review r2) and over every cell the independent-seat model weights, those that cannot be dealt together included
  assert.match(line, /딜할 수 있는 칸 하나에서 최대 15\.8%p\(독립 좌석 모델이 무게를 주는, 함께 딜할 수 없는 칸까지 넣으면 36\.3%p\)이고/);
  assert.match(line, /같은 전략을 분해하지 않고 같은 표로 평가한 EV와의 차는 최대 0\.00015 상금 등가 BB/);
  assert.doesNotMatch(line, /순위 확률을 순서 가족 다섯\(A1~A4·T1\)과 S로|정확한 순위 확률로 평가한/);
  assert.doesNotMatch(line, /주 팟 몫|사이드 팟 몫|분해한 몫의 최소/);
  assert.match(abstractionLine('three-way-rank-16'), /주 팟 몫은 무게 RMS 0\.67%p/, 'chip EV: the shares\' errors as before');
});

// (#498 PR-B2b, the coordinator's ruling on the B10 time targets) Six seats in prize money take the caps table icm-v1: the caps
// sentence says so, from the result's own caps, for those results only.
test('B2b caps: the caps sentence of six seats in prize money says they keep two seats from the four-bet; chip EV and other seat counts do not', () => {
  const six = summaryFrom('six');
  const sixChip = summaryFrom('sixChip');
  assert.ok(six.abstraction.includes('caps-3332'), six.abstraction.join());
  assert.ok(sixChip.abstraction.includes('caps-3333'), sixChip.abstraction.join());
  const said = /ICM 6인은 칩 EV 6인\(단계마다 3명\)과 달리 4벳부터 두 좌석까지만 팟에 남깁니다\. 세 좌석이 남는 끝은 ICM 계산이 무거워 풀이 시간을 맞추려고 줄였고, 이 상한이 ICM 값을 얼마나 바꾸는지는 재지 않았습니다\.$/;
  assert.match(abstractionLine('caps-3332', six), said);
  // the level it names is the result's: a result of three-bet caps would say the three-bet
  assert.match(abstractionLine('caps-3322', six), /3벳부터 두 좌석까지만/);
  assert.doesNotMatch(abstractionLine('caps-3333', sixChip), /ICM 6인/);
  assert.doesNotMatch(abstractionLine('caps-3332'), /ICM 6인/, 'no summary: the chip sentence');
  // four seats in prize money (v1, no caps below their seats but the label of a test) and seven: not said
  const four = summaryFrom('four');
  assert.doesNotMatch(abstractionLine('caps-3322', four), /ICM 6인/);
  assert.doesNotMatch(abstractionLine('caps-3322', { ...four, seats: 7 }), /ICM 6인/);
  // the sentence of the label as before, then this one
  assert.ok(abstractionLine('caps-3332', six).startsWith(abstractionLine('caps-3332')), 'the chip sentence first');
});

// (the closed check of #498 PR-B2b, the coordinator's ruling) The sentence is said only of caps that keep two seats at some level, and
// the level is read from those caps: a six-seat result in prize money solved before icm-v1 (caps-3333, an earlier service of this
// change) is said as the label alone. Seven to nine seats and chip EV keep their sentence to the byte, and the six-seat sentence is
// said once in the whole list.
const CAPS_SENTENCE = (caps) => `팟에 들어가는 인원에 상한을 두었습니다(레이즈 단계마다 ${caps}명). 상한에 닿으면 폴드·올인만 합니다. 설계 전 시제품에서 3벳부터 2명으로 줄이면 상한 3과 견줘 블라인드 밖 좌석의 EV가 6인 100BB에서 최대 0.018BB, 9인 100BB에서 최대 0.032BB 달라졌습니다(블라인드의 차이와 상한 3 자체의 효과는 재지 않았습니다).`;
test('B2b caps: a six-seat result in prize money whose caps keep three seats at every level is not said to keep two; other sentences keep their bytes', () => {
  const six = summaryFrom('six');
  const sixChip = summaryFrom('sixChip');
  assert.equal(abstractionLine('caps-3333', six), CAPS_SENTENCE('3/3/3/3'), 'caps-3333 in prize money: the label alone');
  assert.equal(abstractionLine('caps-3333', sixChip), CAPS_SENTENCE('3/3/3/3'));
  assert.equal(abstractionLine('caps-3322', { ...summaryFrom('four'), seats: 9 }), CAPS_SENTENCE('3/3/2/2'));
  // the level from the caps (the first that keeps two)
  assert.match(abstractionLine('caps-3332', six), /4벳부터 두 좌석까지만/);
  assert.match(abstractionLine('caps-3222', six), /오픈부터 두 좌석까지만/);
  // said once over every label of the result
  const said = six.abstraction.map((label) => abstractionLine(label, six)).join(' ');
  assert.equal(said.split('ICM 6인은').length - 1, 1, said);
});

// ---------------------------------------------------------------- the calibrated table (#498 PR-C2, DESIGN §14.3.8)
const V2 = (extra = {}) => ({ seats: 2, utility: { kind: 'chip' }, abstraction: ['tree-v2', 'eqr-v2-calibrated'], flopFloor: { flopMass: 0.4, flooredMass: 0, flooredShare: 0 }, ...extra });
const PRIZES = (prizes, extra = {}) => V2({ utility: { kind: 'icm', prizes, outcome: 'icm-outcome-v1' }, flopFloor: undefined, seats: prizes.length, ...extra });

test('C2: what a result on table v2 says of its flop ends: where the numbers come from, how far off they were, and in chips that a strong hand may take more than the pot', () => {
  const line = abstractionLine('eqr-v2-calibrated', V2());
  for (const said of [/표 v2/, /헤즈업 플랍 풀이/, /칩 EV/, /작은 트리/, /같은 스택의 판/, /상황 24개/, /추정했습니다|구별되지 않았습니다/, /보정을 더하고 상대의 보정을 뺍니다/, /강한 패의 몫은 팟을 넘을 수 있습니다/]) assert.match(line, said);
  // the numbers are the validation's, and v1's is said to be v1's
  const { situations, v2, v1 } = EQR_V2_FOUND;
  assert.ok(line.includes(`상황 ${situations}개`) && line.includes(`v1은 약 ${v1.points}%p`));
  if (v2.kind !== 'unresolved') assert.ok(line.includes(`RMS ${v2.kind === 'about' ? '약 ' : ''}${v2.points}%p`));
  assert.doesNotMatch(line, /보정 전|정답|GTO|ICM|상금/);
  // v1 is said as it was
  assert.equal(abstractionLine('eqr-v1-uncalibrated'), '플랍까지 간 끝의 실현 에퀴티(EQR)는 표 v1의 값이고, 보정 전입니다.');
});

test('C2: what was found of four-bet pots, which the validation has none of, is said whichever way it came out', () => {
  const about = (points) => ({ kind: 'about', points });
  assert.equal(fourbetKo({ situations: 2, v2: about(6), v1: about(11), worse: false }), '4벳 팟은 그 상황에 없습니다. 따로 잰 4벳 팟 2개에서는 약 6%p였고 표 v1은 약 11%p였습니다.');
  assert.equal(fourbetKo({ situations: 2, v2: about(12), v1: about(9), worse: true }), '4벳 팟은 그 상황에 없습니다. 따로 잰 4벳 팟 2개에서는 약 12%p였고 표 v1은 약 9%p였습니다. 4벳 팟에서는 표 v1보다 나쁩니다.');
  assert.match(fourbetKo({ situations: 2, v2: { kind: 'at-most', points: 7 }, v1: { kind: 'unresolved' }, worse: false }), /7%p 이하였고 표 v1은 잡음과 구별되지 않는 정도였습니다\.$/);
  // said of every result on the table, in chips and in prize money
  for (const summary of [V2(), PRIZES([5000, 3000, 2000])]) assert.ok(abstractionLine('eqr-v2-calibrated', summary).includes(fourbetKo(EQR_V2_FOUND.fourbet)));
  assert.equal(EQR_V2_FOUND.fourbet.situations, 2);
});

test('C2: what a gain is on table v2 is said of every result in chips; how much was given up only where something was', () => {
  const meaning = /몫이 0보다 작은 분류는 팟을 포기한 것으로 정산합니다\..*이득은 그 정산을 평균 전략의 것으로 두고 프리플랍 선택만 바꿔 얻는 값이라, 바꾼 뒤 다시 정산한 이득과 다를 수 있습니다\./;
  const shares = [[0, null], [0.0123, '1.23%'], [0.00004, '0.01% 미만'], [null, null], [undefined, null]];
  for (const [share, told] of shares) {
    const line = abstractionLine('eqr-v2-calibrated', V2({ flopFloor: share === undefined ? undefined : { flopMass: share === null ? 0 : 0.4, flooredMass: 0.4 * (share ?? 0), flooredShare: share } }));
    assert.match(line, meaning, `${share}`);
    if (told === null) assert.doesNotMatch(line, /가 그렇습니다/, `${share}`); else assert.ok(line.includes(`딜 가운데 ${told}가 그렇습니다.`), line);
  }
  assert.match(abstractionLine('eqr-v2-calibrated'), meaning, 'without a summary too');
});

test('C2: in prize money table v2 says that no share is above the pot and that it was fitted in chips; nobody gives up', () => {
  for (const prizes of [[6000, 4000], [5000, 3000, 2000]]) {
    const line = abstractionLine('eqr-v2-calibrated', PRIZES(prizes));
    assert.match(line, /상금 모드에서는 강한 패의 몫이 팟을 넘지 못합니다\. 맞춘 풀이는 칩 EV이고 ICM으로 맞추지 않았습니다\.$/);
    assert.doesNotMatch(line, /포기|넘을 수 있습니다|이득은/);
  }
  // prizes that change with chips linearly: still no multiple of chip EV, since the shares are cut in prize money alone; on v1 as it was
  const [two, three] = [[6000, 4000], [5000, 2500, 2500]];
  for (const prizes of [two, three]) {
    const line = abstractionLine('icm-outcome-v1', PRIZES(prizes));
    assert.match(line, /칩 변화에 비례합니다\. 다만 플랍 끝의 몫을 0과 팟 전체 사이로 자르는 것은 상금 모드뿐이라 값이 칩 EV의 상수배와 다를 수 있습니다\.$/);
    assert.doesNotMatch(line, /상수배입니다/);
  }
  const onV1 = (prizes) => abstractionLine('icm-outcome-v1', PRIZES(prizes, { abstraction: ['eqr-v1-uncalibrated'] }));
  assert.match(onV1(two), /그래서 값은 칩 EV의 상수배입니다\.$/);
  assert.match(onV1(three), /다만 3인 플랍 끝의 음의 몫은 ICM에서만/);
  assert.equal(abstractionLine('icm-outcome-v1', PRIZES([5000, 3000, 2000])), abstractionLine('icm-outcome-v1', PRIZES([5000, 3000, 2000], { abstraction: [] })), 'other prizes as they were');
});

test('C2: three seats on the flop are said to be v1\'s, not calibrated, on table v2 alone', () => {
  const said = ' 3인 플랍의 값은 표 v2에서도 보정하지 않은 표 v1의 값입니다.';
  const icm = (abstraction) => PRIZES([5000, 3000, 2000], { abstraction, icmClip: { clippedShare: 0.0123 } });
  for (const of of [(abstraction) => V2({ seats: 3, abstraction }), icm]) {
    const [now, old] = [['eqr-v2-calibrated', 'eqr-three-additive'], ['eqr-v1-uncalibrated', 'eqr-three-additive']].map((labels) => abstractionLine('eqr-three-additive', of(labels)));
    assert.equal(now, `${old}${said}`);
  }
  assert.equal(abstractionLine('eqr-three-additive').includes('v2'), false);
});

test('C2: the EVs that were compared on table v1 say so on a result of v2, and are worded as they were on one of v1', () => {
  const labels = (eqr) => ['tree-v2', 'caps-3322', 'independent-seats', 'three-way-rank-16', eqr];
  const said = (eqr, utility) => labels(eqr).map((label) => abstractionLine(label, { seats: 6, abstraction: labels(eqr), utility }));
  const prizes = { kind: 'icm', prizes: [5000, 3000, 2000], outcome: 'icm-outcome-v1' };
  for (const utility of [{ kind: 'chip' }, prizes]) {
    const [old, now] = [said('eqr-v1-uncalibrated', utility), said('eqr-v2-calibrated', utility)];
    assert.ok(old.every((line) => !line.includes('로 잰 값)')));
    assert.match(now[1], /최대 0\.032BB 달라졌습니다\(그 시제품의 보정 전 EQR로 잰 값\)\(블라인드의/);
    if (utility === prizes) assert.match(now[3], /최대 0\.00015 상금 등가 BB\(보정 전 EQR 표 v1로 잰 값\)였습니다/); else assert.equal(now[3], old[3], 'shares alone: no table is in them');
    // every figure of EV in the sentences of a v2 result is attributed
    for (const line of now.slice(0, 4)) if (/EV/.test(line) && /\d(BB| 상금 등가 BB)/.test(line) && /최대/.test(line)) assert.match(line, /보정 전 EQR( 표 v1)?로 잰 값/);
  }
});
