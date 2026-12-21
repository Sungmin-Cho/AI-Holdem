// #413 PR-C: the words and view models of the ICM and push/fold tabs (lab-format.js). The claim is worded only for a solve that
// converged inside 0.01BB, always with the model it is exact in; a trainer cell is graded by its frequency.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PF_HONESTY_KO, PF_QUEUE_NOTE_KO, PF_REAL_DECK_KO, icmBubbleRows, icmRows, pfCellLabel, pfCellSegments, pfClaimView, pfError, pfGrade, pfModelName, pfNodeLabel,
  pfPositions, pfProgressLine, pfQuestion, pfRequestLabel, pfSetupKey, pfSetupLabel, icmPayoutLabel,
} from '../server/drill-public/lab-format.js';

const SHA = '0123abcd'.repeat(8);
const base = { gains: [0.004], maxGain: 0.004, claim: true, converged: true, iterations: 25, maxIterations: 500, phase: 'done', modelKind: 'exact-pair', tableStdErrBound: 0,
  model: { name: 'exact-table', maxIn: 2, tables: { pair: { file: 'allin2-v1.bin', sha256: SHA } } } };

test('the honesty text names the limits, and says nothing is written or compared', () => {
  assert.match(PF_HONESTY_KO, /GTO 정답/);
  assert.match(PF_HONESTY_KO, /실제 덱의 최적 대응 이득이 아닙니다/);
  assert.match(PF_HONESTY_KO, /기준표를 쓰지도 견주지도 않/);
  assert.match(PF_QUEUE_NOTE_KO, /새로 고치면 사라집니다/);
});

test('the claim is made only by a converged solve inside 0.01BB, with its model and files; otherwise "덜 풀림" with the exact gain', () => {
  const ok = pfClaimView(base);
  assert.equal(ok.claim, '이 모델에서 이득 ≤ 0.01BB');
  assert.equal(ok.tone, 'ok');
  assert.deepEqual(ok.files, ['allin2-v1.bin 0123abcd']);
  assert.equal(ok.model, '정확한 2인 표');
  assert.match(ok.gain, /0\.0040BB/);
  assert.equal(ok.diagnostic, null);
  const loose = pfClaimView({ ...base, claim: false, converged: false, maxGain: 0.0312 });
  assert.equal(loose.claim, null);
  assert.equal(loose.tone, 'warn');
  assert.match(loose.gain, /^덜 풀림 — .*0\.0312BB/);
  assert.equal(pfClaimView({ ...base, gains: null }), null, 'a running solve has no gain to show');
  assert.equal(pfClaimView(null), null);
  assert.equal(pfClaimView({ ...base, claim: false, phase: 'stopped' }).stopped, true);
});

test('the model is named in words; the real-deck diagnostic is next to the independent-seats model only', () => {
  assert.match(pfModelName({ modelKind: 'table-triple', tableStdErrBound: 0.0025 }), /표본 3인 표.*0\.25%p/);
  assert.match(pfModelName({ modelKind: 'independent-seats', model: { maxIn: 3 } }), /좌석 독립 근사 \+ 팟 최대 3인/);
  assert.equal(pfModelName({ modelKind: 'x' }), '모델 이름 없음');
  const view = pfClaimView({ ...base, modelKind: 'independent-seats', model: { name: 'independent-seats', maxIn: 3, tables: {} } });
  assert.equal(view.diagnostic, PF_REAL_DECK_KO);
  assert.deepEqual(view.files, []);
  assert.equal(pfClaimView({ ...base, modelKind: 'table-triple' }).diagnostic, null);
});

test('errors: the lab\'s own codes are worded, others fall through to the lab\'s wording', () => {
  for (const code of ['PFLAB_INVALID', 'PFLAB_TABLE_MISSING', 'PFLAB_TABLE_MISMATCH', 'PFLAB_NOT_READY', 'ICM_INVALID', 'PAYOUTS_INVALID']) assert.ok(pfError(code).length > 10, code);
  assert.match(pfError('GRID_LOCKED'), /./);
});

test('positions and node labels', () => {
  assert.deepEqual(pfPositions(2), ['SB', 'BB']);
  assert.equal(pfPositions(9).length, 9);
  assert.deepEqual(pfPositions(1), []);
  assert.equal(pfNodeLabel({ kind: 'push', position: 'BTN', facing: [] }), 'BTN 푸시');
  assert.equal(pfNodeLabel({ kind: 'call', position: 'BB', facing: ['SB'] }), 'BB 콜 · SB 올인에 대해');
  // the first seat in shoved; the next ones called (for less, if they were short): it is not "two all-ins"
  assert.equal(pfNodeLabel({ kind: 'call', position: 'BB', facing: ['BTN', 'SB'] }), 'BB 콜 · BTN 올인·SB 콜에 대해');
});

test('the progress line of a running, stopped, converged and not converged solve', () => {
  assert.match(pfProgressLine({ phase: 'running', iterations: 3, maxIterations: 500 }), /풀이 중 · 반복 3\/500/);
  assert.match(pfProgressLine({ phase: 'stopped', iterations: 7, maxIterations: 500 }), /중지됨 · 반복 7/);
  assert.match(pfProgressLine({ phase: 'done', iterations: 25, maxIterations: 500, converged: true }), /풀이 완료/);
  assert.match(pfProgressLine({ phase: 'done', iterations: 500, maxIterations: 500, converged: false }), /수렴하지 못했습니다/);
  assert.equal(pfProgressLine(null), '');
});

test('cells: a fold share and the node\'s action share; tiny shares are dropped; the label says both', () => {
  assert.deepEqual(pfCellSegments(0.25, 'push'), [{ slot: 'fold', share: 0.75 }, { slot: 'allin', share: 0.25 }]);
  assert.deepEqual(pfCellSegments(1, 'call'), [{ slot: 'passive', share: 1 }]);
  assert.deepEqual(pfCellSegments(0, 'push'), [{ slot: 'fold', share: 1 }]);
  assert.deepEqual(pfCellSegments(1.2, 'push'), [{ slot: 'allin', share: 1 }], 'out of range is clamped');
  assert.match(pfCellLabel('AKs', 0.5, 'push'), /AKs: 푸시 50.*폴드 50/);
  assert.match(pfCellLabel('AKs', 0.5, 'call'), /콜/);
});

test('a question is drawn by combos (6 pair, 4 suited, 12 offsuit) and carries its node', () => {
  const grid = { key: '0:', seat: 0, rows: [[{ cls: 'AA', p: 1 }, { cls: 'AKs', p: 0.5 }, { cls: 'AKo', p: 0 }]] };
  assert.equal(pfQuestion(grid, 'push', () => 0).cls, 'AA');
  assert.equal(pfQuestion(grid, 'push', () => 5.9 / 22).cls, 'AA');
  assert.equal(pfQuestion(grid, 'push', () => 6.1 / 22).cls, 'AKs');
  assert.equal(pfQuestion(grid, 'push', () => 10.1 / 22).cls, 'AKo');
  assert.equal(pfQuestion(grid, 'push', () => 0.9999).cls, 'AKo');
  assert.deepEqual(pfQuestion(grid, 'call', () => 0), { key: '0:', seat: 0, kind: 'call', cls: 'AA', p: 1 });
});

test('grading: 0.1 < p < 0.9 is mixed (either answer), outside it the larger share is the answer', () => {
  const q = (p, kind = 'push') => ({ key: 'k', seat: 0, kind, cls: 'AA', p });
  assert.equal(pfGrade(q(1), 'go').verdict, 'correct');
  assert.equal(pfGrade(q(1), 'fold').verdict, 'wrong');
  assert.equal(pfGrade(q(0), 'fold').verdict, 'correct');
  assert.equal(pfGrade(q(0.05), 'go').verdict, 'wrong');
  assert.equal(pfGrade(q(0.9), 'fold').verdict, 'wrong', '0.9 is not mixed');
  assert.equal(pfGrade(q(0.1), 'go').verdict, 'wrong', '0.1 is not mixed');
  assert.equal(pfGrade(q(0.5), 'fold').verdict, 'mixed');
  assert.equal(pfGrade(q(0.5), 'go').verdict, 'mixed');
  assert.match(pfGrade(q(1, 'call'), 'fold').text, /콜/);
  assert.equal(pfGrade(q(0.95), 'fold').best, 'go');
});

test('calculator rows: shares as percentages with the gap to the chip share; bubble cells carry the break-even note', () => {
  const answer = { seats: [{ stack: 70, chipShare: 0.7, prizeShare: 0.56 }, { stack: 30, chipShare: 0.3, prizeShare: 0.44 }],
    bubble: [[null, { status: 'ok', bf: 1.2345, riskPremium: 0.04, breakEvenEquity: 0.54 }], [{ status: 'flat' }, null]] };
  assert.deepEqual(icmRows(answer).map((r) => [r.seat, r.stack, r.chips, r.prize, r.gap]), [[1, '70', '70.0%', '56.0%', '−14.0%p'], [2, '30', '30.0%', '44.0%', '+14.0%p']]);
  const rows = icmBubbleRows(answer);
  assert.equal(rows[0].cells[0].text, '—');
  assert.equal(rows[0].cells[1].text, '1.23');
  assert.match(rows[0].cells[1].note, /필요한 승률 54\.0%/);
  assert.equal(rows[1].cells[0].text, '—');
  assert.match(rows[1].cells[0].note, /상금이 같아/);
});

test('calculator rows: an equal share is "+0.0%p"; a bubble cell that the service gave no number for says why', () => {
  const answer = { seats: [{ stack: 1, chipShare: 0.5, prizeShare: 0.5 }], bubble: [[{ status: 'numerical-limit' }]] };
  assert.equal(icmRows(answer)[0].gap, '+0.0%p');
  const cell = icmBubbleRows(answer)[0].cells[0];
  assert.equal(cell.text, '—');
  assert.match(cell.note, /계산 한계/);
});

test('the sampled table\'s number is worded as what it bounds: the standard error of a pot share', () => {
  assert.match(pfModelName({ modelKind: 'table-triple', tableStdErrBound: 0.005 }), /팟 지분 표준오차 상한 0\.50%p/);
  assert.doesNotMatch(pfModelName({ modelKind: 'table-triple', tableStdErrBound: 0.005 }), /오차 한계/);
});

test('what was solved is read from the result\'s request: seats, stacks, ante and the value basis; ICM gains are named in their unit', () => {
  const chips = { seats: 2, stacksBb: [10, 12.5], ante: false, payouts: null };
  const icm = { seats: 3, stacksBb: [10, 10, 10], ante: true, payouts: [5000, 3000, 2000] };
  assert.equal(pfRequestLabel(chips), '2인 · 스택 10·12.5BB · 앤티 없음 · 칩 EV');
  assert.equal(pfRequestLabel(icm), '3인 · 스택 10·10·10BB · 빅블라인드 앤티 1BB · ICM 상금 5000/3000/2000');
  assert.equal(pfClaimView({ ...base, request: chips }).setup, pfRequestLabel(chips));
  assert.doesNotMatch(pfClaimView({ ...base, request: chips }).gain, /ICM/);
  assert.match(pfClaimView({ ...base, request: icm }).gain, /ICM 칩 환산 효용 기준/);
  assert.match(pfClaimView({ ...base, claim: false, request: icm }).gain, /^덜 풀림 — .*ICM 칩 환산 효용 기준/);
});

test('two results are the same spot only when the request and the point it was solved to are the same: a solve stopped early is another strategy', () => {
  const chips = { seats: 2, stacksBb: [10, 10], ante: false, payouts: null };
  const done = { request: chips, phase: 'done', iterations: 25 };
  assert.equal(pfSetupKey(done), pfSetupKey({ ...done, request: { ...chips } }));
  assert.notEqual(pfSetupKey(done), pfSetupKey({ ...done, request: { ...chips, ante: true } }));
  assert.notEqual(pfSetupKey(done), pfSetupKey({ ...done, request: { ...chips, stacksBb: [10, 12] } }));
  assert.notEqual(pfSetupKey(done), pfSetupKey({ ...done, request: { ...chips, payouts: [6500, 3500] } }));
  assert.notEqual(pfSetupKey(done), pfSetupKey({ ...done, phase: 'stopped', iterations: 2 }));
  assert.notEqual(pfSetupKey({ ...done, phase: 'stopped', iterations: 2 }), pfSetupKey({ ...done, phase: 'stopped', iterations: 3 }));
  assert.equal(pfSetupLabel(done), pfRequestLabel(chips));
  assert.equal(pfSetupLabel({ ...done, phase: 'stopped', iterations: 2 }), `${pfRequestLabel(chips)} · 반복 2에서 중지`);
});

test('a bubble cell carries its break-even win rate as text of its own, not only in the tooltip', () => {
  const answer = { seats: [{ stack: 1, chipShare: 0.5, prizeShare: 0.5 }, { stack: 1, chipShare: 0.5, prizeShare: 0.5 }],
    bubble: [[null, { status: 'ok', bf: 1.5, riskPremium: 0.1, breakEvenEquity: 0.6 }], [{ status: 'flat' }, null]] };
  const cell = icmBubbleRows(answer)[0].cells[1];
  assert.equal(cell.detail, '필요 60.0% · +10.0%p');
  assert.match(cell.note, /리스크 프리미엄 10\.0%p/);
  assert.equal(icmBubbleRows(answer)[1].cells[0].detail, '');
});

test('a calculator answer names the payout structure it was computed with', () => {
  assert.equal(icmPayoutLabel({ presetId: 'sng-50-30-20', shares: [5000, 3000, 2000] }), 'sng-50-30-20 (5000/3000/2000)');
  assert.equal(icmPayoutLabel({ presetId: 'custom', shares: [6500, 3500] }), '6500/3500');
});

test('the grade shows two decimals next to a limit of the mixed range, so the two sides do not read the same', () => {
  const inside = pfGrade({ kind: 'push', cls: '86o', p: 0.8996 }, 'fold');
  const outside = pfGrade({ kind: 'push', cls: '86o', p: 0.9 }, 'fold');
  assert.equal(inside.verdict, 'mixed');
  assert.equal(outside.verdict, 'wrong');
  assert.match(inside.text, /89\.96%/);
  assert.match(outside.text, /90\.00%/);
  assert.match(pfGrade({ kind: 'push', cls: 'AA', p: 1 }, 'go').text, /100\.0%/);
});

test('the claim lists each position\'s gain beside the largest', () => {
  const view = pfClaimView({ gains: [0.004, 0.0042], maxGain: 0.0042, positions: ['SB', 'BB'], claim: true, phase: 'done', iterations: 25, maxIterations: 500, modelKind: 'exact-pair', model: { name: 'exact-table', maxIn: 2, tables: {} }, request: { seats: 2, stacksBb: [10, 10], ante: false, payouts: null } });
  assert.match(view.gain, /최대 이득 0\.0042BB\/핸드 \(SB 0\.0040 · BB 0\.0042\)/);
});

test('the mixed-strategy note names the action of the node: a call node says call, a push node says push', () => {
  assert.match(pfGrade({ kind: 'call', p: 0.88 }, 'go').text, /콜 확률이 10%보다 크고 90%보다 작으면/);
  assert.match(pfGrade({ kind: 'push', p: 0.5 }, 'go').text, /푸시 확률이 10%보다 크고 90%보다 작으면/);
});
